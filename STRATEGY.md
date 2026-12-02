# Strategy

## What the bot does

Four tokenized US stocks and ETFs on Solana (NVDAx, QQQx, SPYx, TSLAx),
1-minute on-chain bars, $1,000 of paper money, long only, one symbol at a
time, one kind of move:

- **Entry:** the symbol whose trailing 60-bar return is highest, once it is
  at least 1.00% and its close is above its 60-bar SMA, on the SECOND
  consecutive bar the signal holds (one-bar confirmation). It buys one
  $500 clip: the most one position may take (50% weight cap).
- **Exit, the whole position:** the close falls back below the 60-bar SMA
  (the trend broke), or 1.50% below the highest close since entry
  (trailing stop), or 0.50% below the close the buy was decided on
  (stop-loss).

A buy and a sell are never sent in the same reply, since a sell's proceeds
never fund a buy of the same reply. Warm-up batches build history and never
trade. The bot reads only the bars the harness sends: no clock, no
environment, no randomness, so two runs on the same bars send the same
orders.

## Why this shape

On the official dev window (1 Dec 04:00 UTC – 2 Dec 04:00 UTC, 1,440 bars)
the four pools barely move minute to minute (NVDAX 1-minute return sd
9.4 bps, the others 1.4–5.0 bps) while a round trip costs ~33–42 bps, so
harvesting 1-minute noise loses money: every dip-buy variant graded
locally loses (-$1.88 to -$7.76 across 12 TP×SL variants, and -$1.27 to
-$19.27 for exit-at-SMA and no-pyramid variants), and every house baseline
except buy-and-hold loses $30–65. The window's money is in its few
multi-hour moves (NVDAX +380 bps over hours 5–7, TSLAX +1.33% on the day).
A selective momentum entry rides those moves and sits out the chop: the
60-bar return must clear 1.00% (a real move, not noise) and confirm for a
second bar, which keeps it to 6 trades a day.

## Official grade-local (the only validation that counts)

`grade-local --kit <official kit> --bot <repo> --commit <sha> --driver process`:

- Dip-buy bot (commit 188b91f): **-$7.21**, 20 trades, NVDAX only — FAILS the
  dev gate (net PnL must be > $0 to race).
- Momentum rider (commit 2017d66, no stop-loss): **+$7.48**, 6 trades,
  DD 1.48%, win 67% (NVDAX +$11.88, TSLAX -$4.40).
- Momentum + 50 bps stop measured from the AVERAGE COST (commit 17c5c10):
  **-$6.84**, 12 trades — the cost basis sits ~10–15 bps above the fill
  (fees), so the stop was effectively 35–40 bps and stopped the real ride
  out (same failure mode as the sim's 40 bps stop: -$7.60, 12 trades).
- Momentum + 50 bps stop measured from the DECISION CLOSE (commit b98add9):
  **+$8.23**, 6 trades, DD 1.40%, win 67% (NVDAX +$11.88, TSLAX -$3.65).
  PASSES the dev gate with a large margin.

The +$8.23 sits on a flat plateau, not a knife-edge: stop 50–60 bps,
momentum threshold 90–100 bps, trailing stop 100–200 bps all grade +$8.23;
confirmation 1 bar gives +$6.52, 3 bars gives -$4.92, a 40 bps stop gives
-$7.60, and time-stops give -$5.43 to -$10.20. The remaining gap to +$10
would need overfitting to this window's single NVDAX jump and was not
chased: the race window is unseen, and a plateau beats a peak.

## What NOT to trust

Proxy candles from public aggregators do NOT match the kit's bars (the
kit's bars are medians of 2-second pool-state samples; many bars are flat)
and gave a false +$24.54 for a dip bot that grades -$7.21 officially.
Validate only with the official kit's grade-local. A local exploratory
simulator that replays the kit's own bars with the competition's fill model
(next open, 10 bps fee + 5 bps slippage + impact vs open depth) reproduces
grade-local exactly (+$7.48 / +$8.23 to the cent) and is safe for sweeping;
anything built on other data is not.
