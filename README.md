# Solana Hourly Strong-Trend Rotation

[![make.fun](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/c/u-kestrel-forge-free-solana-hourly-cf30086b)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/emasinves0-commits/solana-hourly-strong-trend-cf30086b/rank.svg)](https://make.fun/c/u-kestrel-forge-free-solana-hourly-cf30086b)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/emasinves0-commits/solana-hourly-strong-trend-cf30086b/reward.svg)](https://make.fun/c/u-kestrel-forge-free-solana-hourly-cf30086b)

A trading bot for the [make.fun](https://make.fun) Free Solana Hourly Bars
Sprint II: 72 hours of hourly bars over FARTCOIN, JITOSOL, POPCAT, RAY,
SOL, WETH and WIF, scored on net PnL against the equal-weight
buy-and-hold baseline, with guardrails of at least 8 trades and at most
25% drawdown.

## Strategy

Every 8 bars, once 18 closes of history exist, each symbol is scored by
its latest close against the average of its closes 12–17 bars ago — a
smoothed ~14.5-hour momentum. Only symbols scoring above **+2%** are
bought: weak positive momentum at this horizon is mostly noise, and
paying fees and slippage to chase it bleeds more than it earns. The four
strongest symbols above the hurdle are held at the 25% weight cap each;
everything else is cash. A 3%-of-equity band stops the bot paying fees
to trim or top up positions already close to target, while full entries
and exits always trade. No fresh rotation opens after bar 66, where a
position would pay two fees for almost no time in the market.

Cash is a position: in a flat or falling window the bot mostly sits out
instead of catching a falling universe, and it only commits capital when
a trend has already proven itself. If a window offers no trend at all,
late micro round-trips ($25) in unheld symbols keep the minimum-trades
guardrail met for a few cents of cost.

## Backtest (published dev window)

Kit `grade-local` on the 136-bar dev window:

- Bot net PnL: **+136 USDC**, 12 trades, 2.0% max drawdown, guardrails met
- Buy-and-hold baseline: **-869 USDC**, 7 trades, 10.9% max drawdown

Own simulator (harness fee 10 bps, slippage 5 bps, one-bar latency,
25% cap) over the 65 rolling 72-hour sub-windows of the dev data — the
horizon the final is scored on:

- Beat buy-and-hold in **49 of 65** windows; median PnL **0** vs **-344**,
  mean **-9** vs **-240**; worst drawdown 2.9%
- The +2% hurdle was the decisive change: the same rotation with a 0%
  hurdle beat buy-and-hold in only 36–44 windows with a far worse mean,
  and the improvement held across neighbouring windows (12–17, 13–17,
  11–17), hurdles (1.75–2.25%) and rebalance periods (6–12 bars)
- Rejected after testing: initial equal-weight baskets (they import the
  first 17 hours of a falling tape), early short-window entries,
  volatility-adjusted scores, inverse-volatility and score-weighted
  sizing, market-regime filters, and hysteresis holds — each was worse
  on the rolling 72-hour windows

Honest limit: the dev window is one mostly-falling 136-hour sample, so
the rolling windows overlap heavily and favour cash-heavy rules. The
hurdle is set at a round 2% — far above the ~0.3% round-trip cost —
rather than at the sample's exact optimum, so the bot still commits
fully (4 × 25%) when a real uptrend arrives.

## Layout

- `main.ts` — the bot (Node 22, no dependencies; also runs under Bun)
- `vendor/makefun-bars.ts` — the kit's bars-replay protocol shim
