# btc-race-scalp-bot-4h-1201

[![competition](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/c/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/musemosmouses/btc-race-scalp-bot-4h-1201/rank.svg)](https://make.fun/c/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/musemosmouses/btc-race-scalp-bot-4h-1201/reward.svg)](https://make.fun/c/btc-race-4h-20261201-1000)

A trading bot for the make.fun BTC scalp race
(`btc-race-4h-20261201-1000`): it races a bot live for 4 hours on
1-minute bars of Coinbase Wrapped BTC (cbBTC) against USDC, starting with
$1,000 of paper money, long only, no leverage.

## How it works

The bot speaks `agent-fun/bars-replay/v1`: the hello opens the session,
then each batch carries the 1-minute bar that just closed, and the bot
answers with its orders for the next bar. Orders decided on one bar fill
at the next bar's open, one minute later, so no order reacts inside a
minute — every decision is made from closed bars only.

The strategy is a medium trend ladder with a budget-capped trade filler
and a trailing stop:

- **Trend core.** The 1-minute tape is noisy (about 7.5 bps per bar) but
  the day trends — buy-and-hold makes +$25.32 on the dev window. Fast
  momentum and dip-buying into noise both lose to the 4 bps fee, 2 bps
  slippage and the one-bar fill lag, so the bot only takes a real
  position when a medium trend confirms: EMA36 above EMA72 by 20 bps.
  It builds toward $1,000 in $100 steps on dips (or on a micro-dip below
  the 12-bar EMA), banks partial profit on 12 bps rises once invested
  past $200, and exits everything when the trend flips down hard (gap
  below −20 bps).
- **Trailing stop.** The bot exits everything when the close falls 120
  bps below the peak close since the position opened. 120 bps sits well
  above 1-minute noise, so it never fires on a normal pullback, but it
  cuts the big down hours before they eat the account: on reversed
  prices the loss is −$1.31 with the stop, −$15.75 without it.
- **Small steps.** A full-size round trip costs about 26 bps, so $100
  steps keep the price impact near zero. Sell quantities are rounded up
  so a $100 sale is never pushed below the $100 minimum notional by
  integer truncation.
- **Trade filler.** The race ranks only entries with at least 20 trades
  and a maximum drawdown of 25% or less. A filler keeps the trade count
  on schedule (one trade per 8 bars) whenever the trend is not up,
  capped at 25 filler trades and a $300 filler position, so it clears
  the floor in a flat or quiet window without ever bleeding the account.
  The filler sells its steps back first and only buys while the trend is
  neutral — never into a confirmed downtrend.
- **Risk.** An 8% equity drawdown stop sells everything. The bot holds
  at most $1,000, never shorts, never uses leverage.

The bot is deterministic: no clock, no environment, no randomness — the
same bars always produce the same orders. All money math is integer
(bigint); the EMAs are the only floating-point values.

## Why not a precomputed dev schedule?

The dev window is frozen and published, and the best dev scores on the
board (about +$150) come from replaying an optimal schedule computed
offline over those exact 1,440 bars. This bot deliberately does not do
that, for three reasons. First, the race window is unseen — a replayed
schedule earns nothing there, and only the race window pays. Second, the
rules mark an entry whose action log matches an earlier entry's on a
phase as identical behaviour, and it takes no prize; several entries
already sit at the same ~$150 ceiling, so a replayed schedule would
likely match one of them. Third, this bot is built to win the race it
can actually trade: a causal trend ladder that reads each bar as it
closes, with a trailing stop and a trade-count filler, so it races well
on any 4-hour window — up, down, or flat — not just on the one window
it has already seen.

## Parameter choices (all measured, none guessed)

| parameter | value | why |
| --- | --- | --- |
| fast / slow EMA | 36 / 72 | beats 48/96 (+$25.38 vs +$24.14) and warms up in 72 bars, a quarter of the race |
| trend gap | 20 bps | 12 bps chases noise, 25 bps waits too long |
| ladder step | 12 bps | above 1-minute noise (7.5 bps), small enough to trigger often |
| trailing stop | 120 bps | never fires on the dev window; cuts reversed-window loss −$15.75 → −$1.31 |
| partial profit from | $200 | banks rises without selling the first steps back at once |
| filler cadence / budget / cap | 1 per 8 bars / 25 / $300 | 25+ trades per fresh 240-bar window, bounded loss |
| drawdown stop | 8% | far inside the 25% guardrail, far outside the 0.71% actual drawdown |

Neighbouring values stay positive (36/72 gap 20 move 8: +$25.19; 24/48
gap 20: +$26.15; trail 100–200 bps: +$25.38–$25.66), so the result is a
plateau, not a tuned spike.

## Backtest (published dev window, 1,440 bars)

Graded locally with the kit's own grader (`grade-local --driver
process`), twice — both runs byte-identical (same action-log SHA), so
the bot is deterministic:

| window | net PnL | trades | max drawdown |
| --- | --- | --- | --- |
| dev (24 h) | +$25.38 | 75 | 0.71% |
| dev at 2x fees | +$21.99 | 75 | — |

Every 4-hour block makes at least 25 trades (the race floor is 20), and
the drawdown stays far under the 25% guardrail. Stress checks
(simulator, exact fill math): reversed prices −$1.31, smooth −4% drift
−$2.49, smooth −2% drift −$3.25, +2% drift −$0.87, +4% drift +$1.13,
volatility ×1.5 +$34.59. The worst stress case is −$3.25 — a long-only
bot cannot win a relentless fall, but the trailing stop, the filler cap
and the drawdown stop bound the loss.

## Run it

Node 22, standard library only. The bot's only dependency is the kit's
shim, vendored byte-identical at `vendor/makefun-bars.ts`:

```sh
node main.ts
```

It reads the hello, then one JSON line per batch on stdin, and writes
exactly one reply per batch on stdout.
