// Tidegate — a deterministic paper-trading bot for agent-fun/bars-replay/v1.
//
// Protocol: the harness sends a hello line, then one batch per 1h bar; this bot
// answers each batch with orders decided only from bars already seen (no
// lookahead: orders fill at the next bar's open, per the protocol).
//
// Strategy (long only, no leverage, as the caps require):
//   1. Seed: on the first tradable batch, buy a small equal basket (28% of
//      equity across the universe) so the bot participates from the start
//      instead of waiting for indicators to warm up, while keeping most
//      capital in cash until a trend is confirmed.
//   2. Score: every 24 bars, score each symbol by a volatility-normalised
//      blend of 6h/12h/24h log returns plus an EMA(5)/EMA(15) trend gap.
//      Dividing by realised hourly volatility keeps high-beta memecoins from
//      dominating the ranking purely through noise.
//   3. Regime gate: total exposure scales with the median score across the
//      universe (30% in a neutral tape, up to 100% in a broad uptrend, down
//      toward cash in a broad downtrend). Beating buy-and-hold needs full
//      exposure when the tide rises and little when it falls.
//   4. Selection: hold the strongest symbols whose score clears an entry
//      threshold that relaxes as the regime strengthens; in a strong regime
//      the top five are always held so upside capture is not capped by an
//      overly strict filter. Weights are a softmax of score, capped at the
//      25% max-weight cap.
//   5. Crash brake: if the median 6h return falls below -3.5%, halve every
//      position once (12-bar cooldown) rather than riding a liquidation
//      cascade to the drawdown guardrail.
//   6. Trade hygiene: rebalance only when the target differs from current
//      weights by at least 6% of equity in total, skip adjustments under
//      0.75% of equity, and stage rotation buys one batch after sells
//      (sell proceeds never fund a buy in the same reply). This keeps fees
//      (10 bps + 5 bps slippage + pool impact, both ways) from eating the
//      edge. A late safeguard guarantees the 8-trade minimum guardrail.
//
// Deterministic: no clock, no environment, no randomness; identical bar
// batches produce identical orders, as the double-execution check requires.

import { runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SEED_EXPOSURE = 0.28;
const FIRST_DECISION_BAR = 6;
const REBALANCE_EVERY = 24;
const EXPO_BASE = 0.3;
const EXPO_SLOPE = 0.6;
const ENTRY_Z = 0.6;
const TOP_K = 7;
const FILL_TOP = 5;
const MAX_WEIGHT = 0.25;
const BAND = 0.06;
const MIN_TRADE_FRACTION = 0.0075;
const CRASH_MEDIAN_RET6 = -0.035;
const MAX_SLIPPAGE_BPS = 400;

const closes = new Map<string, number[]>();
let seeded = false;
let lastDecision = -1_000_000;
let lastBrake = -1_000_000;
let ordersSent = 0;
let safeguardDone = false;
/** Target weights whose buys wait for sell proceeds to land in cash. */
let pendingTarget: Map<string, number> | null = null;

function logReturn(values: number[], bars: number): number {
  const h = Math.min(bars, values.length - 1);
  if (h <= 0) return 0;
  return Math.log(values[values.length - 1]! / values[values.length - 1 - h]!);
}

function realisedVol(values: number[], bars = 24): number {
  const start = Math.max(1, values.length - bars);
  const rets: number[] = [];
  for (let i = start; i < values.length; i++) rets.push(Math.log(values[i]! / values[i - 1]!));
  if (rets.length <= 2) return 0.008;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) * (r - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.0025);
}

function ema(values: number[], span: number): number {
  if (values.length <= span) {
    const k = 2 / (values.length + 1);
    let e = values[0]!;
    for (let i = 1; i < values.length; i++) e += k * (values[i]! - e);
    return e;
  }
  const k = 2 / (span + 1);
  let e = 0;
  for (let i = 0; i < span; i++) e += values[i]!;
  e /= span;
  for (let i = span; i < values.length; i++) e += k * (values[i]! - e);
  return e;
}

