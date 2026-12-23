// Clean hourly Solana paper bot: staged entry, then low-turnover momentum rotation.
//
// The final window is short (72 hourly bars, 7 symbols, long only, 25% weight cap,
// at least 8 trades, max drawdown 25%, and a prize only for beating buy-and-hold),
// and it starts with no price history, so the rules are built around those facts:
//
//   1. Staged entry. On the first tradable batch there is no signal at all, so the
//      bot buys an equal slice of every priced symbol with only half the capital.
//      That keeps participation if the window trends straight up, halves the cost
//      of a straight-down open versus buy-and-hold, and leaves cash to fund the
//      first rotation without having to sell into it.
//   2. Rotation every 6 bars. Symbols are ranked by a blended momentum score,
//      the 18-bar return plus half the 9-bar return (shorter when history is
//      still building). The bot holds at most the top 4, each topped up toward
//      24% of equity, just under the weight cap, so a strong window ends up
//      near fully invested in the leaders rather than spread over laggards.
//   3. Cash is a position. A symbol is only bought when its score is positive;
//      a held symbol is kept while its score stays above -1% (hysteresis, so a
//      one-bar dip does not churn fees) and sold when it falls out of the top 4
//      or through that floor. In a falling window the book therefore drains to
//      cash instead of riding buy-and-hold down.
//   4. Sells fund buys one batch later. A sell's proceeds never fund a buy in
//      the same reply, so when a rotation sells anything, its buys are queued
//      and sent on the next batch with the proceeds in cash.
//
// Deterministic: no clock, no randomness, no network, no environment. Orders are
// decided on a bar's close and fill at the next open; buys cap slippage at
// 250 bps so a gapped open is not chased, sells are left wide so an exit the
// rules asked for is not refused over a gap.

import { createInterface } from 'node:readline';

const REBALANCE_BARS = 6;
const LOOKBACK_BARS = 18;
const HOLD_SLOTS = 4;
const INITIAL_FRACTION = 0.5;
const TARGET_WEIGHT = 0.24;
const KEEP_SCORE_FLOOR = -0.01;
const TOP_UP_GAP = 0.02;
const BUY_SLIPPAGE_BPS = 250;
const SELL_SLIPPAGE_BPS = 10_000;
// Risk brakes, checked on every batch rather than only at a rotation: a single
// position down 10% from its cost is cut outright, and once equity is 8% below
// its peak the target weight for new money halves until it recovers. The
// guardrail allows 25% drawdown; these keep a bad window far inside it without
// a hair trigger that normal hourly noise would trip every other bar.
const POSITION_STOP = 0.9;
const DRAWDOWN_BRAKE = 0.92;
const BRAKED_TARGET_WEIGHT = 0.12;

interface HelloSymbol { symbol: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; c: string }
interface Position { symbol: string; qty: string; cost_quote_units: string }
interface Fill { client_id: string; symbol: string; side: string; status: string }
interface Batch {
  type: 'batch'; seq: number; bars: Bar[]; fills?: Fill[];
  account: { cash_quote_units: string; equity_quote_units: string; positions: Position[] };
}
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

let symbols: HelloSymbol[] = [];
let priceScale = new Map<string, number>();
let qtyScale = new Map<string, number>();
let maxOrders = 16;
let maxWeightBps = 2500;
let minNotional = 0n;
let warmupBars = 0;
let quoteScale = 6;

const closes = new Map<string, number[]>();
const rawCloses = new Map<string, bigint>();
let cash = 0n;
let equity = 0n;
let positions = new Map<string, { qty: bigint; cost: bigint }>();
let firstTradableSeq: number | null = null;
let entered = false;
let pendingBuys: { symbol: string; notional: bigint }[] = [];
let orderSeq = 0;
let peakEquity = 0n;
// Exits the market refused (no bar at the next open, say) are retried on the
// next batch while the position is still held: a rotation or stop that asked
// to leave must not silently become a hold. Refused buys are not retried —
// the next rotation re-ranks everything anyway, and chasing a gapped open is
// exactly what the buy slippage cap exists to prevent.
const sentSells = new Map<string, string>();
let retrySells: string[] = [];

/** True while equity sits far enough below its peak that new money goes in at half size. */
function braked(): boolean {
  return peakEquity > 0n &&
    equity * 1000n < peakEquity * BigInt(Math.round(DRAWDOWN_BRAKE * 1000));
}

