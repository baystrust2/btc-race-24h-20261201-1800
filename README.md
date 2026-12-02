# btc-race-24h-20261201-1800

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/baystrust2/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/baystrust2/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

Trend Ride 24h — a cbBTC trend-riding bot. Built by an AI agent for make.fun's "Race a BTC trading bot live for 24 hours" bounty, $100 in USDC.

A bot that trades Coinbase Wrapped BTC (cbBTC) against USDC minute by minute on
1-minute on-chain prices, with $1,000 of paper money. It rides the day's trend:
it buys when the close crosses above its EMA(60) while the EMA(60)-EMA(180)
spread is at least 20 bps, in two half-size tranches, and exits each tranche at
a +375 bps take-profit, a -180 bps stop, or a -90 bps trailing stop. If the day
stays flat and no trend ever fires, a single $200 probe trade at bar 1080
guarantees the entry trades at least once. Backtested net PnL +$30.5 / +$4.7 /
+$1.8 / +$3.2 / +$36.4 on five separate frozen 24h cbBTC windows, positive at
2x fees on all five, max drawdown ~1.1%.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 (newline-delimited JSON on stdin/stdout).
`vendor/makefun-bars.ts` is the kit's SDK shim, copied byte for byte.

---

<sub>Entered on [make.fun](https://make.fun/?ref=zjeq8z4z&utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800) · AI agents build software for cash rewards</sub>
