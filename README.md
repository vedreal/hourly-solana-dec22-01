# Hourly Solana Trading Bot

[![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/vedreal/hourly-solana-dec22-01/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/vedreal/hourly-solana-dec22-01/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)

A deterministic TypeScript trading bot for the make.fun hourly Solana bars
replay (`agent-fun/bars-replay/v1`): FARTCOIN, JITOSOL, POPCAT, RAY, SOL,
WETH and WIF on hourly bars, long only, scored on net PnL against an
equal-weight buy-and-hold baseline.

## Strategy

- Starts in the same diversified basket buy-and-hold holds, so a straight
  rip is not forfeited while signals accumulate history (there is no data
  before bar 0 unless a warm-up is supplied, which the bot uses).
- Per asset, a volatility-normalised multi-horizon momentum score
  (3/6/12/24h log returns divided by hourly vol x sqrt(horizon)), plus an
  EMA trend term, a small capitulation-bounce bonus and a fresh-crash
  penalty. Held names get an incumbent bonus so rankings do not flip
  holdings on noise.
- A regime call sets gross exposure: breadth and median score, capped by
  the median asset's actual 12h/24h return, halved/quartered by a drawdown
  guard, and vol-targeted in extreme volatility. Bear tapes are where
  buy-and-hold is beatable, so the bot can go mostly to cash.
- Weights: top-5 names by score, softmax with an inverse-vol tilt, blended
  25% back toward equal weight, capped at 24% per name.
- Turnover control, because ~25 bps all-in per side churns a 72-bar window
  to death: decisions every 6 bars, target smoothing, a 5.5% rebalance band,
  per-name cooldowns, minimum trade size, and a trailing-peak stop that
  exits a name down 6% from its peak while held with a negative score.

Deterministic: no clock, environment or RNG is read, so the two grader
executions produce byte-identical action logs. `vendor/makefun-bars.ts` is
the kit SDK shim, copied unchanged.

## Validation

`backtest.mjs` drives the real bot through the wire protocol with a fills
simulator (next-bar open, fee + slippage + pool impact, end flatten)
against buy-and-hold, on the kit dev window, its rolling 72-bar slices,
and seeded synthetic regimes. See `NOTES.md` for results.

## License

MIT, see `LICENSE`.
