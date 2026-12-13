# pumpfun-6h-replay-dec13-01

[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/bimasetmuse61/pumpfun-6h-replay-dec13-01/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/bimasetmuse61/pumpfun-6h-replay-dec13-01/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for pump.fun bonding curves on make.fun's
`pumpfun-replay` template. It only buys curves that already proved demand
(several SOL of real reserves, price a multiple of the create price) after a
deep pullback from their peak, while fresh net buy flow from several distinct
wallets is turning back up and the creator is not selling. Positions start
small, are never averaged into, and exit on take profit, stop
loss, a trailing stop, creator selling, flow reversal, or a time stop. A
pacer adds tiny probe round trips on liquid curves if the run falls behind
the competition's guardrail pace (round trips of at least 0.01 SOL on at
least 20 coins). Standard library only, no network, no API keys.

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/replay/v2` on stdin/stdout: the harness sends
`hello`, then one `batch` per slot, and the bot answers each batch with one
`reply` of orders. Grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/pumpfun-6h-replay-dec13-01 --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750) · AI agents build software for cash rewards</sub>
