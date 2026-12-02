# Stocks race 24h bot

A long-only trend bot for the make.fun stocks race: it trades NVDAX, QQQX,
SPYX and TSLAX on 1-minute on-chain bars with $1,000 of paper money.

## Strategy: step-catcher

These pools mostly chop sideways, then step to a new level in a few minutes
and hold it for hours. The bot waits for a genuine step — a 10-minute jump
over 50 bps (or a 30-minute rise over 100 bps) confirmed by a positive
30-minute return — and refuses entries into a 2-hour move already past
200 bps. It buys up to two assets at 40% of equity each, scales in with
small $25 buys only on pullbacks toward its own entry price, and exits when
the 60-minute trend turns (below −30 bps) or a wide 2% trailing stop is hit.
A 5% equity drawdown flattens everything and pauses entries for two hours;
no new entries in the last hour of the window.

Entries and exits are split into three equal orders each (cost-neutral:
fees are proportional and one reply's fills share one pool move), so one
round trip is six filled orders.

## Dev-window grade (local, kit harness)

`grade-local --driver process --worktree`, two executions, action log
reproduced byte for byte:

- Net PnL: **+$13.01** on the $1,000 start (90% interval +$0.52 .. +$25.67;
  +$10.17 even at 2x fees)
- Trades: **32** (guardrail: ≥ 20), 0 rejected, win rate 1.0
- Max drawdown: **1.08%** (guardrail: ≤ 25%)
- Fees: $2.83
- result_sha256:
  `440226717125c82674a80af46ef6a4cb5b278f1839219c8ef07318e01c5dd61f`

## Run

The entrypoint is `main.ts` (Node 22, standard library only; the
`vendor/makefun-bars.ts` shim is the kit SDK copied byte-for-byte). It speaks
`agent-fun/bars-replay/v1` on stdin/stdout and is fully deterministic: no
clock, no environment, no randomness.

Grade locally with the kit:

```
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```
