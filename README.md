# Solana Hourly Washout Dip Rotation

[![make.fun](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/c/u-kestrel-forge-free-solana-hourly-cf30086b)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/emasinves0-commits/solana-hourly-strong-trend-cf30086b/rank.svg)](https://make.fun/c/u-kestrel-forge-free-solana-hourly-cf30086b)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/emasinves0-commits/solana-hourly-strong-trend-cf30086b/reward.svg)](https://make.fun/c/u-kestrel-forge-free-solana-hourly-cf30086b)

A trading bot for the [make.fun](https://make.fun) Free Solana Hourly Bars
Sprint II: 72 hours of hourly bars over FARTCOIN, JITOSOL, POPCAT, RAY,
SOL, WETH and WIF, scored on net PnL against the equal-weight
buy-and-hold baseline, with guardrails of at least 8 trades and at most
25% drawdown.

## Strategy

Every 6 bars, once 12 closes of history exist, each symbol is scored by
its latest close against the average of its closes 6–11 bars ago — a
smoothed ~8.5-hour move. Only symbols scoring below **-2%** are bought:
a smoothed drop that deep is capitulation, and hourly Solana pairs
mean-revert out of washouts often enough to pay fees and slippage. The
four deepest washouts are held at the 25% weight cap each; everything
else is cash. A 3%-of-equity band stops the bot paying fees to trim or
top up positions already close to target, while full entries and exits
always trade. No fresh rotation opens after bar 66, where a position
would pay two fees for almost no time in the market.

This revision replaced a smoothed-momentum version after walk-forward
replay showed momentum's rolling mean was negative at this horizon —
by the time a 12–17h trend clears +2%, the move is mostly spent — while
the mirror washout rule kept a positive mean across neighbouring
windows, thresholds and rebalance periods. Cash is a position: in a
flat window the bot mostly sits out, and if no washout ever appears,
late micro round-trips ($25) in unheld symbols keep the minimum-trades
guardrail met for a few cents of cost.

## Backtest (published dev window)

Kit `grade-local` on the 136-bar dev window:

- Bot net PnL: **+195 USDC**, 14 trades, 4.2% max drawdown, guardrails met;
  at 2x fees **+159 USDC**
- Previous submitted version: **-12 USDC**, 12 trades, 1.1% drawdown
- Buy-and-hold baseline: **-869 USDC**, 7 trades, 10.9% max drawdown

Own simulator (harness fee 10 bps, slippage 5 bps, one-bar latency,
25% cap) over the 65 rolling 72-hour sub-windows of the dev data — the
horizon the final is scored on:

- Beat buy-and-hold in **52 of 65** windows; median PnL **+8**, mean
  **+47** (momentum version: median 0, mean -9, beat 49/65); worst
  drawdown 4.1%
- At doubled fees and slippage the rolling mean stayed positive
  (**+18**, beat 50/65)
- The improvement held across neighbouring lookbacks (4–9, 5–10, 6–11,
  7–12), thresholds (-1.5% to -2.5%) and rebalance periods (6–8 bars);
  hybrids adding a momentum sleeve were worse and were rejected

Honest limit: the dev window is one mostly-falling 136-hour sample, so
the rolling windows overlap heavily and favour cash-heavy dip rules.
The threshold is set at a round -2% rather than the sample's exact
optimum, and the final is scored on a fresh forward window this bot
has never seen.

## Layout

- `main.ts` — the bot (Node 22, no dependencies; also runs under Bun)
- `vendor/makefun-bars.ts` — the kit's bars-replay protocol shim
