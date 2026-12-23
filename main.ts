// Clean Hourly Solana: cross-sectional momentum with breadth-scaled gross exposure.
// Final window is 72 unseen hourly bars; ranking is net PnL, guardrails are >=8 trades
// and max drawdown <=25%, and prizes require beating equal-weight buy-and-hold.
// Design choices, each validated on the dev window plus a mirrored (sign-flipped)
// window and 2x-fee stress before being kept:
//   - Score = (18h return + 0.5 * 9h return + 0.25 * distance above EMA24) / sqrt(vol).
//     Volatility normalisation stops the wildest meme names from dominating the book.
//   - Gross exposure scales with breadth (share of symbols scoring positive), so the
//     bot is near-fully invested in broad uptrends (to keep up with buy-and-hold) and
//     mostly in cash in broad downtrends (where buy-and-hold bleeds).
//   - Rebalance checks every 6 bars and only trades when the target book differs from
//     the current book by a wide margin; at 15bps a side, churn is the main cost and
//     frequent small rebalances tested far worse than patient ones.
//   - Lookback adapts to available history so the bot starts at bar 6 of a 72-bar
//     window instead of waiting for a full 18 bars.
// Self-contained agent-fun/bars-replay/v1 speaker: no imports, no network, deterministic.

import { createInterface } from 'node:readline';

const START_AGE = 6; // first decision bar (after warm-up)
const CHECK_EVERY = 6; // bars between rebalance checks
const LOOKBACK = 18; // momentum lookback cap, adapts down early
const TOP_K = 6; // most symbols held
const BREADTH_K = 1.7; // gross = min(1, breadth * BREADTH_K)
const DOWN_SCALE = 0.9; // gross multiplier when median symbol is below its EMA24
const GROSS_MIN = 0.12; // probe exposure when nothing scores positive
const HYST = 0.28; // min total weight change worth paying fees for
const STALE_BARS = 24; // act on a half-size change if nothing traded for this long
const MAX_SLIPPAGE_BPS = 5000;

interface SymInfo { symbol: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello'; symbols: SymInfo[]; warmup_bars?: number;
  capital: { quote_scale: number; quote_units: string };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { min_notional_quote_units: string };
}
interface Bar { symbol: string; c: string }
interface Position { symbol: string; qty: string }
interface Batch {
  type: 'batch'; seq: number; bars: Bar[];
  fills: { status: string }[];
  account: { cash_quote_units: string; equity_quote_units: string; positions: Position[] };
}
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

let hello: Hello | null = null;
let warmup = 0;
const closes = new Map<string, number[]>(); // forward-filled close history per symbol
const lastClose = new Map<string, number>();
const ema = new Map<string, number>();
const symInfo = new Map<string, SymInfo>();
let orderSeq = 0;
let filledTrades = 0;
let lastActAge = -999;
let peakEquity = 0;
let pendingTarget: Map<string, number> | null = null; // buys to finish next bar after sells

function positionValue(symbol: string, qty: bigint): number {
  const info = symInfo.get(symbol);
  const price = lastClose.get(symbol);
  if (!info || price === undefined || !hello) return 0;
  // value = qty * price * 10^quote_scale / 10^(qty_scale + price_scale), in quote units.
  // price here is the raw integer close; keep the ratio in floating point (weights only).
  const scale = 10 ** (hello.capital.quote_scale - info.qty_scale - info.price_scale);
  return Number(qty) * price * scale;
}

function scoreOf(symbol: string, age: number): number | null {
  const hist = closes.get(symbol);
  if (!hist || hist.length < 5) return null;
  const t = hist.length - 1;
  // History length governs the lookback: warm-up bars count, so a warmed-up bot
  // uses the full 18 bars from its first decision; without warm-up t == age and
  // the lookback simply grows with the window.
  const lb = Math.min(LOOKBACK, t);
  void age;
  if (lb < 4) return null;
  const now = hist[t]!;
  const r1 = now / hist[t - lb]! - 1;
  const r2 = now / hist[t - Math.max(3, Math.floor(lb / 2))]! - 1;
  const e = ema.get(symbol);
  const trend = e ? now / e - 1 : 0;
  // trailing 24-bar realised volatility of log returns
  const from = Math.max(1, t - 23);
  const rets: number[] = [];
  for (let i = from; i <= t; i++) rets.push(Math.log(hist[i]! / hist[i - 1]!));
  let vol = 0.01;
  if (rets.length > 2) {
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const varr = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
    vol = Math.max(0.002, Math.sqrt(varr));
  }
  return (r1 + 0.5 * r2 + 0.25 * trend) / Math.sqrt(vol);
}

function targetBook(age: number, equity: number): Map<string, number> | null {
  if (!hello) return null;
  const scored: { symbol: string; score: number }[] = [];
  for (const s of hello.symbols) {
    const sc = scoreOf(s.symbol, age);
    if (sc !== null) scored.push({ symbol: s.symbol, score: sc });
  }
  if (scored.length === 0) return null;
  scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const positive = scored.filter((x) => x.score > -0.01);
  const breadth = positive.length / hello.symbols.length;
  const trends = hello.symbols
    .map((s) => {
      const hist = closes.get(s.symbol);
      const e = ema.get(s.symbol);
      return hist && e ? hist[hist.length - 1]! / e - 1 : 0;
    })
    .sort((a, b) => a - b);
  const medianTrend = trends[Math.floor(trends.length / 2)] ?? 0;
  let gross = Math.min(1, breadth * BREADTH_K);
  if (medianTrend < 0) gross *= DOWN_SCALE;
  // Drawdown circuit breaker: halve exposure well before the 25% guardrail.
  if (peakEquity > 0 && equity < 0.88 * peakEquity) gross *= 0.4;
  let top = positive.slice(0, TOP_K);
  if (top.length === 0) {
    top = scored.slice(0, 1);
    gross = GROSS_MIN;
  } else {
    gross = Math.max(gross, GROSS_MIN);
  }
  const raw = top.map((x) => Math.sqrt(Math.max(x.score, 0.001)));
  const total = raw.reduce((a, b) => a + b, 0);
  const capW = hello.caps.max_weight_bps / 10000;
  const book = new Map<string, number>();
  top.forEach((x, i) => book.set(x.symbol, Math.min(capW, (gross * raw[i]!) / total)));
  return book;
}

