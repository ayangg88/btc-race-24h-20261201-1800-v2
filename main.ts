// BTC 24h race bot v2 — slow trend with an armed trailing exit.
//
// Idea: a slow EMA trend captures the day's main move, but a plain cross-down
// exit gives back too much of it: the fast average needs ~140 bars to fall
// under the slow one after the peak. So the exit is a trailing stop that only
// arms once the position is well in profit (+300 bps over its entry), then
// sells 60 bps under the running peak. The cross-down stays as a backstop and
// a 200 bps hard stop as disaster insurance. If the trail shakes the bot out
// and price then breaks above the peak it fell from, the trend is proven alive
// and the bot re-enters once. A small dip sleeve scalps pullbacks under the
// fast average while the trend is healthy, and a last-resort buy keeps the bot
// from ever finishing with zero trades.
//
// Everything is deterministic: fixed parameters, float64 averages seeded on
// the first close, integer arithmetic for every price threshold, no clock,
// no randomness, no network. Quantities are tracked from fills only.

import { runBars, type Bar, type BarsState, type Batch, type Fill, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const TOTAL_BARS = 1440;
const TAIL_GUARD_BARS = 120;
const FALLBACK_BAR = 1319;
const MAX_SLIPPAGE_BPS = 150;
const BPS_DEN = 10000n;

// Trend core: slow averages, full equity on the level-up.
const TREND_FAST = 90;
const TREND_SLOW = 200;
const TREND_HOLD_BARS = 1440;
const HARD_STOP_BPS = 200;
// Armed trail: arm once the close is this far above the entry reference,
// then exit this far under the running peak.
const ARM_BPS = 300;
const TRAIL_BPS = 60;
const MAX_REENTRIES = 1;

// Dip sleeve: buy shallow pullbacks under the fast average.
const DIP_SPAN = 6;
const DIP_TRIGGER_BPS = 12;
const DIP_STEP_BPS = 5;
const DIP_MAX_LOTS = 4;
const DIP_LOT_USDC = 50n * 1_000_000n;
const DIP_TAKE_BPS = 100;
const DIP_STOP_BPS = 80;
const DIP_HOLD_BARS = 120;
// Gate: no dip buys while the medium-term spread is deeply negative.
const GATE_FAST = 24;
const GATE_SLOW = 96;
const GATE_MIN_BPS = -200;

const FALLBACK_USDC = 50n * 1_000_000n;
const MIN_TREND_BUY_USDC = 25n * 1_000_000n;
const MIN_NOTIONAL = 1_000_000n;

// --- moving averages (float64, seeded on the first close) ------------------

interface Average {
  span: number;
  alpha: number;
  value: number | null;
}

function makeAverage(span: number): Average {
  return { span, alpha: 2 / (span + 1), value: null };
}

function feedAverage(avg: Average, close: number): void {
  if (avg.value === null) {
    avg.value = close;
    return;
  }
  avg.value = avg.alpha * close + (1 - avg.alpha) * avg.value;
}

// --- price thresholds in integer raw units (floor, like the simulator) ------

function aboveBy(ref: bigint, bps: number): bigint {
  return (ref * (BPS_DEN + BigInt(bps))) / BPS_DEN;
}

function belowBy(ref: bigint, bps: number): bigint {
  return (ref * (BPS_DEN - BigInt(bps))) / BPS_DEN;
}

// --- dip lots ---------------------------------------------------------------

interface DipLot {
  qty: bigint;
  ref: bigint;
  bar: number;
}

let serial = 0;
function nextId(prefix: string): string {
  serial += 1;
  return `${prefix}${serial}`;
}

const ema6 = makeAverage(DIP_SPAN);
const ema24 = makeAverage(GATE_FAST);
const ema90 = makeAverage(TREND_FAST);
const ema96 = makeAverage(GATE_SLOW);
const ema200 = makeAverage(TREND_SLOW);

const rawCloses: bigint[] = [];
// Bar close times (ms) are the only bar identity a fill carries: decided_bar
// and fill_bar are BarTimes, NOT batch seqs. Map each bar's close time to
// its index so a fill can find the close its order was decided on.
const timeToIdx = new Map<number, number>();

let trendQty = 0n;
let trendRef = 0n;
let trendPeak = 0n;
let trendBar = 0;
let trendExited = false;
let trendExitBar = -1;
let trailLatched = false;
let exitPeak = 0n;
let reentries = 0;
let everTraded = false;
const dipLots: DipLot[] = [];

function dipBpsNow(closeUsd: number): number {
  if (ema6.value === null) return -Infinity;
  return ((ema6.value - closeUsd) / closeUsd) * 10000;
}

function gateBpsNow(): number {
  if (ema24.value === null || ema96.value === null || ema96.value === 0) return -Infinity;
  return ((ema24.value - ema96.value) / ema96.value) * 10000;
}

function openDipLots(): DipLot[] {
  return dipLots.filter((lot) => lot.qty > 0n);
}

// How much of the account one full-equity buy may spend this reply: the
// cash left after this reply's earlier buys, capped by equity and by the
// harness weight room. Never more than the cash on hand.
function fullEquityAmount(state: BarsState, spent: bigint): bigint {
  const cashLeft = state.cash - spent;
  let amount = cashLeft < state.equity ? cashLeft : state.equity;
  const room = state.weightRoom(SYMBOL);
  if (amount > room) amount = room;
  return amount;
}

function applyFill(fill: Fill, warmupBars: number): void {
  if (fill.status !== 'filled') return;
  everTraded = true;
  // decided_bar / fill_bar are close times in ms: look up their bar index.
  const decidedIdx = timeToIdx.get(fill.decided_bar);
  const fillIdx = timeToIdx.get(fill.fill_bar);
  const ref = decidedIdx !== undefined ? (rawCloses[decidedIdx] ?? 0n) : 0n;
  const bar = fillIdx !== undefined ? fillIdx : -1;
  const qty = BigInt(fill.qty);
  const tag = fill.client_id[0];
  if (fill.side === 'buy' && tag === 't') {
    trendQty += qty;
    trendRef = ref;
    trendPeak = ref;
    trendBar = bar;
  } else if (fill.side === 'sell' && tag === 'x') {
    trendQty -= qty;
  } else if (fill.side === 'buy' && tag === 'd') {
    dipLots.push({ qty, ref, bar });
  } else if (fill.side === 'sell' && tag === 'y') {
    let left = qty;
    while (left > 0n && dipLots.length > 0) {
      const first = dipLots[0]!;
      const take = left < first.qty ? left : first.qty;
      first.qty -= take;
      left -= take;
      if (first.qty <= 0n) dipLots.shift();
    }
  }
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const warmupBars = state.warmupBars;
    const barIdx = batch.seq - warmupBars;
    const bar: Bar | undefined = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const closeRaw = BigInt(bar.c);
    const closeUsd = Number(bar.c) / 1e5;
    rawCloses[barIdx] = closeRaw;
    timeToIdx.set(batch.t, barIdx);

    for (const fill of batch.fills) applyFill(fill, warmupBars);

    for (const avg of [ema6, ema24, ema90, ema96, ema200]) feedAverage(avg, closeUsd);

    // Last bar: the replay flattens everything; never order into it.
    if (barIdx >= TOTAL_BARS - 1 || state.warmingUp) return [];

    const tail = barIdx >= TOTAL_BARS - TAIL_GUARD_BARS;
    const orders: OrderInput[] = [];
    let spent = 0n;
    const cash = state.cash;

    // --- dip sleeve: exits first, then at most one new lot -----------------
    const lots = openDipLots();
    const due: DipLot[] = [];
    for (const lot of lots) {
      if (closeRaw >= aboveBy(lot.ref, DIP_TAKE_BPS)) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('y') });
      } else if (closeRaw <= belowBy(lot.ref, DIP_STOP_BPS) || barIdx - lot.bar >= DIP_HOLD_BARS) {
        due.push(lot);
      }
    }
    if (due.length > 0) {
      const total = due.reduce((sum, lot) => sum + lot.qty, 0n);
      orders.push({ side: 'sell', symbol: SYMBOL, qty: total, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('y') });
    }
    const nOpen = lots.length;
    if (!tail && gateBpsNow() > GATE_MIN_BPS && dipBpsNow(closeUsd) >= DIP_TRIGGER_BPS + DIP_STEP_BPS * nOpen
      && nOpen < DIP_MAX_LOTS && cash - spent >= DIP_LOT_USDC) {
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: DIP_LOT_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('d') });
      spent += DIP_LOT_USDC;
    }

    // --- trend core ---------------------------------------------------------
    const fast = ema90.value;
    const slow = ema200.value;
    const levelUp = fast !== null && slow !== null && fast > slow;
    const levelDown = fast !== null && slow !== null && fast < slow;
    if (trendQty > 0n) {
      if (closeRaw > trendPeak) trendPeak = closeRaw;
      const armed = closeRaw >= aboveBy(trendRef, ARM_BPS);
      const trailHit = armed && closeRaw <= belowBy(trendPeak, TRAIL_BPS);
      const hardHit = closeRaw <= belowBy(trendRef, HARD_STOP_BPS);
      const heldTooLong = barIdx - trendBar >= TREND_HOLD_BARS;
      if (levelDown || trailHit || hardHit || heldTooLong) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: trendQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('x') });
        trendExited = true;
        trendExitBar = barIdx;
        if (trailHit) {
          trailLatched = true;
          exitPeak = trendPeak;
        }
      }
    } else if (levelUp && !tail && !trailLatched) {
      const amount = fullEquityAmount(state, spent);
      if (amount >= MIN_TREND_BUY_USDC && amount >= MIN_NOTIONAL) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('t') });
        spent += amount;
      }
    } else if (trailLatched && !tail && exitPeak > 0n && reentries < MAX_REENTRIES
      && barIdx > trendExitBar && closeRaw > exitPeak && levelUp) {
      const amount = fullEquityAmount(state, spent);
      if (amount >= MIN_TREND_BUY_USDC && amount >= MIN_NOTIONAL) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('t') });
        spent += amount;
        reentries += 1;
        trailLatched = false;
      }
    }

    // --- fallback: never finish with zero trades ---------------------------
    if (!tail && barIdx >= FALLBACK_BAR && !everTraded && cash - spent >= FALLBACK_USDC) {
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: FALLBACK_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('d') });
      spent += FALLBACK_USDC;
    }

    return orders;
  },
});
