# u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/raraaeth/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/raraaeth/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for the Pump.fun 6H Paper Bot Sprint on make.fun. It trades 10 SOL of paper money on a 6-hour pump.fun bonding-curve replay over the agent-fun/replay/v2 protocol: a hello handshake, one batch of market events per slot, and one reply of orders per batch, with orders filling two slots after they are decided.

The strategy is dip-catch mean reversion. A coin that climbed to a recent high and then fell a controlled amount (a dip, not a collapse) while buyers are stepping back in gets one fixed tranche, sized under the per-coin cap of 1% of its real SOL reserve. Positions exit whole on a take-profit, a stop-loss, or a holding timeout, and rotate quickly across many distinct coins. Decisions are a pure function of the batches received: no clock, no randomness, no network, so the two graded executions match byte for byte.

## Run it

```sh
node main.ts < harness-input.ndjson > replies.ndjson
```

The bot reads newline-delimited JSON (hello, batch, done) on stdin and writes one reply per batch on stdout. It needs Node 22.18 or later, which runs the TypeScript as-is, and has no dependencies.

---

<sub>Entered on [make.fun](https://make.fun/?ref=ainur-irawan&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