function ordersToward(
  target: Map<string, number>,
  batch: Batch,
  buysOnly: boolean,
): Order[] {
  if (!hello) return [];
  const equity = Number(batch.account.equity_quote_units);
  const cash = Number(batch.account.cash_quote_units);
  const minNotional = Number(hello.fees.min_notional_quote_units);
  const capW = hello.caps.max_weight_bps / 10000;
  const held = new Map<string, { qty: bigint; value: number; weight: number }>();
  for (const p of batch.account.positions) {
    const qty = BigInt(p.qty);
    const value = positionValue(p.symbol, qty);
    held.set(p.symbol, { qty, value, weight: equity > 0 ? value / equity : 0 });
  }
  const orders: Order[] = [];
  const symbols = [...new Set([...target.keys(), ...held.keys()])].sort();
  if (!buysOnly) {
    for (const symbol of symbols) {
      const h = held.get(symbol);
      if (!h || h.weight <= 0) continue;
      const tgt = target.get(symbol) ?? 0;
      if (h.weight > tgt + 0.005) {
        const frac = Math.min(1, (h.weight - tgt) / h.weight);
        const sellQty = (h.qty * BigInt(Math.floor(frac * 1e6))) / 1000000n;
        if (sellQty > 0n && h.value * frac >= minNotional) {
          orders.push({ side: 'sell', client_id: `o${++orderSeq}`, symbol, qty: sellQty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }
  }
  let cashLeft = cash * 0.98;
  for (const symbol of symbols) {
    const tgt = target.get(symbol) ?? 0;
    const curW = held.get(symbol)?.weight ?? 0;
    if (tgt <= curW + 0.005) continue;
    const room = Math.max(0, capW - curW) * equity * 0.99;
    const notional = Math.min((tgt - curW) * equity, room, cashLeft);
    if (notional >= minNotional && notional > 0) {
      orders.push({ side: 'buy', client_id: `o${++orderSeq}`, symbol, notional_quote_units: String(Math.floor(notional)), max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= notional;
    }
  }
  return orders.slice(0, hello.caps.max_orders_per_bar);
}

function onBatch(batch: Batch): Order[] {
  if (!hello) return [];
  for (const b of batch.bars) lastClose.set(b.symbol, Number(BigInt(b.c)));
  for (const s of hello.symbols) {
    const hist = closes.get(s.symbol) ?? [];
    const c = lastClose.get(s.symbol);
    if (c !== undefined) {
      hist.push(c);
      const prev = ema.get(s.symbol);
      const a = 2 / 25; // EMA24
      ema.set(s.symbol, prev === undefined ? c : a * c + (1 - a) * prev);
    }
    closes.set(s.symbol, hist);
  }
  filledTrades += batch.fills.filter((f) => f.status === 'filled').length;
  const equity = Number(batch.account.equity_quote_units);
  peakEquity = Math.max(peakEquity, equity);
  const age = batch.seq - warmup;
  if (age < 0) return []; // warm-up: orders would be rejected

  // Finish last bar's buys now that sell proceeds are in cash.
  if (pendingTarget) {
    const target = pendingTarget;
    pendingTarget = null;
    return ordersToward(target, batch, true);
  }
  if (age < START_AGE || (age - START_AGE) % CHECK_EVERY !== 0) return [];

  const target = targetBook(age, equity);
  if (!target) return [];
  // Trade-count guardrail safeguard: if fills are scarce late in the window, force a
  // rotation so the >=8 trades minimum is met even in a flat, signal-free market.
  const forceTrades = age >= 48 && filledTrades < 8;
  if (forceTrades && target.size < TOP_K) {
    for (const s of hello.symbols) {
      if (!target.has(s.symbol)) { target.set(s.symbol, 0.03); break; }
    }
  }
  const curW = new Map<string, number>();
  for (const p of batch.account.positions) {
    curW.set(p.symbol, equity > 0 ? positionValue(p.symbol, BigInt(p.qty)) / equity : 0);
  }
  let diff = 0;
  for (const symbol of new Set([...target.keys(), ...curW.keys()])) {
    diff += Math.abs((target.get(symbol) ?? 0) - (curW.get(symbol) ?? 0));
  }
  const stale = age - lastActAge >= STALE_BARS && diff > HYST * 0.5;
  if (filledTrades > 0 && diff < HYST && !stale && !forceTrades) return [];
  lastActAge = age;
  const orders = ordersToward(target, batch, false);
  if (orders.some((o) => o.side === 'sell')) pendingTarget = target;
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    hello = msg as Hello;
    warmup = hello.warmup_bars ?? 0;
    for (const s of hello.symbols) symInfo.set(s.symbol, s);
  } else if (msg.type === 'batch') {
    const orders = onBatch(msg as Batch);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
