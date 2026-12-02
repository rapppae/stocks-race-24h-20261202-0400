// Momentum-rider bot for the make.fun tokenized-stocks 24h race
// (agent-fun/bars-replay/v1).
//
// Four assets, NVDAX / QQQX / SPYX / TSLAX (xStocks on Solana), long only,
// $1,000 of paper money. One position at a time, one kind of move:
//
//   - Entry: the symbol whose trailing 60-bar return is highest, once it is
//     at least 1.00% and its close is above its 60-bar SMA, on the SECOND
//     consecutive bar the signal holds (one-bar confirmation). It buys one
//     $500 clip: the most one position may take (50% weight cap).
//   - Exit, the whole position: the close falls back below the 60-bar SMA
//     (the trend broke), or 1.50% below the highest close since entry
//     (trailing stop).
//
// Why this shape: on the official dev window (1 Dec 04:00 UTC - 2 Dec
// 04:00 UTC, 1,440 bars) the four pools barely move minute to minute
// (NVDAX 1-minute return sd 9.4 bps, the others 1.4-5.0 bps) while a round
// trip costs ~33-42 bps, so harvesting 1-minute noise loses money: every
// dip-buy variant graded locally loses, and every house baseline except
// buy-and-hold loses $30-65. The window's money is in its few multi-hour
// moves (NVDAX +380 bps over hours 5-7, TSLAX +1.33% on the day). A
// selective momentum entry rides those moves and sits out the chop: the
// 60-bar return must clear 1.00% (a real move, not noise) and confirm for
// a second bar, which keeps it to a handful of trades a day. Grade-local
// on the official kit (see STRATEGY.md) is the only validation that counts:
// proxy candles from public aggregators do NOT match the kit's bars and
// gave a false +$24.54 for a dip bot that grades -$7.21 officially.
//
// Determinism: the bot reads only the bars the harness sends (hello, batch,
// orders, bar) and keeps its own close history; no clock, no environment, no
// Math.random, so two runs on the same bars send the same orders. Warm-up
// batches build history and never trade. A buy is counted only once its
// fill confirms: a rejected buy is retried on the next bar while its signal
// still holds, and a fill that never arrives is dropped after two batches
// so a lost buy cannot wedge the bot flat for the rest of the race. A buy
// and a sell are never sent in the same reply: a sell's proceeds never fund
// a buy of the same reply.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
/** Bars in the moving average and in the momentum lookback: 60 one-minute bars. */
const SMA_BARS = 60;
/** Momentum lookback, in bars: the trailing 60-bar return. */
const MOM_BARS = 60;
/** Entry: the trailing 60-bar return must be at least 100 bps = 1.00%. */
const MOM_MIN_BPS = 100;
/** The signal must hold for this many consecutive bars before entry. */
const CONFIRM_BARS = 2;
/** Trailing stop below the highest close since entry, in basis points: 150 bps. */
const TRAIL_BPS = 150;
/** Stop-loss below the close the buy was decided on, in basis points: 50 bps.
    Cuts a false momentum spike fast; 40 bps is too tight (stops the real
    ride out and re-enters badly) and 75 bps never fires before the
    trend-break exit. Measured from the decision close, not the cost basis:
    the cost basis sits above the fill and makes the stop effectively
    35-40 bps (grade-local -$6.84), while the decision close gives the
    validated 50 bps (+$8.23). */
const STOP_BPS = 50;
/** One clip, in USDC: $500, the most one position may take (50% weight cap). */
const CLIP_USDC = 500;
/** 2% past the close the order was decided on, the protocol's usual cap. */
const MAX_SLIPPAGE_BPS = 200;

/** Every close seen so far per symbol, oldest first, in raw price units. */
const closes = new Map<string, number[]>();
/** Highest close since the current position was entered, 0 while flat. */
let peakClose = 0;
/** The close of the bar the current position's buy was decided on: the
    stop-loss is measured from it, not from the average cost, because the
    cost basis sits ~10-15 bps above the fill (fees) and makes the stop
    effectively 35-40 bps, which stops the real ride out (grade-local
    -$6.84, 12 trades) instead of the validated 50 bps (+$8.23). */
let entryClose = 0;
/** The one buy awaiting its fill, if any: a buy and a sell are never sent
    in the same reply, and at most one buy is sent per batch, so there is
    never more than one outstanding. */
let pendingBuy: { symbol: string; age: number } | null = null;
/** The momentum signal being confirmed: the symbol and how many consecutive
    bars it has been the strongest qualifying symbol. */
