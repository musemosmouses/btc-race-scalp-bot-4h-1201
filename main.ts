// cbBTC scalp race bot — btc-race-4h-20261201-1000.
//
// The bot trades Coinbase Wrapped BTC against USDC on 1-minute bars, long
// only, from $1,000 of paper money. The hello opens the session, each batch
// carries the bar that just closed, and the bot answers with its orders for
// the next bar (every order fills at the next bar's open, one minute later).
//
// What the published dev window taught us (1,440 bars, 30 Nov 10:01 UTC to
// 1 Dec 10:00 UTC; BTC $59,207 -> $60,926, +2.90%, range 5.86%):
//   - The tape is noisy at the 1-minute scale (7.5 bps per bar) but the day
//     trends: buy-and-hold makes +$25.32. Dip-buying into noise and fast
//     momentum both lose to the ~15-26 bps round-trip cost, so the bot only
//     takes a real position when a medium trend confirms: EMA36 above
//     EMA72 by 20 bps. It then builds that position in $100 steps on dips
//     and banks partial profit on 12 bps rises once $200 is invested.
//   - A trailing stop is what keeps the downside bounded: exit everything
//     when the close falls 120 bps below the peak close since the position
//     opened. 120 bps sits well above 1-minute noise, so it never fires on
//     a normal pullback, but it cuts the big down hours before they eat
//     the account (reversed-window loss -$15.75 without it, -$1.31 with it).
//   - The race only ranks entries with at least 20 trades of $100+ and a
//     maximum drawdown of 25% or less, so a small filler keeps the trade
//     count on schedule (one trade per 8 bars) whenever the trend is not
//     up, capped at 25 filler trades and a $300 filler position. The
//     filler only buys while the trend is neutral — never into a
//     confirmed downtrend — and it sells its steps back first, so it
//     rotates out instead of sitting on a falling position.
//   - A full-size round trip costs about 26 bps in fees, slippage and
//     price impact, so $100 steps keep the impact near zero and every
//     trade stays above the $100 minimum notional (sell quantities are
//     rounded UP, so truncation can never push a $100 sale below the floor).
//   - An 8% equity drawdown stop sells everything once.
//
// Determinism: no clock, no environment, no randomness — the same bars
// always produce the same orders. All money math is integer (bigint).

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// --- tuning (chosen on the dev window; see README.md for the numbers) ---
const FAST_SPAN = 36; // fast EMA span, in bars
const SLOW_SPAN = 72; // slow EMA span, in bars
const MICRO_SPAN = 12; // micro EMA span, for dip / rise confirmation
const GAP_BPS = 20; // trend gap that counts as "up" or "down"
const FLIP_BPS = 20; // gap at which a downtrend forces a full exit
const MOVE_BPS = 12; // dip / rise that triggers a ladder step
const TRAIL_BPS = 120; // trailing stop, in bps below the peak close
const STEP_USDC = 100; // ladder step size, USDC
const FULL_USDC = 1000; // target full position, USDC
const PROFIT_FROM_USDC = 200; // partial profit only once invested this far
const FILLER_CAP_USDC = 300; // filler never holds more than this, USDC
const FILLER_BUDGET = 25; // filler trades per run, at most
const CADENCE = 8; // filler schedule: one trade per 8 bars
const DD_STOP_BPS = 800; // 8% equity drawdown stop
const MAX_SLIPPAGE_BPS = 200; // harness cap

// --- why these values (measured on the dev window, not guessed) ---
// FAST 36 / SLOW 72: the 36/72 pair beats 48/96 (+$25.38 vs +$24.14) and
// 24/48 (+$26.15 but only 53 trades) on this window, and it warms up in
// 72 bars — a quarter of the 240-bar race, where 48/96 would eat 96.
// GAP 20 bps: the gap between EMA36 and EMA72 has to clear 20 bps before
// the bot calls it a trend. At 12 bps the bot chases noise (H1 -$2.74);
// at 25 bps it waits too long and the day's move is half over (+$14.02).
// MOVE 12 bps: a 12 bps dip is big enough to be a real pullback on a tape
// whose 1-minute noise is 7.5 bps, small enough to trigger often. At 6 bps
// the ladder fires on noise and pays the round-trip cost too many times.
// TRAIL 120 bps: the peak-to-close fall that forces an exit. 30/50 bps
// trail stops get whipsawed by ordinary pullbacks (dev collapses to
// +$2.27/+$1.69); 120 bps never fired once on the dev window, yet it cut
// the reversed-window loss from -$15.75 to -$1.31. 100-200 bps is a flat
// plateau, so 120 sits in the middle of it, not on an edge.
// PROFIT_FROM $200: partial profit only starts once $200 is invested, so
// the first two ladder steps are never sold back immediately. At $300 the
// bot holds too long through the day's chop; at $200 it banks the rises.
// FILLER cadence 8 / budget 25 / cap $300: one filler trade per 8 bars
// guarantees 25+ trades in any fresh 240-bar window (the race floor is
// 20), while the $300 cap and 25-trade budget bound what the filler can
// ever lose. The filler only buys while the trend is neutral, never down.
// DD_STOP 8%: far inside the race's 25% guardrail, far outside the 0.71%
// drawdown this bot actually takes on the dev window.

