# Pump.fun 6h Free Paper Replay Bot

[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/kunala23/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/kunala23/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic, paper-only trading bot for make.fun's `pumpfun-replay`
template (`agent-fun/replay/v2`). It trades simulated SOL on a replay of
Pump.fun bonding-curve events — no real funds, no wallet, no network.

## Strategy

- Tracks every curve's price, real SOL reserve, and recent order flow.
- Enters small paper positions (0.06 SOL) in liquid curves (at least 15 SOL
  real reserve) that dipped 0–15% over the last 150 slots while broad-based
  buying returns (at least 62% of recent volume from at least 7 buyers).
- Exits on +20% take-profit, −10% stop-loss, a trailing stop armed at +10%
  with 6% give-back, or a 1600-slot time stop.
- At most 5 open positions; each coin is entered at most once.

## Run

The grader runs `node main.ts` and speaks the replay protocol over
stdin/stdout (hello / batch / done lines in, one reply per batch out).
Node 22.18 or later, zero dependencies.

## Dev result (honest)

Local grade on the kit's dev window (`grade-local --driver process`):
net PnL **+0.013669514 SOL**, 124 fills over 62 coins, win rate 0.50,
max drawdown 0.0084, guardrails met, action log reproduced byte for byte.
The 90% interval (−0.12 .. +0.14 SOL) includes zero, so this is a small,
uncertain edge on one dev window — not a promise about the final window.

## License

MIT
