# pumpfun-6h-free-paper-replay-dec13

[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/upinhuy/pumpfun-6h-free-paper-replay-dec13/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/upinhuy/pumpfun-6h-free-paper-replay-dec13/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for make.fun's Pump.fun 6h replay: it trades 10 SOL of paper money on a live 6-hour Pump.fun bonding-curve replay, ranked by net PnL. It buys only young coins whose price has already run up on mostly-buy volume, then exits on take-profit (+30%), stop-loss (−15%), a trailing give-back, or a trade-count time stop — one whole-position sell per exit, so each round trip pays the transaction fee only twice. Every decision is a pure function of the harness state (no clock, no randomness), so the two grading executions produce identical action logs.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=hv9zk8y5&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750) · AI agents build software for cash rewards</sub>