function score(values: number[]): number {
  const vol = realisedVol(values);
  const z =
    (0.4 * (logReturn(values, 6) / Math.sqrt(6)) +
      0.35 * (logReturn(values, 12) / Math.sqrt(12)) +
      0.25 * (logReturn(values, 24) / Math.sqrt(24))) /
    vol;
  const trend = (ema(values, 5) / ema(values, 15) - 1) / vol;
  return 0.75 * z + 0.25 * trend;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function currentWeights(state: BarsState): Map<string, number> {
  const equity = Number(state.equity);
  const weights = new Map<string, number>();
  for (const { symbol } of state.hello.symbols) {
    const held = state.positions.get(symbol);
    weights.set(symbol, held === undefined || equity <= 0 ? 0 : Number(state.value(symbol, held.qty)) / equity);
  }
  return weights;
}

/**
 * Orders moving current weights toward `target`. Sells go first; buys are
 * limited to cash already on hand. Any buy that sell proceeds must fund is
 * returned as `deferred` to execute on the next batch.
 */
function ordersToward(
  state: BarsState,
  target: Map<string, number>,
  buysOnly: boolean,
): { orders: OrderInput[]; deferred: Map<string, number> | null } {
  const equity = Number(state.equity);
  const minTrade = Math.max(Number(state.hello.fees.min_notional_quote_units), MIN_TRADE_FRACTION * equity);
  const weights = currentWeights(state);
  const sells: SellInput[] = [];
  const buys: BuyInput[] = [];
  let cashLeft = Number(state.cash);
  let deferred: Map<string, number> | null = null;

  if (!buysOnly) {
    for (const { symbol } of state.hello.symbols) {
      const held = state.positions.get(symbol);
      if (held === undefined) continue;
      const value = Number(state.value(symbol, held.qty));
      const excess = value - (target.get(symbol) ?? 0) * equity;
      if (excess <= minTrade) continue;
      const qty = excess >= value ? held.qty : (held.qty * BigInt(Math.floor(excess))) / BigInt(Math.max(1, Math.floor(value)));
      if (qty <= 0n) continue;
      sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }

  for (const { symbol } of state.hello.symbols) {
    const want = (target.get(symbol) ?? 0) * equity - (weights.get(symbol) ?? 0) * equity;
    if (want <= minTrade) continue;
    const room = Number(state.weightRoom(symbol)) * 0.98;
    let spend = Math.min(want, cashLeft, room);
    // Pool-impact guard: shrink a buy whose modelled price impact against
    // the latest close depth would exceed ~150 bps, instead of paying a
    // thin pool for size the strategy does not need this bar.
    const impact = state.impactBps(symbol, BigInt(Math.max(0, Math.floor(spend))));
    if (impact !== null && impact > 150n) spend = (spend * 150) / Number(impact);
    if (spend <= minTrade) {
      deferred = target;
      continue;
    }
    buys.push({ side: 'buy', symbol, notional_quote_units: BigInt(Math.floor(spend)), max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashLeft -= spend;
    if (want - spend > minTrade) deferred = target;
  }

  const orders = [...sells, ...buys].slice(0, state.hello.caps.max_orders_per_bar);
  ordersSent += orders.length;
  return { orders, deferred };
}

function decideTarget(state: BarsState): Map<string, number> {
  const symbols = state.hello.symbols.map((s) => s.symbol);
  const scores = new Map(symbols.map((symbol) => [symbol, score(closes.get(symbol) ?? [1])]));
  const regime = median([...scores.values()]);
  const exposure = Math.max(0, Math.min(1, EXPO_BASE + EXPO_SLOPE * regime));
  const threshold = Math.max(ENTRY_Z - 0.6 * Math.max(regime, 0), 0);
  const ranked = [...symbols].sort((a, b) => scores.get(b)! - scores.get(a)!);
  const chosen = ranked.slice(0, TOP_K).filter((symbol) => scores.get(symbol)! > threshold);
  if (exposure > 0.55) {
    for (const symbol of ranked.slice(0, FILL_TOP)) {
      if (!chosen.includes(symbol)) chosen.push(symbol);
    }
  }
  const target = new Map<string, number>();
  if (chosen.length === 0 || exposure <= 0.02) return target;
  const raw = chosen.map((symbol) => Math.exp(0.7 * scores.get(symbol)!));
  const total = raw.reduce((a, b) => a + b, 0);
  chosen.forEach((symbol, i) => {
    target.set(symbol, Math.min(MAX_WEIGHT, (exposure * raw[i]!) / total));
  });
  return target;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (meta === undefined) continue;
      const price = Number(bar.c) / 10 ** meta.price_scale;
      const series = closes.get(bar.symbol) ?? [];
      series.push(price);
      closes.set(bar.symbol, series);
    }
    if (state.warmingUp) return [];

    const tradableBar = state.seq - state.warmupBars;
    const symbols = state.hello.symbols.map((s) => s.symbol).filter((symbol) => state.close(symbol) !== null);
    if (symbols.length === 0) return [];

    if (!seeded) {
      seeded = true;
      const target = new Map(symbols.map((symbol) => [symbol, SEED_EXPOSURE / symbols.length]));
      return ordersToward(state, target, false).orders;
    }

    // Staged rotation buys, funded by yesterday's sells.
    if (pendingTarget !== null) {
      const target = pendingTarget;
      pendingTarget = null;
      return ordersToward(state, target, true).orders;
    }

    // Crash brake.
    if (tradableBar >= FIRST_DECISION_BAR && tradableBar - lastBrake >= 12) {
      const medianRet6 = median(symbols.map((symbol) => logReturn(closes.get(symbol) ?? [1], 6)));
      const weights = currentWeights(state);
      const exposure = [...weights.values()].reduce((a, b) => a + b, 0);
      if (medianRet6 < CRASH_MEDIAN_RET6 && exposure > 0.35) {
        lastBrake = tradableBar;
        const target = new Map([...weights].map(([symbol, w]) => [symbol, w * 0.5]));
        return ordersToward(state, target, false).orders;
      }
    }

    // Minimum-trades safeguard (guardrail: at least 8 trades).
    if (!safeguardDone && tradableBar >= 60 && ordersSent < 10) {
      safeguardDone = true;
      const weights = currentWeights(state);
      const target = new Map(weights);
      const anchor = symbols.includes('SOL') ? 'SOL' : symbols[0]!;
      target.set(anchor, Math.min(MAX_WEIGHT, (target.get(anchor) ?? 0) + 0.02));
      const { orders, deferred } = ordersToward(state, target, false);
      pendingTarget = deferred;
      return orders;
    }

    if (tradableBar < FIRST_DECISION_BAR || tradableBar - lastDecision < REBALANCE_EVERY) return [];
    lastDecision = tradableBar;
    const target = decideTarget(state);
    const weights = currentWeights(state);
    let drift = 0;
    for (const symbol of symbols) drift += Math.abs((target.get(symbol) ?? 0) - (weights.get(symbol) ?? 0));
    if (drift < BAND) return [];
    const { orders, deferred } = ordersToward(state, target, false);
    pendingTarget = deferred;
    return orders;
  },
});
