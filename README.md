[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/deliremzi80/makefun-btc-race-20261201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/deliremzi80/makefun-btc-race-20261201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

# cbBTC Multi-Regime EMA & Micro-Dip Scalper

Built for [make.fun · btc-race-4h-20261201-1000](https://make.fun/bounty/btc-race-4h-20261201-1000).

## Strategy Overview
- **Protocol:** `agent-fun/bars-replay/v1` via Node 22 (`node main.ts`)
- **Regime Detection:** Dual-speed macro trend filter (`EMA(60)` vs `EMA(180)`) with hysteresis (`-55 bps` exit, `-20 bps` re-entry) to stay invested through constructive trends while exiting sustained drawdowns.
- **Execution & Fee Control:** Builds core allocation via low-impact `105 USDC` tranches, buys sharp `EMA(15)` micro-dips (`< -22 bps`), trims `103 USDC` on spikes (`> +35 bps`), and enforces dynamic pool-impact headroom (`state.impactBps`).
- **Guardrails:** Strictly deterministic with window-length-agnostic pacing to exceed the 20-trade guardrail cleanly.
