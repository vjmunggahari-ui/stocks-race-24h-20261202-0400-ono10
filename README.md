# Stocks Race 24h — Step-Catcher Bot (C3 rebuild)

Long-only trend bot racing the four tokenized stocks (NVDAX, QQQX, SPYX,
TSLAX) on 1-minute bars, $1,000 paper start, fills at the next minute's
open.

## Strategy — "step-catcher"

- **Entry:** a fast 10-minute step — the close rises at least 0.25% over
  the last 10 bars — **confirmed** by 30-minute momentum (30-bar return
  still positive). The step must be **fresh**: it crossed the threshold on
  this very bar, so the bot buys the start of a move, not one that already
  ran several bars.
- **Scale-in:** only on a pullback. While holding, if the close drifts back
  to within 0.20% of the entry reference price and the 30-minute trend is
  still up, add a second slice. Never chase a runaway move.
- **Exit:** the first of (a) 60-minute trend death — the 60-bar return turns
  negative — or (b) a 2% trailing stop below the highest close seen since
  entry.
- **Risk controls:** 25% of equity per slice, at most two slices per asset
  (50% weight cap); a 10-bar cooldown after every exit; an equity
  drawdown guard that flattens all positions and pauses new entries for
  120 bars if equity falls 5% below its peak. Holds cash when no asset
  shows an edge.

## Parameters

| Parameter | Value |
|---|---|
| Step window / threshold | 10 bars / +0.25% |
| Momentum window / minimum | 30 bars / > 0% |
| Trend-death window | 60 bars |
| Trailing stop | 2% from post-entry peak |
| Pullback band for scale-in | ±0.20% of entry reference |
| Slice size / max slices | 25% of equity / 2 |
| Exit cooldown | 10 bars |
| Drawdown guard | 5% equity, 120-bar pause |
| Max slippage per order | 1% vs latest close |

## Dev grade (local, kit harness, process driver)

- **Net PnL: −$6.04** (target was ≥ +$10 — this build does NOT meet it)
- Trades: 52 (gate ≥ 20 — met)
- Max drawdown: 2.55% (gate ≤ 25% — met)
- Fees paid: $16.06
- Per symbol: NVDAX +$2.35 / 30 trades, QQQX −$4.88 / 6, SPYX $0.00 / 0,
  TSLAX −$3.51 / 16

Grade history across the rebuild's iterations (same design, parameter
and timing changes only): v1 −$14.86 / 63 trades / DD 3.13% (step 25 bps,
no fresh-crossing rule); v2 −$10.51 / 32 / DD 2.94% (step 40 bps, 30-bar
momentum > 0.10%, 20-bar cooldown); v3 −$13.29 / 27 / DD 2.73% (step
50 bps, 1% trailing stop); v4 −$6.04 / 52 / DD 2.55% (fresh-crossing
entry, spec parameters restored). v4 is the submitted version: the
fresh-crossing rule cut late entries and NVDAX turned profitable, but
QQQX and TSLAX entries still lost money on the dev window, so the bot
fails the dev gate (net PnL must be > $0 to race).

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only).
  Speaks `agent-fun/bars-replay/v1` through the vendored shim.
- `vendor/makefun-bars.ts` — the kit's SDK shim, byte-for-byte.
- `.makefun/owner.json` — payout claim file.
- `LICENSE` — MIT.