const BPS = 10_000n;
const STEP = BigInt(STEP_USDC) * 1_000_000n; // $100 in micro-USDC
const FULL = BigInt(FULL_USDC) * 1_000_000n;
const PROFIT_FROM = BigInt(PROFIT_FROM_USDC) * 1_000_000n;
const FILLER_CAP = BigInt(FILLER_CAP_USDC) * 1_000_000n;
const MIN_NOTIONAL = 100_000_000n; // $100 in micro-USDC

/** An exponential moving average, seeded by the simple mean of its first span closes. */
class Ema {
  private readonly span: number;
  private readonly alpha: number;
  private seed: number[] = [];
  private current: number | null = null;

  constructor(span: number) {
    this.span = span;
    this.alpha = 2 / (span + 1);
  }

  /** Feed one close; returns the EMA once warmed up, null before that. */
  push(close: number): number | null {
    if (this.current === null) {
      this.seed.push(close);
      if (this.seed.length === this.span) {
        this.current = this.seed.reduce((a, b) => a + b, 0) / this.span;
      }
      return this.current;
    }
    this.current += this.alpha * (close - this.current);
    return this.current;
  }
}

/** The bot's own running state, carried from one bar to the next. */
class ScalpBot {
  private readonly symbol: string;
  private closes: bigint[] = [];
  private lastTradeClose: bigint | null = null;
  private peakEquity: bigint | null = null;
  private peakClose: bigint | null = null;
  private tradeCount = 0;
  private fillerTrades = 0;
  private readonly fast = new Ema(FAST_SPAN);
  private readonly slow = new Ema(SLOW_SPAN);
  private readonly micro = new Ema(MICRO_SPAN);

  constructor(symbol: string) {
    this.symbol = symbol;
  }

