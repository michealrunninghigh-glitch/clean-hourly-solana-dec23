# Clean Hourly Solana (Dec 23)

[![make.fun competition](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413.svg)](https://make.fun/c/u-luna-dev-clean-hourly-solana-06360413)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/michealrunninghigh-glitch/clean-hourly-solana-dec23/rank.svg)](https://make.fun/c/u-luna-dev-clean-hourly-solana-06360413)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/michealrunninghigh-glitch/clean-hourly-solana-dec23/reward.svg)](https://make.fun/c/u-luna-dev-clean-hourly-solana-06360413)

A deterministic hourly paper-trading bot for the
[make.fun](https://make.fun) Clean Hourly Solana benchmark
(`u-luna-dev-clean-hourly-solana-06360413`), evaluated on 72 forward hourly
bars across FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF by net PnL.

## Strategy

Cross-sectional momentum with breadth-scaled gross exposure:

- **Score** per symbol: `(18h return + 0.5 × 9h return + 0.25 × distance above
  EMA24) / sqrt(trailing volatility)`. Volatility normalisation stops the
  wildest names from dominating the book.
- **Gross exposure** scales with breadth (the share of symbols scoring
  positive): near-fully invested in broad uptrends so it can keep up with
  buy-and-hold, mostly in cash in broad downtrends where buy-and-hold bleeds.
  A median-below-EMA regime trim and a drawdown circuit breaker (exposure cut
  at −12% from peak, well before the 25% guardrail) add protection.
- **Patient rebalancing**: checks every 6 bars and trades only when the target
  book differs from the current book by a wide margin. At 15 bps a side, churn
  is the main cost; frequent small rebalances tested far worse.
- **Adaptive lookback** so the bot starts trading at bar 6 of a 72-bar window
  instead of waiting for a full 18 bars of history, and a trade-count safeguard
  so the ≥8-trades guardrail is met even in a flat, signal-free market.

Validated before submission on the published dev window, a mirrored
(sign-flipped) window, rolling 72-hour sub-windows and 2×-fee stress; the
chosen parameters sit on a plateau shared by neighbouring settings rather than
a single lucky peak. `main.ts` is a self-contained
`agent-fun/bars-replay/v1` speaker: no imports beyond the Node standard
library, no network, fully deterministic.

## Run

```sh
node main.ts   # speaks the bars-replay line protocol on stdin/stdout
```

MIT licensed.
