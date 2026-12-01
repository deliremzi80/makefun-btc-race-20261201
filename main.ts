import { BPS, runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 100;
const SLIPPAGE_BUFFER_BPS = 30;

// EMA smoothing periods (1-minute close bars)
const FAST_PERIOD = 15;
const MED_PERIOD = 60;
const SLOW_PERIOD = 180;

const ALPHA_FAST = 2 / (FAST_PERIOD + 1);
const ALPHA_MED = 2 / (MED_PERIOD + 1);
const ALPHA_SLOW = 2 / (SLOW_PERIOD + 1);

// Macro regime hysteresis thresholds (bps)
const MACRO_EXIT_BPS = -55;
const MACRO_REENTER_BPS = -20;

// Core allocation & sizing (USDC integer multiples)
const TARGET_CORE_BPS = 9000n;
const INITIAL_TRANCHE_USDC = 105n;
const INITIAL_TRANCHE_MAX_TRADES = 8;
const CORE_TOPUP_MAX_FAST_DEV_BPS = 10;

// Opportunistic scalping thresholds & cooldowns
const DIP_ENTRY_BPS = -22;
const DIP_BUY_USDC = 110n;
const SPIKE_EXIT_BPS = 35;
const SPIKE_SELL_USDC = 103n;
const MIN_REMAINING_USDC = 102n;
const SCALP_COOLDOWN_BARS = 5;

// Guardrail pacer (window-length-agnostic for 240-bar race >= 20 trades)
const PACER_TARGET_TRADES = 22;
const PACER_MIN_BAR_INDEX = 6;
const PACER_IDLE_BARS = 8;
const PACER_FORCE_IDLE_BARS = 11;
const PACER_USDC = 102n;

interface StrategyState {
  ema15: number | null;
  ema60: number | null;
  ema180: number | null;
  inCore: boolean;
  barIndex: number;
  filledTrades: number;
  lastTradeBar: number;
  lastDipBuyBar: number;
  lastSpikeSellBar: number;
}

function createInitialState(): StrategyState {
  return {
    ema15: null,
    ema60: null,
    ema180: null,
    inCore: true,
    barIndex: 0,
    filledTrades: 0,
    lastTradeBar: -1,
    lastDipBuyBar: -100,
    lastSpikeSellBar: -100,
  };
}

function usdcScale(state: BarsState): bigint {
  return 10n ** BigInt(state.hello.capital.quote_scale);
}

function minNotionalUnits(state: BarsState): bigint {
  return BigInt(state.hello.fees.min_notional_quote_units);
}

function maxSafeImpactBps(state: BarsState): bigint {
  const headroom = MAX_SLIPPAGE_BPS - state.hello.fees.slippage_bps - SLIPPAGE_BUFFER_BPS;
  const clamped = headroom < 10 ? 10 : headroom > 35 ? 35 : headroom;
  return BigInt(clamped);
}

/**
 * Convert a desired quote notional (in quote_units) into CBBTC qty (at qty_scale),
 * rounding up so state.value(SYMBOL, qty) >= targetQuoteUnits.
 */
function quoteToQtyCeil(state: BarsState, targetQuoteUnits: bigint, closePrice: bigint): bigint | null {
  const sym = state.symbols.get(SYMBOL);
  if (sym === undefined || closePrice <= 0n) return null;
  const quoteScale = usdcScale(state);
  const scaleFactor = 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const denom = closePrice * quoteScale;
  if (denom <= 0n) return null;
  return (targetQuoteUnits * scaleFactor + denom - 1n) / denom;
}

/** Build a buy order bounded by cash, weightRoom, min_notional_quote_units, and pool impact. */
function tryMakeBuy(state: BarsState, desiredQuoteUnits: bigint): OrderInput | null {
  if (state.hello.caps.max_orders_per_bar < 1) return null;
  const posQty = state.positions.get(SYMBOL)?.qty ?? 0n;
  if (posQty === 0n && state.positions.size >= state.hello.caps.max_open_positions) return null;

  const minNotional = minNotionalUnits(state);
  const room = state.weightRoom(SYMBOL);
  let spend = desiredQuoteUnits;
  if (spend > state.cash) spend = state.cash;
  if (spend > room) spend = room;
  if (spend < minNotional) return null;

  const impact = state.impactBps(SYMBOL, spend);
  if (impact === null || impact > maxSafeImpactBps(state)) return null;

  return {
    side: 'buy',
    symbol: SYMBOL,
    notional_quote_units: spend,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

/** Build a sell order respecting min_notional_quote_units and minimum remaining position size. */
function tryMakeSell(state: BarsState, desiredQuoteUnits: bigint, closePrice: bigint, allowFullExit: boolean): OrderInput | null {
  if (state.hello.caps.max_orders_per_bar < 1) return null;
  const posQty = state.positions.get(SYMBOL)?.qty ?? 0n;
  if (posQty <= 0n) return null;

  const minNotional = minNotionalUnits(state);
  const quoteScale = usdcScale(state);
  const minRemaining = MIN_REMAINING_USDC * quoteScale;

  if (allowFullExit) {
    if (state.depthAt(SYMBOL) === null) return null;
    return {
      side: 'sell',
      symbol: SYMBOL,
      qty: posQty,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    };
  }

  let sellQty = quoteToQtyCeil(state, desiredQuoteUnits, closePrice);
  if (sellQty === null || sellQty <= 0n) return null;

  if (sellQty >= posQty) {
    sellQty = posQty;
  } else {
    const sellVal = state.value(SYMBOL, sellQty, closePrice);
    if (sellVal < minNotional) {
      sellQty = quoteToQtyCeil(state, minNotional, closePrice);
      if (sellQty === null || sellQty <= 0n) return null;
      if (sellQty >= posQty) sellQty = posQty;
    }
    if (sellQty < posQty) {
      const remVal = state.value(SYMBOL, posQty - sellQty, closePrice);
      if (remVal < minRemaining) {
        sellQty = posQty;
      }
    }
  }

  const finalSellVal = state.value(SYMBOL, sellQty, closePrice);
  if (sellQty < posQty && finalSellVal < minNotional) return null;

  const impact = state.impactBps(SYMBOL, finalSellVal);
  if (impact === null || impact > maxSafeImpactBps(state)) return null;

  return {
    side: 'sell',
    symbol: SYMBOL,
    qty: sellQty,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

const strat = createInitialState();

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // 1. Track fills from previous bar
    for (const fill of batch.fills) {
      if (fill.status === 'filled') {
        strat.filledTrades += 1;
        strat.lastTradeBar = strat.barIndex;
      }
    }

    // 2. Find CBBTC bar in this batch
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) {
      return [];
    }

    const symInfo = state.symbols.get(SYMBOL);
    if (symInfo === undefined) {
      return [];
    }

    const closeBig = BigInt(bar.c);
    const closeFloat = Number(closeBig) / 10 ** symInfo.price_scale;

    // 3. Update causal EMAs
    if (strat.ema15 === null || strat.ema60 === null || strat.ema180 === null) {
      strat.ema15 = closeFloat;
      strat.ema60 = closeFloat;
      strat.ema180 = closeFloat;
    } else {
      strat.ema15 = ALPHA_FAST * closeFloat + (1 - ALPHA_FAST) * strat.ema15;
      strat.ema60 = ALPHA_MED * closeFloat + (1 - ALPHA_MED) * strat.ema60;
      strat.ema180 = ALPHA_SLOW * closeFloat + (1 - ALPHA_SLOW) * strat.ema180;
    }

    // 4. Update macro trend regime with hysteresis
    const macroSpreadBps = ((strat.ema60 - strat.ema180) / strat.ema180) * 10000;
    if (strat.inCore) {
      if (macroSpreadBps < MACRO_EXIT_BPS) {
        strat.inCore = false;
      }
    } else {
      if (macroSpreadBps > MACRO_REENTER_BPS) {
        strat.inCore = true;
      }
    }

    const curBar = strat.barIndex;
    strat.barIndex += 1;

    // Never submit orders during warm-up bars
    if (state.warmingUp) {
      return [];
    }

    const usdc = usdcScale(state);
    const minNotional = minNotionalUnits(state);
    const posQty = state.positions.get(SYMBOL)?.qty ?? 0n;
    const posVal = state.value(SYMBOL, posQty, closeBig);
    const fastDevBps = ((closeFloat - strat.ema15) / strat.ema15) * 10000;
    const barsSinceLastTrade = strat.lastTradeBar < 0 ? curBar + 1 : curBar - strat.lastTradeBar;

    // 5. Regime exit: flatten full position if macro trend turns bearish
    if (!strat.inCore) {
      if (posQty > 0n) {
        const exitOrder = tryMakeSell(state, posVal, closeBig, true);
        if (exitOrder !== null) return [exitOrder];
      }
      // Guardrail pacer fallback if still below target trades while flat in bear regime
      if (
        strat.filledTrades < PACER_TARGET_TRADES &&
        curBar >= PACER_MIN_BAR_INDEX &&
        barsSinceLastTrade >= PACER_IDLE_BARS &&
        fastDevBps <= -10
      ) {
        const buyOrder = tryMakeBuy(state, PACER_USDC * usdc);
        if (buyOrder !== null) return [buyOrder];
      }
      return [];
    }

    // 6. Core trend allocation (~90% equity)
    const targetCore = (state.equity * TARGET_CORE_BPS) / BPS;
    const deficit = targetCore - posVal;

    if (strat.filledTrades < INITIAL_TRANCHE_MAX_TRADES) {
      if (deficit >= minNotional) {
        const tranche = INITIAL_TRANCHE_USDC * usdc;
        const desired = deficit < tranche ? deficit : tranche;
        const buyOrder = tryMakeBuy(state, desired);
        if (buyOrder !== null) return [buyOrder];
      }
    } else if (
      deficit >= minNotional &&
      curBar - strat.lastSpikeSellBar >= SCALP_COOLDOWN_BARS &&
      fastDevBps <= CORE_TOPUP_MAX_FAST_DEV_BPS
    ) {
      const buyOrder = tryMakeBuy(state, deficit);
      if (buyOrder !== null) return [buyOrder];
    }

    // 7. Opportunistic dip/spike scalper
    if (fastDevBps < DIP_ENTRY_BPS && curBar - strat.lastDipBuyBar >= SCALP_COOLDOWN_BARS) {
      const dipOrder = tryMakeBuy(state, DIP_BUY_USDC * usdc);
      if (dipOrder !== null) {
        strat.lastDipBuyBar = curBar;
        return [dipOrder];
      }
    }

    if (fastDevBps > SPIKE_EXIT_BPS && curBar - strat.lastSpikeSellBar >= SCALP_COOLDOWN_BARS && posQty > 0n) {
      const spikeOrder = tryMakeSell(state, SPIKE_SELL_USDC * usdc, closeBig, false);
      if (spikeOrder !== null) {
        strat.lastSpikeSellBar = curBar;
        return [spikeOrder];
      }
    }

    // 8. Window-length-agnostic guardrail pacer (meet >=20 trades cleanly without over-trading)
    if (
      strat.filledTrades < PACER_TARGET_TRADES &&
      curBar >= PACER_MIN_BAR_INDEX &&
      barsSinceLastTrade >= PACER_IDLE_BARS
    ) {
      const pacerAmount = PACER_USDC * usdc;
      const force = barsSinceLastTrade >= PACER_FORCE_IDLE_BARS;

      if ((fastDevBps <= 0 || force) && state.cash >= pacerAmount && state.weightRoom(SYMBOL) >= pacerAmount) {
        const buyOrder = tryMakeBuy(state, pacerAmount);
        if (buyOrder !== null) return [buyOrder];
      }

      if ((fastDevBps >= 0 || force) && posQty > 0n) {
        const sellOrder = tryMakeSell(state, pacerAmount, closeBig, false);
        if (sellOrder !== null) return [sellOrder];
      }
    }

    return [];
  },
});
