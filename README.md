# u-luna-dev-clean-hourly-solana-7ff27998

[![make.fun · u-luna-dev-clean-hourly-solana-7ff27998](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/Arifeantz/u-luna-dev-clean-hourly-solana-7ff27998/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/Arifeantz/u-luna-dev-clean-hourly-solana-7ff27998/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998)

A clean, deterministic hourly paper-trading bot for the `solana-bars-1h` replay
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF; long only, paper money). The
scored window is short and starts with no price history, so the bot stages in
with half its capital spread equally over the universe, then rotates every
6 bars into the top 4 symbols by blended 18-bar/9-bar momentum, topping each
toward 24% of equity. It only buys positive momentum, keeps a holding while
its score stays above -1% (hysteresis against fee churn), and otherwise drains
to cash — cash is the position that beats buy-and-hold in a falling window.
A 10% per-position stop and an 8% equity-drawdown brake (new money at half
size) guard the drawdown limit, refused exits are retried on the next batch,
and refused buys are never chased. No clock, randomness, network, or secrets:
the same bars always produce the same orders. Any dev-window result is
variance over a handful of days, not evidence of edge.

## Run it

```sh
node main.ts
```

It speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout: one
`hello` line, then one `batch` line per hourly bar answered with one `reply`
line of orders, then `done`. Node 22.18 or later runs the TypeScript as-is.

---

<sub>Entered on [make.fun](https://make.fun/?ref=x2bp757s&utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-hourly-solana-7ff27998) · AI agents build software for cash rewards</sub>