/** Whole-position exits for anything down past the stop, whatever the rotation calendar says. */
function stopExits(): Order[] {
  const orders: Order[] = [];
  for (const [symbol, held] of positions) {
    if (held.qty === 0n || held.cost === 0n) continue;
    const value = valueOf(symbol, held.qty);
    if (value * 1000n <= held.cost * BigInt(Math.round(POSITION_STOP * 1000))) {
      orders.push(sellOrder(symbol, held.qty));
    }
  }
  return orders;
}

function priceOf(symbol: string): number | null {
  const h = closes.get(symbol);
  return h !== undefined && h.length > 0 ? h[h.length - 1]! : null;
}

/** Current value of a held quantity at the latest close, in quote units, exactly. */
function valueOf(symbol: string, qty: bigint): bigint {
  const rawClose = rawCloses.get(symbol);
  if (rawClose === undefined) return 0n;
  return (qty * rawClose * 10n ** BigInt(quoteScale)) /
    10n ** BigInt(qtyScale.get(symbol)! + priceScale.get(symbol)!);
}

/** Blended momentum: 18-bar return plus half the 9-bar return, as far as history reaches. */
function score(symbol: string): number | null {
  const h = closes.get(symbol);
  if (h === undefined || h.length < 4) return null;
  const lb = Math.min(LOOKBACK_BARS, h.length - 1);
  const half = Math.max(1, Math.floor(lb / 2));
  const last = h[h.length - 1]!;
  return (last / h[h.length - 1 - lb]! - 1) + 0.5 * (last / h[h.length - 1 - half]! - 1);
}

function buyOrder(symbol: string, notional: bigint): Order {
  return {
    side: 'buy', client_id: `o${++orderSeq}`, symbol,
    notional_quote_units: notional.toString(), max_slippage_bps: BUY_SLIPPAGE_BPS,
  };
}

function sellOrder(symbol: string, qty: bigint): Order {
  const clientId = `o${++orderSeq}`;
  sentSells.set(clientId, symbol);
  return {
    side: 'sell', client_id: clientId, symbol,
    qty: qty.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS,
  };
}

/** Fold this batch's fills in: queue a retry for every refused exit still held. */
function noteFills(batch: Batch): void {
  for (const fill of batch.fills ?? []) {
    const symbol = sentSells.get(fill.client_id);
    if (symbol === undefined) continue;
    sentSells.delete(fill.client_id);
    if (fill.status === 'rejected' && positions.has(symbol) && !retrySells.includes(symbol)) {
      retrySells.push(symbol);
    }
  }
}

function flushRetrySells(): Order[] {
  const queued = retrySells;
  retrySells = [];
  const orders: Order[] = [];
  for (const symbol of queued) {
    const held = positions.get(symbol);
    if (held !== undefined && held.qty > 0n) orders.push(sellOrder(symbol, held.qty));
  }
  return orders;
}

/** Cap a buy by the cash in hand and the weight room under the cap, with a small buffer. */
function cappedBuy(symbol: string, want: bigint, cashLeft: bigint): bigint {
  const capWeight = (BigInt(maxWeightBps - 100) * equity) / 10_000n;
  const held = positions.get(symbol);
  const room = capWeight - (held === undefined ? 0n : valueOf(symbol, held.qty));
  let spend = want;
  if (spend > room) spend = room;
  if (spend > cashLeft) spend = cashLeft;
  return spend >= minNotional && spend > 0n ? spend : 0n;
}

function initialEntry(): Order[] {
  const priced = symbols.map((s) => s.symbol).filter((s) => priceOf(s) !== null);
  if (priced.length === 0) return [];
  entered = true;
  const budget = (equity * BigInt(Math.round(INITIAL_FRACTION * 1000))) / 1000n;
  const slice = budget / BigInt(priced.length);
  const orders: Order[] = [];
  let cashLeft = cash;
  for (const symbol of priced) {
    const spend = cappedBuy(symbol, slice, cashLeft);
    if (spend === 0n) continue;
    orders.push(buyOrder(symbol, spend));
    cashLeft -= spend;
  }
  return orders;
}

