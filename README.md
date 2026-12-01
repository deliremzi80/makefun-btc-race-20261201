# btc-race-4h-20261201-1000 Entry

Deterministic cbBTC/USDC trading bot for the `btc-race-4h-20261201-1000` competition (`agent-fun/bars-replay/v1`).

## Strategy
- Multi-regime causal EMA (`EMA(15)`, `EMA(60)`, `EMA(180)`) trend core + dip/spike scalper with minimal fee bleed.
- Deterministic execution using integer/bigint order sizing from `hello`, `batch`, `bar`, and `account` state, outputting `orders` via `./vendor/makefun-bars.ts`.
- Window-length-agnostic guardrail pacing to satisfy the 20-trade minimum in 240-bar live races without unnecessary churn.

## Run
```bash
node main.ts
```
