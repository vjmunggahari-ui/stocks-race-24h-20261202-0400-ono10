// Step-catcher: a long-only trend bot for the four tokenized stocks.
//
// Idea in one line: catch the start of a sharp upward step, confirm the
// slower trend is still with us, add only when price comes back to us,
// and get out the moment the slow trend dies or the move gives back 2%.
//
// Entry  -- a fast 10-minute step: the close is at least STEP_BPS above
//          the close 10 bars ago, AND the 30-minute return is still
//          positive (30-bar momentum confirmation). The step must be
//          fresh: it crossed the threshold on this very bar, so the bot
//          buys the start of the move, not a move that already ran.
// Scale-in -- ONLY on a pullback: while holding, if the close drifts back
//          to within PULLBACK_BPS above the entry reference price and the
//          30-minute trend is still up, add a second slice. Never chase a
//          runaway move: no add is ever sent while price is extended.
// Exit   -- the first of: the 60-minute return turns negative (trend
//          death), or the close falls TRAIL_BPS below the highest close
//          seen since entry (2% trailing stop).
// Safety -- a 25% slice per buy, at most two slices per asset (the 50%
//          weight cap is also enforced by the harness), a short cooldown
//          after every exit so a whipsaw cannot re-enter instantly, and
//          an equity drawdown guard that flattens everything and pauses
//          new entries if equity ever falls 5% below its peak.
//
// Everything is deterministic: decisions use only the bars the harness
// sends, in order. No clock, no environment, no randomness.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

// ---- tunables (all in basis points unless noted) -------------------------
const STEP_BARS = 10; // fast step window
const STEP_BPS = 25; // step must rise at least 0.25% over 10 bars
const MOM_BARS = 30; // momentum confirmation window
const MOM_MIN_BPS = 0; // 30-bar return must stay positive
const EXIT_BARS = 60; // trend-death window
const TRAIL_BPS = 200; // 2% trailing stop from the post-entry peak
const PULLBACK_BPS = 20; // scale-in only within 0.20% above entry ref
const SLICE_BPS = 2500; // 25% of equity per slice
const MAX_SLICES = 2; // at most two slices per asset (<= 50% weight)
const COOLDOWN_BARS = 10; // bars to wait after an exit before re-entry
const DD_GUARD_BPS = 500; // 5% equity drawdown -> flatten + pause
const DD_PAUSE_BARS = 120; // pause length after the guard fires
const SLIPPAGE_BPS = 100; // 1% max slippage vs latest close on every order

const SYMBOLS = ["NVDAX", "QQQX", "SPYX", "TSLAX"];

interface AssetBook {
  closes: number[]; // closes in USDC per token, oldest first
  entryRef: number; // close at the bar the first slice was decided on
  peak: number; // highest close seen while holding
  slices: number; // slices currently held (0, 1 or 2)
  lastExitSeq: number; // seq of the last exit, for the cooldown
  pendingBuySeq: number; // seq a buy was decided on, awaiting its fill
}

function freshBook(): AssetBook {
  return {
    closes: [],
    entryRef: 0,
    peak: 0,
    slices: 0,
    lastExitSeq: -1_000_000,
    pendingBuySeq: -1_000_000,
  };
}

const books = new Map<string, AssetBook>();
for (const s of SYMBOLS) books.set(s, freshBook());

let peakEquity = 0n;
let pauseUntilSeq = -1;

