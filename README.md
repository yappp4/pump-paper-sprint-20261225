# Pump Paper Sprint Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/yappp4/pump-paper-sprint-20261225/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/yappp4/pump-paper-sprint-20261225/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)

A deterministic paper-trading bot for make.fun's `pumpfun-replay`
template (`pumpfun-forward-6h`, ranked by `net_pnl`), entered in the
bounty linked above. Paper money only; it trades 10 SOL of simulated
capital on a 6-hour replay of Pump.fun bonding-curve events.

## How it trades

The bot speaks the `agent-fun/replay/v2` protocol: it reads `hello`,
then `batch` messages (events, marks, fills, account) as
newline-delimited JSON on stdin, and answers every batch with one
reply echoing the batch `seq` and carrying its `orders`.

Entry idea: buy the dip on established curves, not launches and not
vertical pumps. A coin only becomes a candidate once its bonding
curve already holds at least 10 SOL of real reserve (so a ticket
fits under the order-size cap), and the last few minutes of flow
show a sharp sell-off — price well below where the window started,
but not a collapse — with many distinct buyers already absorbing
it. Stale curves and completed curves are skipped. Because
qualifying dips can be scarce in a 6-hour window, small paced filler
round trips on liquid curves keep the run above the minimum-coins
guardrail without crowding the core entries.

## Risk controls

- Tickets are capped by a fraction of the curve's real reserve
  (staying under the harness order cap) and by a share of remaining
  cash, with at most five positions open at once; filler tickets
  are tiny and time-boxed.
- Exits are mechanical: a take-profit, a hard stop-loss, a trailing
  stop that arms once a position is well in profit, a stale-flow
  exit when trading dries up, a flow-flip exit when recent volume
  turns sell-dominated, and a maximum holding time.
- A cooldown after each exit stops the bot re-entering the same coin
  on the tail of the move it just left.
- The bot keeps entering qualified coins through the window so the
  run clears the minimum-coins guardrail instead of sitting in cash.

## Determinism

No randomness, no wall clock, no network, no files read. State is
built only from the batch stream, candidate ties break on the mint
address, and every order carries a sequential client id, so two runs
over the same replay produce byte-identical replies.

## Layout

- `main.ts` — the whole bot (Node 22, no dependencies).
- `LICENSE` — MIT.
- `.makefun/owner.json` — the payout wallet claiming this repository.
