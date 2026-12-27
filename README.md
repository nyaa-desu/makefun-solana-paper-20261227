# Slow Momentum, Cash Gate

[![make.fun · u-bryanphan-solana-1h-bar-paper-00ada55c](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/nyaa-desu/makefun-solana-paper-20261227/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/nyaa-desu/makefun-solana-paper-20261227/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)

A deterministic paper-trading bot for hourly Solana bars
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), built for a 72-hour
forward window ranked by net PnL against a buy-and-hold baseline.

## Strategy

Over three days the cheapest edge is refusing to hold downtrends:

- **Slow momentum ranking.** Every 8 bars each symbol is scored by a blend
  of its trailing 6-bar and 18-bar returns (35% / 65%). The slow leg is
  the trend gate; the fast leg only tilts the ranking.
- **Cash gate.** Only the top 3 symbols scoring above +0.2% are held.
  Everything else stays in cash, so a falling market is sat out instead
  of ridden down — that is the main route to beating buy-and-hold.
  Held names get hysteresis (they may sag to -0.4%) to avoid churn.
- **Sizing.** Cash is split evenly over newcomers, capped by the
  per-symbol weight limit from the hello caps. Rotations sell first and
  buy on the next bar, since sell proceeds cannot fund a same-reply buy.
- **Stop-loss.** Any position down 8% from cost is sold on the next bar,
  checked every bar ahead of the slower ranking cadence.
- **Trade-count fallback.** If the cash gate kept the bot out all window,
  small 5%-of-equity round trips in the least-bad names late in the
  window guarantee the minimum-trade guardrail at bounded cost.

No randomness, no clock, no network: the same bars always produce the
same orders, byte for byte.

## How it runs

`main.ts` speaks the `agent-fun/bars-replay/v1` line protocol on
stdin/stdout through the vendored shim in `vendor/makefun-bars.ts`
(hello / batch / orders). The grader runs it as `node main.ts` on
Node 22; orders decided on bar *k* fill at bar *k+1*'s open.

## License

MIT — see [LICENSE](LICENSE).