function retBps(closes: number[], barsBack: number): number | null {
  if (closes.length <= barsBack) return null;
  const now = closes[closes.length - 1]!;
  const then = closes[closes.length - 1 - barsBack]!;
  if (then <= 0) return null;
  return ((now - then) / then) * 10_000;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    if (state.warmingUp) return orders;

    // Fold the new closes into each asset's history.
    for (const bar of batch.bars) {
      const book = books.get(bar.symbol);
      if (!book) continue;
      const scale = state.symbols.get(bar.symbol)!.price_scale;
      book.closes.push(Number(BigInt(bar.c)) / 10 ** scale);
      if (book.closes.length > 80) book.closes.shift();
    }

    // Equity drawdown guard: track the peak, flatten + pause on a 5% fall.
    const equity = state.equity;
    if (equity > peakEquity) peakEquity = equity;
    const guardHit =
      peakEquity > 0n &&
      equity < (peakEquity * BigInt(10_000 - DD_GUARD_BPS)) / 10_000n;
    if (guardHit && state.seq > pauseUntilSeq) {
      pauseUntilSeq = state.seq + DD_PAUSE_BARS;
    }

    let cashLeft = state.cash;
    const paused = state.seq <= pauseUntilSeq;

    for (const symbol of SYMBOLS) {
      const book = books.get(symbol)!;
      const close = book.closes[book.closes.length - 1];
      if (close === undefined) continue;
      const held = state.positions.get(symbol);
      const holding = held !== undefined && held.qty > 0n;

      // A buy decided last bar fills at this bar's open; its position is
      // in the account by now, so clear the pending flag once seen.
      if (holding && book.pendingBuySeq >= 0) {
        book.pendingBuySeq = -1_000_000;
      }

      if (holding) {
        if (close > book.peak) book.peak = close;
        const stepDown = retBps(book.closes, EXIT_BARS);
        const trendDead = stepDown !== null && stepDown < 0;
        const stoppedOut = close <= book.peak * (1 - TRAIL_BPS / 10_000);
        if (guardHit || trendDead || stoppedOut) {
          orders.push({
            side: "sell",
            symbol,
            qty: held.qty,
            max_slippage_bps: SLIPPAGE_BPS,
          });
          book.slices = 0;
          book.lastExitSeq = state.seq;
          book.peak = 0;
          continue;
        }
        // Scale-in only on a pullback toward the entry reference, with
        // the 30-minute trend still up. Never add while extended.
        const mom = retBps(book.closes, MOM_BARS);
        const nearEntry =
          close <= book.entryRef * (1 + PULLBACK_BPS / 10_000) &&
          close >= book.entryRef * (1 - PULLBACK_BPS / 10_000);
        const awaitingFill = state.seq - book.pendingBuySeq <= 1;
        if (
          !paused &&
          book.slices < MAX_SLICES &&
          nearEntry &&
          mom !== null &&
          mom > MOM_MIN_BPS &&
          !awaitingFill
        ) {
          const slice = (state.equity * BigInt(SLICE_BPS)) / 10_000n;
          const room = state.weightRoom(symbol);
          const spend = slice < room ? slice : room;
          const affordable = spend < cashLeft ? spend : cashLeft;
          if (affordable >= 1_000_000n) {
            orders.push({
              side: "buy",
              symbol,
              notional_quote_units: affordable,
              max_slippage_bps: SLIPPAGE_BPS,
            });
            cashLeft -= affordable;
            book.slices += 1;
            book.pendingBuySeq = state.seq;
          }
        }
        continue;
      }

      // Flat: look for a fresh step-catcher entry. "Fresh" means the
      // 10-bar step crossed the threshold on THIS bar: the step a bar
      // ago was still below it. Entering only at the crossing keeps us
      // from buying late into a move that already ran several bars.
      book.slices = 0;
      if (paused) continue;
      if (state.seq - book.lastExitSeq < COOLDOWN_BARS) continue;
      if (state.seq - book.pendingBuySeq <= 1) continue;
      const step = retBps(book.closes, STEP_BARS);
      const stepPrev = retBps(book.closes.slice(0, -1), STEP_BARS);
      const mom = retBps(book.closes, MOM_BARS);
      if (
        step !== null &&
        step >= STEP_BPS &&
        stepPrev !== null &&
        stepPrev < STEP_BPS &&
        mom !== null &&
        mom > MOM_MIN_BPS
      ) {
        const slice = (state.equity * BigInt(SLICE_BPS)) / 10_000n;
        const room = state.weightRoom(symbol);
        const spend = slice < room ? slice : room;
        const affordable = spend < cashLeft ? spend : cashLeft;
        if (affordable >= 1_000_000n) {
          orders.push({
            side: "buy",
            symbol,
            notional_quote_units: affordable,
            max_slippage_bps: SLIPPAGE_BPS,
          });
          cashLeft -= affordable;
          book.entryRef = close;
          book.peak = close;
          book.slices = 1;
          book.pendingBuySeq = state.seq;
        }
      }
    }

    return orders;
  },
});
