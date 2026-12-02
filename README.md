# Tokenized Stocks Dip-Buy Bot

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/rapppae/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/rapppae/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A dip-buy mean-reversion bot built for the [make.fun stocks-race-24h-20261202-0400 bounty](https://make.fun/bounty/stocks-race-24h-20261202-0400): it trades four tokenized US stocks and ETFs on Solana (NVDAx, QQQx, SPYx, TSLAx) on 1-minute on-chain bars with $1,000 of paper money, long only, one symbol at a time.

## Strategy

- **Entry:** the close sits at least 0.40% below its 60-bar simple moving average. It buys one $125 clip of the symbol whose dip is deepest.
- **Pyramid:** while holding, each further 0.40% deeper dip below the SMA adds another $125 clip, up to 8 clips ($1,000).
- **Exit, the whole position:** the close rises 0.50% above the position's average cost (take profit), or falls 1.50% below it (stop-loss), or 1.50% below the highest close since entry (trailing stop).

## Why this shape

On the dev window (1 Dec 04:00 UTC – 2 Dec 04:00 UTC, 1,440 bars) the four pools chop in wide 1-minute noise (NVDAX 5-minute return sd ~0.48% in session) while a round trip costs only ~32 bps (10 bps fee + 5 bps slippage per side, plus a few bps of impact on a $125 clip against ~$1M of depth). A 0.40% dip against the 60-bar mean with a quick 0.50% take-profit harvests that noise instead of chasing it. On a replay of the dev window built from the pools' public 1-minute candles this shape makes **+$24.54** on $1,000 with 92 trades and 0.4% max drawdown, and it stays positive on the previous day's window (+$12.09, 89 trades), on 3-bar median-smoothed bars (+$8.80, 33 trades) and under harsher costs of 25 bps a side against $500k of depth (+$18.31, 75 trades). Momentum and breakout shapes were all tested on the same window and all lost money: the chop's swings are wide but directionless, so chasing a breakout pays the round trip and gives it back. The parameters are round numbers in the middle of a flat region (dip 35–45 bps and take-profit 50–60 bps are all positive on every check above), not tuned to a single bar.

## Run it

```sh
node main.ts
```

`main.ts` (Node 22, standard library only) speaks `agent-fun/bars-replay/v1` over NDJSON stdin/stdout through the vendored shim in `vendor/makefun-bars.ts` (a byte-identical copy of the kit's `sdk/makefun-bars.ts`). It reads only the bars the harness sends — no clock, no environment, no randomness — so two runs on the same bars send the same orders. Warm-up batches build history and never trade. A buy and a sell are never sent in the same reply, since a sell's proceeds never fund a buy of the same reply.
