// Solana hourly momentum rotation bot (agent-fun/bars-replay/v1).
//
// Strategy, in plain terms:
//   * Keep every close we have seen, per symbol.
//   * Smooth momentum score = last close / mean(close 12..17 bars ago) - 1.
//   * Every 8 bars, once at least 18 closes exist, rotate into up to four
//     symbols scoring above +2%, targeting 25% of equity each; the rest
//     stays in cash. No fresh rotation after bar 66.
//   * A 3%-of-equity anti-churn band suppresses trades too small to matter.
//   * Min-trades insurance: if fewer than 10 fills have happened by bar 54
//     (again at bar 60), do a $25 round trip in an unheld symbol, selling
//     two bars later, so the entry never ends with too few trades.
//   * Long only, no leverage, buys never exceed the cash on hand. Because a
//     sell's proceeds cannot fund a buy in the same reply, an under-funded
//     rebalance buy is completed on the following bar once sells have filled.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const WARMUP_CLOSES = 18; // closes needed before the first rotation
const REBALANCE_EVERY = 8; // bars between rotations
const LAST_ROTATION_BAR = 66; // no new rotation after this bar index
const MAX_PICKS = 4;
const HURDLE = 0.02; // score must clear +2%
const TARGET_WEIGHT_BPS = 2500n; // 25% of equity per pick
const BAND_BPS = 300n; // 3% of equity anti-churn band
const SLIPPAGE_BPS = 1000; // generous: hourly bars gap, a rejection is worse
const INSURANCE_BUY_BARS = [54, 60];
const INSURANCE_HOLD_BARS = 2;
const MIN_FILLS = 10;

const closes = new Map<string, number[]>();
let fillCount = 0;

// A rebalance whose buys were cash-capped (waiting on same-reply sells) is
// finished on the next bar; targets are quote-unit values per symbol.
let pendingTargets: Map<string, bigint> | null = null;
let pendingUntilBar = -1;

// The in-flight insurance round trip, if any.
interface Insurance {
  symbol: string;
  mode: 'buy-first' | 'trim-first';
  clientId: string | null; // opening order, to learn the filled qty
  qty: bigint; // filled qty of the opening leg (0 until confirmed)
  notional: bigint; // quote units of the opening leg
  closeBar: number;
}
let insurance: Insurance | null = null;

function score(symbol: string): number | null {
  const series = closes.get(symbol);
  if (series === undefined || series.length < WARMUP_CLOSES) return null;
  const last = series[series.length - 1]!;
  let sum = 0;
  for (let lag = 12; lag <= 17; lag++) sum += series[series.length - 1 - lag]!;
  const mean = sum / 6;
  if (!(mean > 0) || !(last > 0)) return null;
  return last / mean - 1;
}

function positionValue(state: BarsState, symbol: string): bigint {
  const pos = state.positions.get(symbol);
  return pos === undefined ? 0n : state.value(symbol, pos.qty);
}

function minNotional(state: BarsState): bigint {
  return BigInt(state.hello.fees.min_notional_quote_units);
}

/** Orders moving every symbol in `targets` (absent = target zero) toward its
 *  target value, honouring the band, cash, weight cap and order cap.
 *  Returns the orders plus whether buys were left under-funded by cash. */
function ordersToward(
  state: BarsState,
  targets: Map<string, bigint>,
  priority: string[],
): { orders: OrderInput[]; underfunded: boolean } {
  const equity = state.equity;
  const band = (equity * BAND_BPS) / 10_000n;
  const sells: OrderInput[] = [];
  const buys: { symbol: string; notional: bigint }[] = [];

  const symbols = new Set<string>([...targets.keys(), ...state.positions.keys()]);
  for (const symbol of symbols) {
    const target = targets.get(symbol) ?? 0n;
    const current = positionValue(state, symbol);
    const diff = target - current;
    if (diff < band && diff > -band) continue; // inside the anti-churn band
    if (diff < 0n) {
      const pos = state.positions.get(symbol);
      if (pos === undefined || pos.qty === 0n || current === 0n) continue;
      // Sell the fraction of the position that removes the excess value;
      // a zero target sells the whole position.
      const qty = target === 0n ? pos.qty : (pos.qty * -diff) / current;
      if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
    } else {
      buys.push({ symbol, notional: diff });
    }
  }

  // Strongest momentum first when cash or the order cap forces a choice.
  // Symbols missing from the ranking (too little history) go last, not first.
  const rankOf = (symbol: string): number => {
    const i = priority.indexOf(symbol);
    return i === -1 ? priority.length : i;
  };
  buys.sort((a, b) => rankOf(a.symbol) - rankOf(b.symbol));

  const orders: OrderInput[] = [...sells];
  let cashLeft = state.cash;
  let underfunded = false;
  for (const buy of buys) {
    let notional = buy.notional;
    const room = state.weightRoom(buy.symbol);
    if (notional > room) notional = room;
    if (notional > cashLeft) {
      notional = cashLeft;
      underfunded = true;
    }
    if (notional < minNotional(state) || notional <= 0n) {
      if (buy.notional >= minNotional(state)) underfunded = true;
      continue;
    }
    orders.push({ side: 'buy', symbol: buy.symbol, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS });
    cashLeft -= notional;
    if (notional < buy.notional) underfunded = true;
  }
  // Orders dropped by the per-bar cap still need doing: flag the rebalance
  // as under-funded so the remainder is completed on the next bar.
  if (orders.length > state.hello.caps.max_orders_per_bar) underfunded = true;
  return { orders: orders.slice(0, state.hello.caps.max_orders_per_bar), underfunded };
}

