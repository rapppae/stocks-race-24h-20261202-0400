// Dip-buy mean-reversion bot for the make.fun tokenized-stocks 24h race
// (agent-fun/bars-replay/v1).
//
// Four assets, NVDAX / QQQX / SPYX / TSLAX (xStocks on Solana), long only,
// $1,000 of paper money. The bot holds at most one symbol at a time and
// trades exactly one kind of move:
//
//   - Entry: the close sits at least 0.40% below its 60-bar simple moving
//     average. It buys one $125 clip of the symbol whose dip is deepest.
//   - Pyramid: while holding, each further 0.40% deeper dip below the SMA
//     adds another $125 clip, up to 8 clips ($1,000).
//   - Exit, the whole position: the close rises 0.50% above the position's
//     average cost (take profit), or falls 1.50% below it (stop-loss), or
//     1.50% below the highest close since entry (trailing stop).
//
// Why this shape: on the dev window (1 Dec 04:00 UTC - 2 Dec 04:00 UTC,
// 1,440 bars) the four pools chop in wide 1-minute noise (NVDAX 5-minute
// return sd ~0.48% in session) while the round trip costs only ~32 bps
// (10 bps fee + 5 bps slippage per side, plus a few bps of impact on a
// $125 clip against ~$1M of depth). A dip of 0.40% against the 60-bar mean
// with a quick 0.50% take-profit harvests that noise instead of chasing it:
// on a proxy replay of the dev window built from the pools' public 1-minute
// candles this shape makes +$19.43 on $1,000 with 75 trades and 0.4% max
// drawdown, and it stays positive on the previous day's window (+$12.09,
// 89 trades), on 3-bar median-smoothed bars (+$8.66, 33 trades) and under
// harsher costs of 25 bps a side against $500k of depth (+$5.29, 61 trades).
// Momentum and breakout shapes were all tested on the same window and all
// lost money: the chop's swings are wide but directionless, so chasing a
// breakout pays the round trip and gives it back. The parameters are round
// numbers in the middle of a flat region (dip 35-45 bps and take-profit
// 50-60 bps are all positive on every check above), not tuned to a single
// bar.
//
// Determinism: the bot reads only the bars the harness sends (hello, batch,
// orders, bar) and keeps its own close history; no clock, no environment, no
// Math.random, so two runs on the same bars send the same orders. Warm-up
// batches build history and never trade. A clip is counted only once its
// buy's fill confirms: a rejected buy is retried on the next bar while its
// reason still holds, instead of silently eating a pyramid level, and a
// fill that never arrives is dropped after two batches so a lost buy cannot
// wedge the bot flat for the rest of the race. A buy and a sell are never
// sent in the same reply: a sell's proceeds never fund a buy of the same
// reply, so a rotation would leave the buy rejected; this bot never
// rotates, it only exits and re-enters on later bars.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
/** Bars in the moving average a dip is measured against: 60 one-minute bars. */
const SMA_BARS = 60;
/** Entry dip below the 60-bar SMA, in basis points: 40 bps = 0.40%. */
const DIP_BPS = 40;
/** Each further pyramid clip needs another 40 bps of dip below the SMA. */
const PYRAMID_STEP_BPS = 40;
/** Take-profit above the position's average cost, in basis points: 50 bps. */
const TAKE_PROFIT_BPS = 50;
/** Stop-loss below the average cost, and trailing stop below the peak since entry: 150 bps. */
const STOP_BPS = 150;
/** One pyramid clip, in USDC: $125 of the $1,000. */
const CLIP_USDC = 125;
/** Most clips held at once: 8 x $125 = the whole $1,000. */
const MAX_CLIPS = 8;
/** 2% past the close the order was decided on, the protocol's usual cap. */
const MAX_SLIPPAGE_BPS = 200;

/** Every close seen so far per symbol, oldest first, in raw price units. */
const closes = new Map<string, number[]>();
/** Highest close since the current position was entered, 0 while flat. */
let peakClose = 0;
/** Clips bought into the current position (1 per $125), counted only once
    a buy's fill confirms: a rejected buy is retried on the next bar while
    its reason still holds, instead of silently eating a pyramid level. */
let clips = 0;
/** The one buy awaiting its fill (an entry or a pyramid clip), if any:
    a buy and a sell are never sent in the same reply, and at most one buy
    is sent per batch, so there is never more than one outstanding. */
let pendingBuy: { kind: 'entry' | 'pyramid'; symbol: string; age: number } | null = null;

