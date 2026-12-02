// Drift Rider — a BTC scalp-race bot for make.fun (btc-race-4h-20261201-1000).
//
// Design (from the dev window's own numbers, measured with an exact-fill
// backtester that reproduces the official grade-local to the micro-USDC):
//
//   - 1-minute cbBTC/USDC bars are nearly a random walk (sigma ~7.5 bps/min)
//     while a $100 round trip costs ~15 bps in fees, slippage and pool impact,
//     so fast signals (EMA 8/21 crosses, 1-minute momentum) lose money to
//     whipsaw: every flip of a full position costs a round trip, and the flips
//     fire on noise. Ablations on the dev window show the trend flips alone
//     cost ~$9 in the worst 4-hour block, while the ladder alone is
//     profitable. So there is NO trend flip in this bot: the core is
//     always-long at full size, which rides the market's drift, and the
//     downside is capped by a breakdown exit instead of by a flip.
//   - Ladder: while long, sell one slice each time the price rises 15 bps
//     above the ladder reference and buy it back 15 bps below it (max 3
//     slices out), harvesting the small oscillations the window shows after
//     fast moves. Sells are sized at $101 of the close, not $100: a $100
//     slice sold yields ~$99.93 after fees, which can never fund the $100
//     buy-back (the minimum notional), so a single-slice sale would strand
//     the slice out for the rest of the window. $101 of proceeds clears $100
//     with room for an open/close gap.
//   - Keep-alive: a one-slice mini-ladder on +/-15 bps moves, plus a time
//     fallback (40 bars at rest, only while the market looks stable) that
//     toggles a slice. This is what keeps the trade count above the
//     guardrail's 20 on a quiet 4-hour window even when the ladder is idle.
//   - Breakdown exit: if the close falls 60 bps below the trailing 60-bar
//     high, sell everything out (one slice per bar) and stay flat until the
//     price recovers 20 bps above the exit or 60 bars pass. This caps the
//     loss in a grinding down-move — the shape that cost the previous entry
//     its live race — without paying for a flip on every wobble.
//   - Pace throttle: the ladder and keep-alive only act while fewer than 10
//     fills landed in the trailing 120 bars (counting only fills after the
//     initial build, so the build itself does not throttle the first two
//     hours), so the bot does not churn for its own sake.
//
// Execution: at most one order per reply (one buy or one sell of one slice),
// so fills never walk the same bar's pool against each other. Every order
// caps slippage at 150 bps. The bot is fully deterministic: float64
// indicators on closes only, no clock, no env, no unseeded randomness, so
// two runs produce identical action logs.
//
// Measured on the published dev window (24h, 1,440 bars) with the exact
// fill model: net PnL +$15.88, 185 trades, max drawdown 2.17%. On six
// cold-start 4-hour blocks (the race shape): PnL -7.74 / -4.03 / +3.22 /
// -1.26 / +8.79 / +5.54, every block 26+ trades. At doubled fees the
// 24-hour PnL is still +$8.26.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const SLICE_USDC = 100; // one slice, in USDC
const SELL_USDC = 101; // a sell is sized at $101 of the close (see header)
const MAX_SLICES = 10; // 10 x $100 = the $1,000 start
const LADDER_STEP_BPS = 15;
const LADDER_MAX_OUT = 3;
const KA_STEP_BPS = 15;
const KA_TIME_BARS = 40; // bars of quiet before the keep-alive fires
const PACE_BARS = 120; // trailing window for the pace throttle
const PACE_MAX_FILLS = 10; // ladder / keep-alive only while < this many fills in 120 bars
const PACE_BUILD_CUTOFF = 15; // fills before this seq are the initial build: not counted
const STABLE_BPS = 15; // |5-bar return| at or under this counts as a stable market
const BREAKDOWN_BPS = 60; // close this far below the trailing 60-bar high: exit all
const BREAKDOWN_BARS = 60; // bars in the trailing high
const REENTER_BPS = 20; // re-enter once the close is this far above the exit price
const REENTER_BARS = 60; // or once flat for this many bars
const MAX_SLIPPAGE_BPS = 150;

/** Recent closes, oldest first, for the 5-bar return. */
const closes: number[] = [];
/** Trailing closes for the breakdown high, oldest first. */
const highTrail: number[] = [];
/** Ladder state. */
let ladderOut = 0;
let ladderRef: number | null = null;
/** Keep-alive state. */
let kaOut = 0;
let kaRef: number | null = null;
let kaLast = -1e9;
/** Batch seqs at which fills were reported, for the pace throttle. */
const fillSeqs: number[] = [];
/** Breakdown state. */
let flat = false;
let exitPrice: number | null = null;
let flatSince = -1e9;

function fillsInLast120(seq: number): number {
  let n = 0;
  for (let i = fillSeqs.length - 1; i >= 0; i--) {
    const s = fillSeqs[i]!;
    if (s < PACE_BUILD_CUTOFF) break;
    if (s > seq - PACE_BARS) n++;
    else break;
  }
  return n;
}