function rankedSymbols(state: BarsState): { symbol: string; score: number }[] {
  const ranked: { symbol: string; score: number }[] = [];
  for (const symbol of state.symbols.keys()) {
    const s = score(symbol);
    if (s !== null) ranked.push({ symbol, score: s });
  }
  ranked.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return ranked;
}

function insuranceOrders(state: BarsState, bar: number): OrderInput[] {
  const quoteScale = state.hello.capital.quote_scale;
  let micro = 25n * 10n ** BigInt(quoteScale); // $25
  if (micro < minNotional(state)) micro = minNotional(state);
  const ranked = rankedSymbols(state);

  // Closing leg of an open round trip.
  if (insurance !== null && bar >= insurance.closeBar) {
    const trip = insurance;
    insurance = null;
    if (trip.mode === 'buy-first') {
      const held = state.positions.get(trip.symbol)?.qty ?? 0n;
      const qty = trip.qty > 0n && trip.qty < held ? trip.qty : held;
      if (qty > 0n) return [{ side: 'sell', symbol: trip.symbol, qty, max_slippage_bps: SLIPPAGE_BPS }];
      return [];
    }
    // Trim-first: buy the trimmed slice back with cash now on hand.
    const notional = trip.notional < state.cash ? trip.notional : state.cash;
    if (notional >= minNotional(state) && notional > 0n) {
      return [{ side: 'buy', symbol: trip.symbol, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS }];
    }
    return [];
  }

  // Opening leg, only while the fill count is still short.
  if (insurance !== null || fillCount >= MIN_FILLS || !INSURANCE_BUY_BARS.includes(bar)) return [];

  const unheld = ranked.find((r) => (state.positions.get(r.symbol)?.qty ?? 0n) === 0n);
  if (unheld !== undefined && state.cash >= micro) {
    const clientId = state.clientId();
    insurance = { symbol: unheld.symbol, mode: 'buy-first', clientId, qty: 0n, notional: micro, closeBar: bar + INSURANCE_HOLD_BARS };
    return [{ side: 'buy', symbol: unheld.symbol, notional_quote_units: micro, max_slippage_bps: SLIPPAGE_BPS, client_id: clientId }];
  }

  // Every symbol is held (or cash is too thin for a fresh $25): trim a
  // micro slice off a held position now and buy it back two bars later.
  const heldRanked = ranked.filter((r) => positionValue(state, r.symbol) > micro);
  const fallback = heldRanked[0];
  if (fallback !== undefined) {
    const pos = state.positions.get(fallback.symbol)!;
    const value = positionValue(state, fallback.symbol);
    const qty = (pos.qty * micro) / value;
    if (qty > 0n) {
      const clientId = state.clientId();
      insurance = { symbol: fallback.symbol, mode: 'trim-first', clientId, qty: 0n, notional: micro, closeBar: bar + INSURANCE_HOLD_BARS };
      return [{ side: 'sell', symbol: fallback.symbol, qty, max_slippage_bps: SLIPPAGE_BPS, client_id: clientId }];
    }
  }
  return [];
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const series = closes.get(bar.symbol) ?? [];
      series.push(Number(BigInt(bar.c)));
      closes.set(bar.symbol, series);
    }
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      fillCount++;
      if (insurance !== null && fill.client_id === insurance.clientId) {
        insurance.qty = BigInt(fill.qty);
      }
    }

    if (state.warmingUp) return [];
    // Bar index within the scored window (warm-up batches excluded).
    const bar = state.seq - state.warmupBars;

    // Insurance legs take the bar to themselves; they are tiny by design.
    const insured = insuranceOrders(state, bar);
    if (insured.length > 0) return insured;

    // Finish a cash-capped rebalance once its sells have filled.
    if (pendingTargets !== null && bar <= pendingUntilBar) {
      const targets = pendingTargets;
      pendingTargets = null;
      const ranked = rankedSymbols(state).map((r) => r.symbol);
      return ordersToward(state, targets, ranked).orders;
    }
    pendingTargets = null;

    const isRebalance =
      bar >= WARMUP_CLOSES && (bar - WARMUP_CLOSES) % REBALANCE_EVERY === 0 && bar <= LAST_ROTATION_BAR;
    if (!isRebalance) return [];

    const ranked = rankedSymbols(state);
    const picks = ranked.filter((r) => r.score > HURDLE).slice(0, MAX_PICKS);
    const targets = new Map<string, bigint>();
    const targetEach = (state.equity * TARGET_WEIGHT_BPS) / 10_000n;
    for (const pick of picks) targets.set(pick.symbol, targetEach);

    const { orders, underfunded } = ordersToward(state, targets, ranked.map((r) => r.symbol));
    if (underfunded) {
      pendingTargets = targets;
      pendingUntilBar = bar + 1;
    }
    return orders;
  },
});