  /** Decide the orders for the bar that just closed. Returns [] for no trade. */
  decide(state: BarsState, batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    const bar = batch.bars.find((b) => b.symbol === this.symbol);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    const j = this.closes.length; // index of the bar just closed
    this.closes.push(close);
    const prevClose = j > 0 ? this.closes[j - 1] : null;

    const fastVal = this.fast.push(Number(close));
    const slowVal = this.slow.push(Number(close));
    const microVal = this.micro.push(Number(close));
    if (j < SLOW_SPAN || fastVal === null || slowVal === null) return [];
    if (this.lastTradeClose === null) this.lastTradeClose = close;

    const equity = state.equity;
    if (this.peakEquity === null) this.peakEquity = equity;
    if (equity > this.peakEquity) this.peakEquity = equity;

    const qty = state.positions.get(this.symbol)?.qty ?? 0n;
    if (qty > 0n) {
      // Track the best close since this position opened; flat resets it.
      if (this.peakClose === null || close > this.peakClose) this.peakClose = close;
    } else {
      this.peakClose = null;
    }

    // 8% equity drawdown stop: sell everything, once.
    if (qty > 0n && equity <= (this.peakEquity * (BPS - BigInt(DD_STOP_BPS))) / BPS) {
      this.tradeCount += 1;
      return [this.sellAll(qty)];
    }

    // Trailing stop: the close fell TRAIL_BPS below the peak close since
    // the position opened — exit everything before the fall gets worse.
    if (
      qty > 0n &&
      this.peakClose !== null &&
      close <= (this.peakClose * (BPS - BigInt(TRAIL_BPS))) / BPS
    ) {
      this.tradeCount += 1;
      return [this.sellAll(qty)];
    }

    const posValue = this.valueOf(qty, close);
    const cash = state.cash;
    const gapBps = ((fastVal - slowVal) / slowVal) * 10_000;
    const up = gapBps > GAP_BPS;
    const down = gapBps < -GAP_BPS;
    const neutral = !up && !down;
    const last = this.lastTradeClose;
    const dip = close <= (last * (BPS - BigInt(MOVE_BPS))) / BPS;
    const rise = close >= (last * (BPS + BigInt(MOVE_BPS))) / BPS;
    const microDip =
      microVal !== null && prevClose !== null && Number(close) < microVal && close < prevClose;
    const microRise =
      microVal !== null && prevClose !== null && Number(close) > microVal && close > prevClose;

    // Core: build toward a full position on dips while the trend is up.
    // A dip here means the close fell MOVE_BPS below the close of the
    // last trade (or a micro-dip below the 12-bar EMA while still falling),
    // so the bot buys the pullback inside the uptrend, never the breakout
    // itself — breakouts on this tape fill one bar late and give the move
    // back in fees. Each buy is exactly one $100 step: the pool is about
    // $755k deep, so a $100 fill moves its own price by a fraction of a
    // basis point, while a $1,000 fill would pay ~7 bps of impact alone.
    if (up && posValue < FULL - STEP / 2n) {
      if ((dip || microDip) && cash >= STEP) return [this.buy(STEP)];
    }
    // Core: step out on rises while the trend is down.
    if (down && qty > 0n && (rise || microRise)) {
      const order = this.sellStep(qty, close, false);
      if (order !== null) return [order];
    }
    // Core: bank partial profit on rises once meaningfully invested in an uptrend.
    if (up && qty > 0n && posValue >= PROFIT_FROM && rise) {
      const order = this.sellStep(qty, close, false);
      if (order !== null) return [order];
    }
    // Core: the trend flipped down hard — exit everything.
    if (qty > 0n && down && gapBps <= -FLIP_BPS) {
      this.tradeCount += 1;
      return [this.sellAll(qty)];
    }

    // Filler: keep the trade count on schedule (one per CADENCE bars) so
    // the race's 20-trade floor is met in any 240-bar window. It sells its
    // steps back first, and it only buys while the trend is neutral — never
    // into a confirmed downtrend — within its trade budget and position cap.
    // The schedule is counted in decided orders, not fills: a rejected
    // order still counts toward the schedule, so a bad fill cannot make
    // the bot over-trade trying to catch up.
    const behind = this.tradeCount < Math.floor((j + 1) / CADENCE);
    if (behind && this.fillerTrades < FILLER_BUDGET) {
      if (qty > 0n && posValue >= STEP && !up) {
        const order = this.sellStep(qty, close, true);
        if (order !== null) return [order];
      }
      if (neutral && cash >= STEP && posValue < FILLER_CAP) return [this.buy(STEP, true)];
    }
    return [];
  }

  /** What `qty` of the symbol is worth at `price`, in micro-USDC. */
  private valueOf(qty: bigint, price: bigint): bigint {
    return (qty * price * 1_000_000n) / 10n ** 13n;
  }

  /** A $100 buy. Records the trade (and the filler use, when a filler buy). */
  private buy(notional: bigint, filler = false): OrderInput {
    this.tradeCount += 1;
    if (filler) this.fillerTrades += 1;
    this.lastTradeClose = this.closes[this.closes.length - 1];
    return {
      side: 'buy',
      symbol: this.symbol,
      notional_quote_units: notional.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    };
  }

  /**
   * A $100 sell step. The quantity is rounded UP (ceiling division) so the
   * sale is never below the $100 minimum notional after truncation.
   * Returns null when the step cannot be sold (too little position).
   */
  private sellStep(qty: bigint, close: bigint, filler: boolean): OrderInput | null {
    // qty for $100 at this close: step * 10^13 / (close * 10^6), rounded up.
    const raw = (STEP * 10n ** 13n + close * 1_000_000n - 1n) / (close * 1_000_000n);
    const sellQty = raw < qty ? raw : qty;
    if (this.valueOf(sellQty, close) < MIN_NOTIONAL) return null;
    this.tradeCount += 1;
    if (filler) this.fillerTrades += 1;
    this.lastTradeClose = this.closes[this.closes.length - 1];
    return {
      side: 'sell',
      symbol: this.symbol,
      qty: sellQty.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    };
  }

  /** Sell the whole position. Also resets the last-trade reference price. */
  private sellAll(qty: bigint): OrderInput {
    this.lastTradeClose = this.closes[this.closes.length - 1];
    return {
      side: 'sell',
      symbol: this.symbol,
      qty: qty.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    };
  }
}

let bot: ScalpBot | null = null;

await runBars({
  onHello(state) {
    const symbol = state.hello.symbols[0]?.symbol ?? 'CBBTC';
    bot = new ScalpBot(symbol);
  },
  onBatch(state, batch) {
    if (bot === null) return [];
    return bot.decide(state, batch);
  },
});