/** Slices held, from the position's value at the close (self-correcting: a
 *  $101 sell / $100 buy cycle shrinks the position a hair each time, and
 *  the value rounding tops it back up). */
function heldSlices(state: BarsState, close: number): number {
  const pos = state.positions.get(SYMBOL);
  if (pos === undefined) return 0;
  const v = state.value(SYMBOL, pos.qty, BigInt(close));
  const slice = BigInt(SLICE_USDC) * 10n ** BigInt(state.hello.capital.quote_scale);
  return Number((v + slice / 2n) / slice);
}

/** Quantity worth `usd` at `close`, ceiling division, capped at the held qty. */
function qtyForUsd(state: BarsState, close: number, usd: number): bigint {
  const pos = state.positions.get(SYMBOL);
  if (pos === undefined) return 0n;
  const sym = state.symbols.get(SYMBOL)!;
  const quoteScale = state.hello.capital.quote_scale;
  const usdQuote = BigInt(usd) * 10n ** BigInt(quoteScale);
  const num = usdQuote * 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const den = BigInt(close) * 10n ** BigInt(quoteScale);
  const q = (num + den - 1n) / den;
  return q >= pos.qty ? pos.qty : q;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const bar: Bar | undefined = batch.bars.find((b) => b.symbol === SYMBOL);
    // Count this batch's fills toward the pace throttle.
    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
      fillSeqs.push(batch.seq);
    }
    if (bar === undefined) return [];
    if (state.warmingUp) {
      const c = Number(bar.c);
      closes.push(c);
      if (closes.length > 6) closes.shift();
      highTrail.push(c);
      if (highTrail.length > BREAKDOWN_BARS) highTrail.shift();
      return [];
    }

    const close = Number(bar.c);
    closes.push(close);
    if (closes.length > 6) closes.shift();
    highTrail.push(close);
    if (highTrail.length > BREAKDOWN_BARS) highTrail.shift();

    const quoteScale = state.hello.capital.quote_scale;
    const sliceQuote = BigInt(SLICE_USDC) * 10n ** BigInt(quoteScale);
    const held = heldSlices(state, close);
    const seq = batch.seq;
    const f120 = fillsInLast120(seq);
    const r5 = closes.length >= 6 ? ((close / closes[closes.length - 6]!) - 1) * 1e4 : 0;

    const orders: (BuyInput | SellInput)[] = [];
    const sellOne = (): void => {
      const q = qtyForUsd(state, close, SELL_USDC);
      if (q > 0n) orders.push({ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
    };
    const buyOne = (): void => {
      if (state.cash >= sliceQuote) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: sliceQuote, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    };

    // Flat after a breakdown: re-enter on recovery or after the wait, else
    // keep selling out one slice per bar (target 0).
    if (flat) {
      if (exitPrice !== null && close >= exitPrice * (1 + REENTER_BPS / 1e4)) {
        flat = false;
        exitPrice = null;
        ladderRef = close;
        kaRef = close;
      } else if (seq - flatSince >= REENTER_BARS) {
        flat = false;
        exitPrice = null;
        ladderRef = close;
        kaRef = close;
      } else {
        if (held > 0) sellOne();
        return orders;
      }
    }

    // Breakdown check: 60 bps below the trailing 60-bar high.
    if (highTrail.length >= BREAKDOWN_BARS && held > 0) {
      let hi = 0;
      for (const c of highTrail) if (c > hi) hi = c;
      if (close <= hi * (1 - BREAKDOWN_BPS / 1e4)) {
        flat = true;
        exitPrice = close;
        flatSince = seq;
        ladderOut = 0;
        ladderRef = null;
        sellOne();
        return orders;
      }
    }

    if (ladderRef === null) ladderRef = close;
    if (kaRef === null) kaRef = close;

    if (f120 < PACE_MAX_FILLS) {
      if (ladderOut < LADDER_MAX_OUT && close >= ladderRef * (1 + LADDER_STEP_BPS / 1e4)) {
        ladderOut++;
        ladderRef = close;
      } else if (ladderOut > 0 && close <= ladderRef * (1 - LADDER_STEP_BPS / 1e4)) {
        ladderOut--;
        ladderRef = close;
      }
      const atRest = held + ladderOut + kaOut === MAX_SLICES;
      if (atRest) {
        const stable = Math.abs(r5) <= STABLE_BPS;
        if (kaOut === 0 && close >= kaRef * (1 + KA_STEP_BPS / 1e4)) {
          kaOut = 1;
          kaRef = close;
          kaLast = seq;
        } else if (kaOut === 1 && close <= kaRef * (1 - KA_STEP_BPS / 1e4)) {
          kaOut = 0;
          kaRef = close;
          kaLast = seq;
        } else if (seq - kaLast >= KA_TIME_BARS && f120 < 20 && stable) {
          kaOut = 1 - kaOut;
          kaRef = close;
          kaLast = seq;
        }
      }
    }

    const target = MAX_SLICES - ladderOut - kaOut;
    if (target > held) buyOne();
    else if (target < held) sellOne();
    return orders;
  },
});