let sigSym: string | null = null;
let sigCount = 0;

/** The n-bar simple moving average of a symbol's closes, or null before enough history. */
function sma(symbol: string, n: number): number | null {
  const h = closes.get(symbol);
  if (h === undefined || h.length < n) return null;
  let sum = 0;
  for (let i = h.length - n; i < h.length; i++) sum += h[i]!;
  return sum / n;
}

/** The trailing n-bar return of a symbol's closes, in basis points, or null before enough history. */
function retBps(symbol: string, n: number): number | null {
  const h = closes.get(symbol);
  if (h === undefined || h.length <= n) return null;
  const now = h[h.length - 1]!;
  const then = h[h.length - 1 - n]!;
  return (now - then) / then * 10000;
}

await runBars({
  onBatch(state: BarsState, batch) {
    let fresh = false;
    for (const bar of batch.bars) {
      if (!SYMBOLS.includes(bar.symbol)) continue;
      let h = closes.get(bar.symbol);
      if (h === undefined) {
        h = [];
        closes.set(bar.symbol, h);
      }
      h.push(Number(bar.c));
      fresh = true;
    }
    // No fresh bar for our symbols: nothing to decide on this batch.
    if (!fresh) return [];
    // Warm-up batches build history only; any order decided on one is rejected.
    if (state.warmingUp) return [];
    // Settle the one outstanding buy from the fills this batch carries: a
    // fill confirms the position, a rejection drops it so the next bar
    // retries while the signal still holds. A fill that never arrives (it
    // should come in the very next batch) is dropped after two batches so a
    // lost buy cannot wedge the bot flat for the rest of the race.
    if (pendingBuy !== null) {
      const fill = batch.fills.find((f) => f.side === 'buy' && f.symbol === pendingBuy!.symbol);
      if (fill !== undefined) {
        if (fill.status === 'filled') {
          peakClose = Number(state.close(pendingBuy.symbol)!);
        }
        pendingBuy = null;
      } else if (++pendingBuy.age > 2) {
        pendingBuy = null;
      }
    }
    const orders: (BuyInput | SellInput)[] = [];
    const heldSym = [...state.positions.keys()].find((s) => SYMBOLS.includes(s));

    if (heldSym !== undefined) {
      const held = state.positions.get(heldSym)!;
      const close = state.close(heldSym);
      if (close === null) return orders;
      const c = Number(close);
      if (c > peakClose) peakClose = c;
      const s60 = sma(heldSym, SMA_BARS);
      const brokeTrend = s60 !== null && c < s60;
      const trailing = peakClose > 0 && c * 10000 <= peakClose * (10000 - TRAIL_BPS);
      const stopLoss = entryClose > 0 && c * 10000 <= entryClose * (10000 - STOP_BPS);
      if (brokeTrend || trailing || stopLoss) {
        orders.push({ side: 'sell', symbol: heldSym, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        peakClose = 0;
        entryClose = 0;
        pendingBuy = null;
        sigSym = null;
        sigCount = 0;
        return orders;
      }
      return orders;
    }

    // Flat: the strongest qualifying momentum symbol, once its signal has
    // held for CONFIRM_BARS consecutive bars.
    let bestSym: string | null = null;
    let bestRet = 0;
    for (const sym of SYMBOLS) {
      const s60 = sma(sym, SMA_BARS);
      const close = state.close(sym);
      const r = retBps(sym, MOM_BARS);
      if (s60 === null || close === null || r === null) continue;
      if (r >= MOM_MIN_BPS && Number(close) > s60 && r > bestRet) {
        bestRet = r;
        bestSym = sym;
      }
    }
    if (bestSym === null) {
      sigSym = null;
      sigCount = 0;
      return orders;
    }
    if (sigSym === bestSym) {
      sigCount += 1;
    } else {
      sigSym = bestSym;
      sigCount = 1;
    }
    if (sigCount >= CONFIRM_BARS && pendingBuy === null) {
      const room = state.weightRoom(bestSym);
      let spend = BigInt(Math.round(CLIP_USDC * 10 ** state.hello.capital.quote_scale));
      if (spend > state.cash) spend = state.cash;
      if (spend > room) spend = room;
      if (spend >= BigInt(state.hello.fees.min_notional_quote_units)) {
        entryClose = Number(state.close(bestSym)!);
        orders.push({ side: 'buy', symbol: bestSym, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
        pendingBuy = { symbol: bestSym, age: 0 };
        sigSym = null;
        sigCount = 0;
      }
    }
    return orders;
  },
});