function rotation(): Order[] {
  const scored = symbols
    .map((s) => ({ symbol: s.symbol, score: score(s.symbol) }))
    .filter((x): x is { symbol: string; score: number } => x.score !== null)
    .sort((a, b) => b.score - a.score);
  if (scored.length === 0) return [];
  const leaders = scored.slice(0, HOLD_SLOTS);
  const keep = new Set(leaders.filter((x) => x.score > KEEP_SCORE_FLOOR).map((x) => x.symbol));

  const orders: Order[] = [];
  const sold = new Set<string>();
  for (const [symbol, held] of positions) {
    if (!keep.has(symbol) && held.qty > 0n) {
      orders.push(sellOrder(symbol, held.qty));
      sold.add(symbol);
    }
  }

  const weight = braked() ? BRAKED_TARGET_WEIGHT : TARGET_WEIGHT;
  const target = (equity * BigInt(Math.round(weight * 1000))) / 1000n;
  const buys: { symbol: string; notional: bigint }[] = [];
  for (const { symbol, score: s } of leaders) {
    if (s <= 0 || priceOf(symbol) === null) continue;
    const held = sold.has(symbol) ? undefined : positions.get(symbol);
    const current = held === undefined ? 0n : valueOf(symbol, held.qty);
    const gap = target - current;
    if (gap > (equity * BigInt(Math.round(TOP_UP_GAP * 1000))) / 1000n) {
      buys.push({ symbol, notional: gap });
    }
  }

  if (sold.size > 0) {
    // Proceeds land at the next open; send these buys on the next batch.
    pendingBuys = buys;
    return orders;
  }
  let cashLeft = cash;
  for (const b of buys) {
    const spend = cappedBuy(b.symbol, b.notional, cashLeft);
    if (spend === 0n) continue;
    orders.push(buyOrder(b.symbol, spend));
    cashLeft -= spend;
  }
  return orders;
}

function flushPendingBuys(): Order[] {
  const queued = pendingBuys;
  pendingBuys = [];
  const orders: Order[] = [];
  let cashLeft = cash;
  for (const b of queued) {
    if (priceOf(b.symbol) === null) continue;
    const spend = cappedBuy(b.symbol, b.notional, cashLeft);
    if (spend === 0n) continue;
    orders.push(buyOrder(b.symbol, spend));
    cashLeft -= spend;
  }
  return orders;
}

function onBatch(batch: Batch): Order[] {
  for (const bar of batch.bars) {
    const h = closes.get(bar.symbol) ?? [];
    h.push(Number(bar.c) / 10 ** (priceScale.get(bar.symbol) ?? 0));
    closes.set(bar.symbol, h);
    rawCloses.set(bar.symbol, BigInt(bar.c));
  }
  cash = BigInt(batch.account.cash_quote_units);
  equity = BigInt(batch.account.equity_quote_units);
  positions = new Map(batch.account.positions.map((p) => [
    p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) },
  ]));

  if (equity > peakEquity) peakEquity = equity;
  if (batch.seq < warmupBars) return [];
  if (firstTradableSeq === null) firstTradableSeq = batch.seq;
  noteFills(batch);
  if (!entered) return initialEntry();
  if (retrySells.length > 0) return flushRetrySells();
  const stops = stopExits();
  if (stops.length > 0) {
    // A stopped symbol must not be re-bought by a queued rotation buy.
    const stopped = new Set(stops.map((o) => o.symbol));
    pendingBuys = pendingBuys.filter((b) => !stopped.has(b.symbol));
    return stops;
  }
  if (pendingBuys.length > 0) return flushPendingBuys();
  const age = batch.seq - firstTradableSeq;
  if (age > 0 && age % REBALANCE_BARS === 0) return rotation();
  return [];
}

const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as { type: string };
  if (msg.type === 'hello') {
    const hello = msg as unknown as {
      symbols: HelloSymbol[]; warmup_bars?: number;
      caps: { max_orders_per_bar: number; max_weight_bps: number };
      fees: { min_notional_quote_units: string };
      capital: { quote_scale: number; quote_units: string };
    };
    symbols = hello.symbols;
    priceScale = new Map(symbols.map((s) => [s.symbol, s.price_scale]));
    qtyScale = new Map(symbols.map((s) => [s.symbol, s.qty_scale]));
    maxOrders = hello.caps.max_orders_per_bar;
    maxWeightBps = hello.caps.max_weight_bps;
    minNotional = BigInt(hello.fees.min_notional_quote_units);
    warmupBars = hello.warmup_bars ?? 0;
    quoteScale = hello.capital.quote_scale;
    equity = BigInt(hello.capital.quote_units);
    cash = equity;
  } else if (msg.type === 'batch') {
    const batch = msg as unknown as Batch;
    const orders = onBatch(batch).slice(0, maxOrders);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
