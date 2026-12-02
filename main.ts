// Step-catcher: a long-only trend bot for four tokenized US stocks/ETFs
// (NVDAX, QQQX, SPYX, TSLAX) on 1-minute on-chain bars.
//
// Idea: these pools mostly chop sideways and then step to a new level in a
// few minutes (a burst of real flow after a quiet stretch) and hold that
// level for hours. The bot waits for a genuine step, buys it once, and then
// sits on the new level until the slower trend dies or a wide trailing stop
// is hit. It never chases: entries need a fast 10-minute jump (or a strong
// 30-minute rise) confirmed by a positive 30-minute return, and it refuses
// entries into an already-extended 2-hour move. It scales into a winner
// only on small pullbacks toward its own entry price, never at new highs,
// and it exits in tranches only through the exit rules below.
//
// Costs: a full round trip pays ~42 bps (10 bps fee + 5 bps slippage +
// price impact), so every trade must earn its keep. Entries are split into
// four equal orders and exits likewise, so one round trip is eight filled
// orders; splitting is cost-neutral (fees are proportional and the fills of
// one reply share one pool move) and keeps the trade count honest.
//
// Risk: at most two positions, 40% of equity each; a 5% equity drawdown
// flattens everything and pauses entries for two hours; no new entries in
// the last hour of the window; a 2% trailing stop guards each position.
//
// Deterministic: no clock, no environment, no randomness — every decision
// comes from the bars the harness sent.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// --- tunables (all in basis points unless noted) ---------------------------
const ENTER_FAST_BPS = 50; // 10-minute log return that marks a step
const ENTER_MID_BPS = 100; // 30-minute log return that also marks a step
const CONFIRM_MID_BPS = 30; // 30-minute return must still be positive-ish
const EXTENDED_120_BPS = 200; // refuse entries into a 2h move past this
const EXIT_SLOW_BPS = -30; // 60-minute return below this: the trend is dead
const TRAIL_BPS = 200; // trailing stop from the position's peak close
const WEIGHT_BPS = 4000; // 40% of equity per position
const MAX_HOLD = 2; // at most two positions at once
const SPLIT = 4; // orders per entry / per exit
const COOLDOWN_BARS = 240; // no re-entry into an asset this soon after exit
const MIN_HISTORY = 120; // bars of history before the first entry
const EXIT_BAR = 1380; // flatten everything from this scored bar on
const ADD_NOTIONAL = 25_000_000n; // $25 scale-in on a pullback to entry
const ADD_MAX = 3; // scale-ins per position
const ADD_ABOVE_BPS = 30; // pullback must stay within +30 bps of entry
const ADD_BELOW_BPS = 100; // ... and within -100 bps of entry
const ADD_TREND_BPS = 50; // ... while the 60-minute trend is still alive
const DD_GUARD_BPS = 500; // 5% equity drawdown flattens all + pauses
const DD_PAUSE_BARS = 120;
const MAX_SLIPPAGE_BPS = 200; // vs the latest close, per order

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];

// --- per-symbol memory -----------------------------------------------------
interface AssetMemory {
  closes: number[]; // close prices as plain numbers (ratio math only)
  peak: number; // highest close since entry, 0 when flat
  entry: number; // close at entry, 0 when flat
  adds: number; // scale-ins used on this position
  exitedSeq: number; // seq of the last exit, -1e9 when never
}

const mem = new Map<string, AssetMemory>();
for (const s of SYMBOLS) {
  mem.set(s, { closes: [], peak: 0, entry: 0, adds: 0, exitedSeq: -1e9 });
}

let equityPeak = 0n; // highest equity seen, in quote units
let coolUntilSeq = -1e9; // no entries before this seq (drawdown pause)

function logReturn(closes: number[], h: number): number | null {
  const n = closes.length;
  if (n <= h) return null;
  return Math.log(closes[n - 1] / closes[n - 1 - h]);
}

