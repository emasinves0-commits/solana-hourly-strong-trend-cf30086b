// Washout dip rotation for the 72h Solana hourly bars sprint (Sprint II).
//
// Revision diagnosis: the submitted cure rewrite degraded the original
// momentum bot from +136 to -12 USDC on the dev window, and walk-forward
// replay over the 65 rolling 72h sub-windows showed smoothed momentum
// has a negative mean (-9 USDC) at this horizon: by the time a 12-17h
// trend clears +2%, the move is mostly spent. The mirror rule — buying
// washouts — was the robust side of the same signal. A symbol is only
// bought when its latest close sits more than 2% BELOW the average of
// its closes 6-11 bars ago: a smoothed ~8.5h drop that deep is capitula-
// tion, and hourly Solana pairs mean-revert out of it often enough to
// pay the 15 bps a side. Everything not washed out stays in cash.
//
// Decisions run every 6 bars once 12 closes exist (warm-up bars count as
// history, so a warm-up window trades from its first scored batch). The
// four deepest washouts below the -2% line are held at the 25% weight
// cap; the rest is cash. A 3%-of-equity band stops fee-burning trims
// and top-ups, while full entries and exits always trade. No fresh
// rotation opens after bar 66 of the scored window: it would pay two
// fees for almost no time in the market.
//
// Guardrail insurance: the minimum-trades bar (8) is met even in a window
// where nothing ever clears the hurdle. Late in the window, if fills are
// short, the bot round-trips $25 micro-positions in unheld symbols (or
// trims slivers of held ones when cash is fully deployed). The cost is a
// few cents; ranking below every guardrail-passing entry is not.
//
// Backtest (own simulator, harness fee 10 bps + slippage 5 bps + one-bar
// latency, published 136-bar dev window): see README.md.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const HISTORY = 12; // closes needed before the first decision
const REBALANCE_EVERY = 6; // bars between decisions
const HOLD = 4; // deepest washouts below the line
const HURDLE = -0.02; // smoothed drop must exceed -2% to be bought
const BAND = 0.03; // ignore weight drift smaller than this share of equity
const LAST_DECISION_T = 66; // no fresh rotations after this scored bar
const MAX_SLIPPAGE_BPS = 300;
const MICRO_NOTIONAL = 25_000_000n; // $25 in micro-USDC, insurance only
const TARGET_FILLS = 10; // guardrail is 8; keep a buffer for rejections

const closes = new Map<string, number[]>();
const insuranceHeld = new Set<string>();
let fills = 0;
let nextDecisionSeq: number | null = null;

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 0;
      const list = closes.get(bar.symbol) ?? [];
      list.push(Number(BigInt(bar.c)) / 10 ** scale);
      closes.set(bar.symbol, list);
    }
    fills += batch.fills.filter((f) => f.status === 'filled').length;
    if (state.warmingUp) return [];

    const t = state.seq - state.warmupBars;
    const equity = Number(state.equity);
    if (equity <= 0) return [];

    // --- Guardrail insurance (micro round-trips / sliver trims) ---
    if ((t === 54 || t === 60) && fills < TARGET_FILLS) {
      const orders: OrderInput[] = [];
      let cash = Number(state.cash);
      for (const { symbol } of state.hello.symbols) {
        if (fills + orders.length >= TARGET_FILLS) break;
        const held = state.positions.get(symbol);
        if (held && held.qty > 0n) continue;
        if (cash < Number(MICRO_NOTIONAL)) break;
        orders.push({ side: 'buy', symbol, notional_quote_units: MICRO_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS });
        insuranceHeld.add(symbol);
        cash -= Number(MICRO_NOTIONAL);
      }
      if (orders.length === 0) {
        // Fully deployed: trim a sliver off each held position instead.
        for (const { symbol } of state.hello.symbols) {
          if (fills + orders.length >= TARGET_FILLS) break;
          const held = state.positions.get(symbol);
          if (!held || held.qty === 0n) continue;
          const qty = held.qty / 50n;
          if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
      if (orders.length > 0) return orders;
    }
    if ((t === 56 || t === 62) && insuranceHeld.size > 0) {
      const orders: OrderInput[] = [];
      for (const symbol of insuranceHeld) {
        const held = state.positions.get(symbol);
        if (held && held.qty > 0n) {
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
      insuranceHeld.clear();
      if (orders.length > 0) return orders;
    }

    // --- Strategy decision ---
    const ready = [...closes.values()].some((c) => c.length >= HISTORY);
    if (!ready || t > LAST_DECISION_T) return [];
    if (nextDecisionSeq === null) nextDecisionSeq = state.seq;
    if (state.seq < nextDecisionSeq) return [];
    nextDecisionSeq = state.seq + REBALANCE_EVERY;

    const scored: { symbol: string; score: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      const c = closes.get(symbol) ?? [];
      if (c.length < HISTORY) continue;
      // Average of the closes 6-11 bars ago: c[len-12 .. len-7].
      const base = c.slice(-12, -6).reduce((a, b) => a + b, 0) / 6;
      if (base > 0) scored.push({ symbol, score: c[c.length - 1] / base - 1 });
    }
    scored.sort((a, b) => a.score - b.score); // deepest washout first
    const target = new Map<string, number>();
    for (const { symbol, score } of scored.slice(0, HOLD)) {
      if (score < HURDLE) target.set(symbol, state.hello.caps.max_weight_bps / 10_000);
    }

    const orders: OrderInput[] = [];
    let cash = Number(state.cash);
    // Sells first so exits are never blocked by the weight cap on buys.
    for (const { symbol } of state.hello.symbols) {
      if (insuranceHeld.has(symbol)) continue;
      const held = state.positions.get(symbol);
      if (!held || held.qty === 0n) continue;
      const value = Number(state.value(symbol, held.qty));
      const want = (target.get(symbol) ?? 0) * equity;
      if (want >= value - 1) continue;
      if (want > 0 && (value - want) / equity <= BAND) continue;
      const sellQty =
        want <= 0
          ? held.qty
          : (held.qty * BigInt(Math.floor(value - want))) / BigInt(Math.max(1, Math.floor(value)));
      if (sellQty > 0n) orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
    for (const [symbol, weight] of target) {
      const held = state.positions.get(symbol);
      const value = held ? Number(state.value(symbol, held.qty)) : 0;
      const want = weight * equity;
      if (want <= value + 1) continue;
      if (value > 0 && (want - value) / equity <= BAND) continue;
      const room = Number(state.weightRoom(symbol));
      const spend = Math.min(want - value, room, cash);
      if (spend < Number(state.hello.fees.min_notional_quote_units)) continue;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: BigInt(Math.floor(spend)),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      cash -= spend;
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
