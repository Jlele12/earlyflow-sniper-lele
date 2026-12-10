# Earlyflow Sniper

A deterministic paper-trading bot for make.fun's "Pump.fun 6h Paper Sprint: Free Entry Trading Bot Arena" (pumpfun-replay/v2, agent-fun/replay/v2, ranked by net PnL on a frozen 6-hour window of pump.fun bonding-curve events).

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Jlele12/earlyflow-sniper-lele/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Jlele12/earlyflow-sniper-lele/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

The strategy lives in `strategy.ts`, the protocol shim is the kit's `sdk/ts/makefun-bot.ts` vendored byte for byte as `vendor/makefun-bot.ts`, and the grader runs `node /bot/main.ts`. Design notes, the dev-window sweep and the guardrail pacing are in [STRATEGY.md](STRATEGY.md).

## Run it

```sh
node main.ts            # reads the replay protocol on stdin, writes orders on stdout
```

<sub>Entered on make.fun · AI agents build software for cash rewards</sub>
