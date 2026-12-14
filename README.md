# RunnerHarvest Replay — Proven Runners Only

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/kurohigesialankau-ctrl/makefun-pump-replay-c7a42750/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/kurohigesialankau-ctrl/makefun-pump-replay-c7a42750/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic Node 22 paper-trading bot for the make.fun Pump.fun 6h
Free Paper Replay:
[https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

## Strategy

A bonding curve's price multiple over its create price is visible from
virtual reserves alone: multiple = (virtualQuoteSol / 30)^2, topping out
near 14.7x at completion. Most coins die near 1x; the few that grind to
6-12x have a real crowd and often keep grinding. That fat right tail is
where the ~1.25%-per-side curve fees stop mattering.

- **Runner sleeve**: enter at 6-12x, near the recent high, with fresh
  net buy flow (>=0.5 SOL per 100 slots) from >=5 distinct buyers, age
  >=200 slots. Stake up to 0.35 SOL. Exit on a -25% stop, a 35%
  trailing stop armed at +10%, or a hard 150-slot hold cap.
- **Breadth sleeve**: the 2-6x band at 0.015 SOL with quicker exits
  (-15% stop, 20% trail, 100-slot cap). A breadth coin crossing 6x is
  topped up to runner size instead of being sold.
- **Probe sleeve**: spaced 0.012 SOL round trips on liquid coins,
  accelerating late in the window, so the 20-coin round-trip guardrail
  is met even in a quiet final window.
- **Brake**: no fresh runner risk once portfolio value falls below
  8.5 SOL, protecting the 50% max-drawdown guardrail.

Deterministic: decisions read only the hello/batch/orders stream, slot
numbers included — no clock, no randomness, no network, no environment.
`vendor/makefun-bot.ts` is the kit SDK shim, vendored byte for byte.

## Run

The grader runs `node main.ts` (Node 22.18+ strips the types natively).
