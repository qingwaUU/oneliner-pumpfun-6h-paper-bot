[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/qingwaUU/oneliner-pumpfun-6h-paper-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/qingwaUU/oneliner-pumpfun-6h-paper-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

Built for the [Pump.fun 6H Paper Bot Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) bounty on make.fun.

# Pump.fun 6H Paper Bot — Launch Scalper

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`agent-fun/replay/v2`), built for the "Pump.fun 6H Paper Bot Sprint" bounty.
It trades 10 SOL of paper money on a 6-hour replay of pump.fun bonding-curve
events. No randomness, no clock, no network, no model calls: every decision is
a pure function of the batches the harness sends, so the two graded executions
produce byte-identical action logs.

## Strategy

**Buy the launch, flip it in seconds.** Backtesting on the kit's 24h dev window
showed that momentum entries chasing run-ups lose ~90% of capital (the price
mean-reverts toward its create price), while buying at the launch and exiting
fast wins. The bot therefore:

- **Quality tier (0.3 SOL):** buys a coin within 3 slots of its `CreateEvent`,
  only when the launch is liquid fast — real SOL ≥ 3 within those 3 slots —
  the creator bought more than the standard ~0.049 SOL in the create slot
  (skin in the game, capped at 2.5 SOL to dodge bundled creator clusters),
  and at least 2 distinct non-creator buyers showed up.
- **Filler tier (0.02 SOL):** the same launch shape minus the creator-buy
  filter, bought only while the distinct-coin pace lags a 24-coins-per-6h
  target. This tops the coin count up to the 20-coin guardrail when launch
  volume is thin; each filler trip costs ~0.001 SOL.
- **Exits:** take profit +15%, stop loss −20%, never hold past 10 slots
  (~4 seconds) from the fill, and exit at once if the creator sells.

## Local backtest (kit dev window, 24h)

| | net PnL | coins | trips | max drawdown |
|---|---|---|---|---|
| Full 24h | **+0.2545 SOL** | 131 | 131 | 1.2% |
| 6h slices | +0.004 / +0.005 / +0.127 / +0.066 SOL | 28 / 34 / 59 / 35 | | 0.4–1.2% |

All four 6h slices clear the 20-coin guardrail with margin, and the result is
stable across failed-transaction draws (+0.19 to +0.28 SOL over six draws).
For comparison, on the same window the kit's momentum pilot loses −9.39 SOL,
its reversion pilot −4.02 SOL, and its sniper pilot −0.49 SOL.

## Layout

- `main.ts` — entrypoint the grader runs (`node /bot/main.ts`)
- `strategy.ts` — the strategy (parameters at the top of `DEFAULT_PARAMS`)
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts`, vendored byte
  for byte; it owns the replay protocol
- `LICENSE` — MIT

## Run locally

```sh
node tools/backtest.ts <kit dir>   # from a checkout of the kit's pilot tooling
```

or grade it as the server will:

```sh
node cli/makefun.mjs grade-local --kit <kit dir> --bot . --driver docker --bundle transcripts.tar.gz
```