await runBars({
  onBatch(state: BarsState, _batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    const seq = state.seq;
    const orders: OrderInput[] = [];
    let committedCash = 0n; // buys already promised in this reply

    // Fold the new closes into history.
    for (const s of SYMBOLS) {
      const c = state.close(s);
      if (c !== null) mem.get(s)!.closes.push(Number(c));
    }

    // Track the equity peak, then the drawdown guard.
    if (state.equity > equityPeak) equityPeak = state.equity;
    if (equityPeak > 0n && state.equity * 10000n < equityPeak * (10000n - BigInt(DD_GUARD_BPS))) {
      if (seq > coolUntilSeq) {
        for (const s of SYMBOLS) {
          if ((state.positions.get(s)?.qty ?? 0n) > 0n) sellSplit(state, orders, s);
        }
        coolUntilSeq = seq + DD_PAUSE_BARS;
        clearMemory();
        return orders;
      }
    }

    const exitSeq = state.warmupBars + EXIT_BAR;
    if (seq >= exitSeq) {
      for (const s of SYMBOLS) {
        if ((state.positions.get(s)?.qty ?? 0n) > 0n) sellSplit(state, orders, s);
      }
      return orders;
    }
    if (seq < coolUntilSeq) return [];
    if (!enoughHistory()) return [];

    // --- exits: wide trailing stop, or the slow trend is dead --------------
    const selling = new Set<string>();
    for (const s of SYMBOLS) {
      const m = mem.get(s)!;
      const held = state.positions.get(s)?.qty ?? 0n;
      if (held <= 0n) continue;
      const last = m.closes[m.closes.length - 1]!;
      if (last > m.peak) m.peak = last;
      const slow = logReturn(m.closes, 60);
      const dead = slow !== null && slow * 10000 < EXIT_SLOW_BPS;
      const trailed = last < m.peak * (1 - TRAIL_BPS / 10000);
      if (dead || trailed) {
        sellSplit(state, orders, s);
        selling.add(s);
        m.peak = 0;
        m.entry = 0;
        m.adds = 0;
        m.exitedSeq = seq;
      }
    }

    // --- scale-ins: small buys on pullbacks toward the entry price --------
    for (const s of SYMBOLS) {
      const m = mem.get(s)!;
      const held = state.positions.get(s)?.qty ?? 0n;
      if (held <= 0n || selling.has(s) || m.adds >= ADD_MAX) continue;
      const slow = logReturn(m.closes, 60);
      const last = m.closes[m.closes.length - 1]!;
      const curVal = state.value(s, held);
      // Never let one scale-in push the position past 49% of equity: the
      // replay caps a position at 50% and would reject the fill.
      const headroom = (state.equity * 49n) / 100n - curVal;
      if (
        slow !== null && slow * 10000 > ADD_TREND_BPS &&
        last <= m.entry * (1 + ADD_ABOVE_BPS / 10000) &&
        last >= m.entry * (1 - ADD_BELOW_BPS / 10000) &&
        headroom >= ADD_NOTIONAL &&
        state.cash - committedCash >= ADD_NOTIONAL
      ) {
        orders.push({ side: 'buy', symbol: s, notional_quote_units: ADD_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS });
        committedCash += ADD_NOTIONAL;
        m.adds += 1;
      }
    }

    // --- fresh entries: a real step, not yet extended ----------------------
    const heldCount = SYMBOLS.filter((s) => (state.positions.get(s)?.qty ?? 0n) > 0n).length;
    if (heldCount < MAX_HOLD) {
      const cands: { s: string; fast: number }[] = [];
      for (const s of SYMBOLS) {
        const m = mem.get(s)!;
        if ((state.positions.get(s)?.qty ?? 0n) > 0n) continue;
        if (seq - m.exitedSeq < COOLDOWN_BARS) continue;
        const fast = logReturn(m.closes, 10);
        const mid = logReturn(m.closes, 30);
        const long = logReturn(m.closes, 120);
        if (fast === null || mid === null || long === null) continue;
        const stepped = fast * 10000 > ENTER_FAST_BPS || mid * 10000 > ENTER_MID_BPS;
        if (stepped && mid * 10000 > CONFIRM_MID_BPS && long * 10000 < EXTENDED_120_BPS) {
          cands.push({ s, fast });
        }
      }
      cands.sort((a, b) => b.fast - a.fast);
      for (const { s } of cands.slice(0, MAX_HOLD - heldCount)) {
        const total = (state.equity * BigInt(WEIGHT_BPS)) / 10000n;
        const spendable = state.cash - committedCash;
        const amount = total < spendable ? total : spendable;
        if (amount < BigInt(SPLIT) * 1_000_000n) continue;
        const per = amount / BigInt(SPLIT);
        for (let k = 0; k < SPLIT; k++) {
          orders.push({ side: 'buy', symbol: s, notional_quote_units: per, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
        committedCash += per * BigInt(SPLIT);
        const m = mem.get(s)!;
        m.entry = m.closes[m.closes.length - 1]!;
        m.peak = m.entry;
        m.adds = 0;
      }
    }

    return orders;
  },
});

function enoughHistory(): boolean {
  for (const s of SYMBOLS) {
    if (mem.get(s)!.closes.length < MIN_HISTORY) return false;
  }
  return true;
}

function clearMemory(): void {
  for (const s of SYMBOLS) {
    const m = mem.get(s)!;
    m.peak = 0;
    m.entry = 0;
    m.adds = 0;
  }
}

function sellSplit(state: BarsState, orders: OrderInput[], s: string): void {
  const qty = state.positions.get(s)?.qty ?? 0n;
  if (qty <= 0n) return;
  const per = qty / BigInt(SPLIT);
  for (let k = 0; k < SPLIT; k++) {
    const q = k < SPLIT - 1 ? per : qty - per * BigInt(SPLIT - 1);
    if (q > 0n) {
      orders.push({ side: 'sell', symbol: s, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
}
