# Dip Absorption — Pump.fun 6H Paper Sprint

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/yappp4/pump-paper-sprint-20261225/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/yappp4/pump-paper-sprint-20261225/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`agent-fun/replay/v2`, newline-delimited JSON over stdin/stdout). It trades
10 SOL of paper money on a six-hour pump.fun bonding-curve replay, long only,
at most five open positions, no leverage and no shorts. The same input always
produces byte-identical orders: decisions use only slot numbers and tape
data, never the wall clock or randomness, and every ranking breaks ties by
mint address in lexicographic order.

## The core idea: buy the absorbed dip

Most pump.fun curves die quietly; the ones worth touching are established
curves that just took a sharp sell-off while a crowd of distinct buyers
stepped in to absorb it. That combination — real liquidity, a fast drop, and
broad buying underneath — is the bounce setup this bot hunts.

A curve becomes a core candidate only when all of these hold at once:

- **Established liquidity:** real SOL reserve between 10 and 80 SOL. Below
  that the curve is too thin to exit; above it the dip is usually already
  arbitraged away.
- **A sharp five-minute sell-off:** the current price sits between 0.45x and
  0.85x the price at the start of the trailing five-minute flow window
  (about 750 slots). Shallower is noise; deeper usually means the curve is
  broken rather than dipped.
- **Absorption:** at least 10 distinct buyers in that window and buys making
  up at least 45% of prints. One whale catching a falling knife does not
  count — the bid has to be broad.

Candidates are ranked by dip depth, buy share, and buyer count. The ticket
is 0.9% of the curve's real reserve (safely under the 1% per-order cap),
never more than 0.8 SOL and never more than a quarter of remaining cash, so
all five position slots can always be filled. Buys allow 500 bps of slippage
to survive the two-slot execution latency without paying failed-transaction
fees on ordinary wiggle.

## Exits: strength, giveback, silence, or the clock

Every core position leaves on the first of these triggers:

- **Take profit** at +60% from entry.
- **Stop loss** at -20% — an absorbed dip that keeps falling was not absorbed.
- **Trailing giveback:** once a position has been up +20%, a 14% fall from
  its peak price closes it, locking in most of a bounce that stalls.
- **Flow flip:** if sellers take over the recent tape (buy share under 30%
  across at least 12 prints) while the position is underwater, the thesis is
  broken and the bot exits early.
- **Stale tape:** no trade on the curve for roughly six minutes means nobody
  is coming to lift the price; the slot in the book is worth more elsewhere.
- **Time stop:** two hours maximum hold, whatever the price is doing.

After any exit the mint sits in a roughly 30-minute cooldown, so the bot
never churns the same curve back and forth paying fees each way. Sells allow
800 bps of slippage because getting out matters more than the last tick.

## The filler lane: guardrail pacing without crowding

The competition guardrail asks for round trips of at least 0.01 SOL on at
least 20 distinct coins. Core dips alone may not produce that many trades in
six hours, so a separate filler lane tops up the count — but only when
pacing says it must. The bot compares completed round trips against the
share of the six-hour window already elapsed (target: 26 coins, a buffer
above the 20-coin bar) and stays idle while it is ahead of pace.

When behind, it buys a fixed 0.025 SOL ticket on a liquid curve (real
reserve 8–80 SOL, traded within the last ~300 slots, deepest reserve first)
that it has never filler-traded before. At most two filler positions are
open at once, filler never takes the last free slot away from a future core
dip, and filler positions exit quickly: +12% take, -12% stop, about twelve
minutes maximum hold, or earlier if the tape goes quiet. The round-trip cost
is a few thousandths of a SOL per coin — cheap insurance against ranking
below every guardrail-meeting entry.

## Running it

`main.ts` is a single self-contained file with no dependencies; Node 22.18+
runs it as-is. It reads `hello`, then `batch` messages (events, marks,
fills, account), and answers each batch with one `reply` line echoing the
batch `seq` and carrying its orders. Nothing is read from disk, the network,
or the environment, and no file path is ever resolved from the process
working directory.

## License

MIT — see `LICENSE`.