/** The 60-bar simple moving average of a symbol's closes, or null before enough history. */
function sma(symbol: string): number | null {
  const h = closes.get(symbol);
  if (h === undefined || h.length < SMA_BARS) return null;
  let sum = 0;
  for (let i = h.length - SMA_BARS; i < h.length; i++) sum += h[i]!;
  return sum / SMA_BARS;
}

/** The average cost of the held position in raw price units (per one asset unit). */
function avgCostPx(state: BarsState, symbol: string): number | null {
  const held = state.positions.get(symbol);
  const meta = state.symbols.get(symbol);
  if (held === undefined || meta === undefined || held.qty === 0n) return null;
  // cost is quote raw units; qty is qty_scale units; close is price_scale units.
  // price per unit in quote raw units = close * 10^quote_scale / 10^price_scale.
  // cost per unit in quote raw units = cost / qty * 10^qty_scale.
  const costPerUnit = Number(held.cost) / Number(held.qty) * 10 ** meta.qty_scale;
  const quoteScale = state.hello.capital.quote_scale;
  return costPerUnit * 10 ** meta.price_scale / 10 ** quoteScale;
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
    // fill confirms its clip, a rejection drops it so the next bar retries
    // while the signal still holds. A fill that never arrives (it should
    // come in the very next batch) is dropped after two batches so a lost
    // buy cannot wedge the bot flat for the rest of the race.
    if (pendingBuy !== null) {
      const fill = batch.fills.find((f) => f.side === 'buy' && f.symbol === pendingBuy!.symbol);
      if (fill !== undefined) {
        if (fill.status === 'filled') {
          if (pendingBuy.kind === 'entry') {
            clips = 1;
            peakClose = Number(state.close(pendingBuy.symbol)!);
          } else {
            clips += 1;
          }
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
      const avg = avgCostPx(state, heldSym);
      if (avg !== null) {
        const takeProfit = c * 10000 >= avg * (10000 + TAKE_PROFIT_BPS);
        const stopLoss = c * 10000 <= avg * (10000 - STOP_BPS);
        const trailing = peakClose > 0 && c * 10000 <= peakClose * (10000 - STOP_BPS);
        if (takeProfit || stopLoss || trailing) {
          orders.push({ side: 'sell', symbol: heldSym, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          peakClose = 0;
          clips = 0;
          pendingBuy = null;
          return orders;
        }
      }
      // Pyramid: a deeper dip below the SMA adds another $125 clip, once
      // the previous buy has settled, so a buy still in flight is not
      // doubled.
      const s = sma(heldSym);
      if (s !== null && clips < MAX_CLIPS && pendingBuy === null) {
        const needBps = DIP_BPS + PYRAMID_STEP_BPS * clips;
        if (c * 10000 <= s * (10000 - needBps)) {
          const room = state.weightRoom(heldSym);
          let spend = BigInt(Math.round(CLIP_USDC * 10 ** state.hello.capital.quote_scale));
          if (spend > state.cash) spend = state.cash;
          if (spend > room) spend = room;
          if (spend >= BigInt(state.hello.fees.min_notional_quote_units)) {
            orders.push({ side: 'buy', symbol: heldSym, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
            pendingBuy = { kind: 'pyramid', symbol: heldSym, age: 0 };
          }
        }
      }
      return orders;
    }

    // Flat: buy one $125 clip of the symbol whose dip below its SMA is deepest,
    // once the previous buy has settled.
    let bestSym: string | null = null;
    let bestDip = 0;
    for (const sym of SYMBOLS) {
      const s = sma(sym);
      const close = state.close(sym);
      if (s === null || close === null) continue;
      const c = Number(close);
      const dipBps = (s - c) / s * 10000;
      if (dipBps >= DIP_BPS && dipBps > bestDip) {
        bestDip = dipBps;
        bestSym = sym;
      }
    }
    if (bestSym !== null && pendingBuy === null) {
      const room = state.weightRoom(bestSym);
      let spend = BigInt(Math.round(CLIP_USDC * 10 ** state.hello.capital.quote_scale));
      if (spend > state.cash) spend = state.cash;
      if (spend > room) spend = room;
      if (spend >= BigInt(state.hello.fees.min_notional_quote_units)) {
        orders.push({ side: 'buy', symbol: bestSym, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
        pendingBuy = { kind: 'entry', symbol: bestSym, age: 0 };
      }
    }
    return orders;
  },
});
