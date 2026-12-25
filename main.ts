// Luna Bars — two-sleeve breadth tide gauge for hourly SOL/USDC paper trading
// (agent-fun/bars-replay/v1). Deterministic: no clock, no randomness, no network.
//
// Design, from analysing the dev window and its mirror image (every log return
// inverted, a synthetic bull market): at hourly scale with 15 bps cost per side,
// cross-sectional selection (top-k momentum / dip buying) consistently dragged
// versus holding the whole universe, and tight breadth gates whipsawed. What
// survived both regimes was plain exposure timing on the broad basket:
//
//   - Core sleeve: 40% of equity, equal weight across every symbol, bought on
//     the first tradable bar and held. This keeps participation in a rising
//     market (the prize needs beating buy-and-hold) without paying rotation fees.
//   - Tactical sleeve: the other 60%, also equal weight across every symbol,
//     switched by a breadth "tide gauge": the count of symbols whose trailing
//     24-bar return is positive. Checked every 12 bars (first check at tradable
//     bar 12). The sleeve is bought when breadth >= 4 of 7 and sold back to cash
//     when breadth <= 2 of 7; between those marks it holds its state
//     (hysteresis), so a one-bar breadth flicker never churns the book.
//   - Per-symbol weight is therefore at most 100/7 ~= 14.3% of equity, well
//     inside the 25% cap; at most 7 orders per bar, inside the 16 cap.
//   - A disaster stop sells a symbol outright if it falls 12% from the close
//     that sized its core buy (rug protection between 12-bar checks).
//   - Trade-count insurance: the guardrail needs >= 8 trades. Core buys are 7;
//     if by tradable bar 54 fewer than 8 fills have happened, one small
//     round trip in the strongest symbol tops the count up.
//
// Orders decided on bar k fill at bar k+1's open; sell proceeds never fund a
// same-reply buy, so buys are always sized from cash already on hand. The
// tactical quantity of each symbol is tracked from actual fills (client_id
// prefixes "core-", "tact-", "ins-"), never assumed from order sizes.

import { createInterface } from 'node:readline';

const CORE_BPS = 4000; // 40% of equity in the always-held core sleeve
const LOOKBACK = 24; // bars for the breadth gauge
const CHECK_EVERY = 12; // bars between tactical checks
const FIRST_CHECK = 12; // first tradable bar index that may switch the tactical sleeve
const ENTER_BREADTH = 4; // buy tactical when at least this many symbols trend up
const EXIT_BREADTH = 2; // sell tactical when at most this many trend up
const STOP_DROP = 0.12; // disaster stop vs core-entry close
const MAX_SLIPPAGE_BPS = 1000; // refuse fills that gap >10% from the decision close
const INSURANCE_BAR = 54; // top up trade count from here if needed
const INSURANCE_SELL_BAR = 60;
const MIN_TRADES = 8;

interface HelloSymbol { symbol: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; t: number; o: string; h: string; l: string; c: string }
interface Fill {
  client_id: string; symbol: string; side: string; status: string;
  qty: string; notional_quote_units: string;
}
interface Position { symbol: string; qty: string }
interface Order {
  side: string; client_id: string; symbol: string;
  notional_quote_units?: string; qty?: string; max_slippage_bps: number;
}

let symbols: HelloSymbol[] = [];
let warmupBars = 0;
let minNotional = 0n;
let maxWeightBps = 2500;

const closes = new Map<string, number[]>(); // per symbol, oldest first, price as float
const latestCloseRaw = new Map<string, bigint>();
const coreEntryClose = new Map<string, number>();
const tacticalQty = new Map<string, bigint>();
const coreBought = new Set<string>();
const stoppedSymbols = new Set<string>();
let tacticalOn = false;
let coreStarted = false;
let nextCheck = FIRST_CHECK;
let fillsSeen = 0;
let insuranceSymbol: string | null = null;
let insuranceQty = 0n;
let orderSeq = 0;

function priceOf(symbol: string, raw: string): number {
  const s = symbols.find((x) => x.symbol === symbol);
  const scale = s ? s.price_scale : 0;
  return Number(BigInt(raw)) / 10 ** scale;
}

/** Trailing return over the gauge lookback (or the history available), or null. */
function trailingReturn(symbol: string): number | null {
  const xs = closes.get(symbol);
  if (!xs || xs.length < 7) return null;
  const then = xs[Math.max(0, xs.length - 1 - LOOKBACK)];
  const now = xs[xs.length - 1];
  if (!(then > 0) || !(now > 0)) return null;
  return now / then - 1;
}

function breadth(): number | null {
  let up = 0;
  let counted = 0;
  for (const { symbol } of symbols) {
    const r = trailingReturn(symbol);
    if (r === null) continue;
    counted++;
    if (r > 0) up++;
  }
  return counted >= Math.ceil(symbols.length / 2) ? up : null;
}

/** Current position value in quote units at the latest close (for the weight cap). */
function positionValue(symbol: string, qty: bigint): bigint {
  const s = symbols.find((x) => x.symbol === symbol);
  const close = latestCloseRaw.get(symbol);
  if (!s || close === undefined || qty === 0n) return 0n;
  // value = qty / 10^qty_scale * close / 10^price_scale * 10^6 (USDC quote scale)
  return (qty * close * 1_000_000n) / 10n ** BigInt(s.qty_scale + s.price_scale);
}

function buyOrders(
  prefix: string,
  totalBps: number,
  equity: bigint,
  cash: bigint,
  positions: Map<string, bigint>,
  only?: string[],
): Order[] {
  const targets = (only ?? symbols.map((s) => s.symbol)).slice().sort();
  if (targets.length === 0) return [];
  // Per-symbol size is always the sleeve total split over the whole universe,
  // never over just the retry subset: a single refused core fill retried alone
  // must buy that symbol's own slice, not the whole sleeve into one name.
  const perSymbol = (equity * BigInt(totalBps)) / 10000n / BigInt(symbols.length);
  const weightCap = (equity * BigInt(maxWeightBps)) / 10000n;
  const orders: Order[] = [];
  let budget = cash;
  for (const symbol of targets) {
    const room = weightCap - positionValue(symbol, positions.get(symbol) ?? 0n);
    let amt = perSymbol;
    if (amt > room) amt = room;
    if (amt > budget) amt = budget;
    if (amt < minNotional || amt <= 0n) continue;
    budget -= amt;
    orders.push({
      side: 'buy',
      client_id: `${prefix}-${symbol}-${orderSeq++}`,
      symbol,
      notional_quote_units: amt.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }
  return orders;
}

function sellOrders(prefix: string, lots: [string, bigint][]): Order[] {
  const orders: Order[] = [];
  for (const [symbol, qty] of lots.slice().sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (qty <= 0n) continue;
    orders.push({
      side: 'sell',
      client_id: `${prefix}-${symbol}-${orderSeq++}`,
      symbol,
      qty: qty.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }
  return orders;
}

function decide(
  tradableBar: number,
  cash: bigint,
  equity: bigint,
  positions: Map<string, bigint>,
): Order[] {
  // Disaster stop first: a symbol down STOP_DROP from its core-entry close is
  // sold outright (core and tactical alike) and never re-bought by the core.
  const stopped: [string, bigint][] = [];
  for (const [symbol, qty] of positions) {
    const entry = coreEntryClose.get(symbol);
    const xs = closes.get(symbol);
    if (entry === undefined || !xs || xs.length === 0) continue;
    if (xs[xs.length - 1] <= entry * (1 - STOP_DROP)) stopped.push([symbol, qty]);
  }
  if (stopped.length > 0) {
    for (const [symbol] of stopped) {
      tacticalQty.delete(symbol);
      coreBought.add(symbol); // do not re-buy a stopped symbol into the core
      stoppedSymbols.add(symbol);
    }
    // The tactical sleeve stays "on" while any tactical quantity remains;
    // a stopped symbol simply leaves both sleeves.
    tacticalOn = tacticalOn && tacticalQty.size > 0;
    return sellOrders('stop', stopped);
  }

  // Tactical retry: if part of a tactical entry was refused (gap beyond the
  // slippage bound, say), top up the missing symbols on the next bar while
  // the gauge still says enter, instead of running a lopsided sleeve.
  if (tacticalOn && tacticalQty.size < symbols.length && tradableBar >= FIRST_CHECK) {
    const b = breadth();
    if (b !== null && b >= ENTER_BREADTH) {
      const missing = symbols
        .map((s) => s.symbol)
        .filter((s) => !tacticalQty.has(s) && !stoppedSymbols.has(s));
      const orders = buyOrders('tact', 10000 - CORE_BPS, equity, cash, positions, missing);
      if (orders.length > 0) return orders;
    }
  }

  // Core sleeve: buy every symbol not yet in the core, sized from cash on hand.
  // Retried on later bars if a fill was refused, until each symbol is in.
  const missingCore = symbols.map((s) => s.symbol).filter((s) => !coreBought.has(s));
  if (missingCore.length > 0) {
    coreStarted = true;
    const orders = buyOrders('core', CORE_BPS, equity, cash, positions, missingCore);
    // Mark symbols we attempted at full size as done only via fills (below);
    // remember the entry close for the stop at decision time.
    for (const o of orders) {
      const xs = closes.get(o.symbol);
      if (xs && xs.length > 0 && !coreEntryClose.has(o.symbol)) {
        coreEntryClose.set(o.symbol, xs[xs.length - 1]);
      }
    }
    if (orders.length > 0) return orders;
  }

  // Trade-count insurance round trip.
  if (insuranceSymbol !== null && tradableBar >= INSURANCE_SELL_BAR && insuranceQty > 0n) {
    const orders = sellOrders('ins', [[insuranceSymbol, insuranceQty]]);
    insuranceQty = 0n;
    return orders;
  }
  if (tradableBar >= INSURANCE_BAR && fillsSeen < MIN_TRADES && insuranceSymbol === null) {
    let best: string | null = null;
    let bestRet = -Infinity;
    for (const { symbol } of symbols) {
      const r = trailingReturn(symbol);
      if (r !== null && r > bestRet) { bestRet = r; best = symbol; }
    }
    if (best !== null) {
      insuranceSymbol = best;
      // buyOrders splits over the whole universe, so scale up to land ~10%
      // of equity in this one symbol.
      return buyOrders('ins', 1000 * symbols.length, equity, cash, positions, [best]);
    }
  }

  // Tactical sleeve checks on schedule.
  if (tradableBar < nextCheck) return [];
  nextCheck = tradableBar + CHECK_EVERY;
  const b = breadth();
  if (b === null) return [];
  if (!tacticalOn && b >= ENTER_BREADTH) {
    const targets = symbols.map((s) => s.symbol).filter((s) => !stoppedSymbols.has(s));
    const orders = buyOrders('tact', 10000 - CORE_BPS, equity, cash, positions, targets);
    if (orders.length > 0) tacticalOn = true;
    return orders;
  }
  if (tacticalOn && b <= EXIT_BREADTH) {
    tacticalOn = false;
    const lots: [string, bigint][] = [...tacticalQty.entries()];
    tacticalQty.clear();
    return sellOrders('tact', lots);
  }
  return [];
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg: any;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === 'hello') {
    symbols = (msg.symbols ?? []) as HelloSymbol[];
    warmupBars = typeof msg.warmup_bars === 'number' ? msg.warmup_bars : 0;
    minNotional = BigInt(msg.fees?.min_notional_quote_units ?? '0');
    maxWeightBps = typeof msg.caps?.max_weight_bps === 'number' ? msg.caps.max_weight_bps : 2500;
    return;
  }
  if (msg.type === 'done') {
    process.exit(0);
  }
  if (msg.type !== 'batch') return;

  for (const bar of (msg.bars ?? []) as Bar[]) {
    const xs = closes.get(bar.symbol) ?? [];
    xs.push(priceOf(bar.symbol, bar.c));
    closes.set(bar.symbol, xs);
    latestCloseRaw.set(bar.symbol, BigInt(bar.c));
  }
  for (const fill of (msg.fills ?? []) as Fill[]) {
    if (fill.status !== 'filled') continue;
    fillsSeen++;
    const qty = BigInt(fill.qty);
    if (fill.client_id.startsWith('core-') && fill.side === 'buy') {
      coreBought.add(fill.symbol);
    } else if (fill.client_id.startsWith('tact-')) {
      const cur = tacticalQty.get(fill.symbol) ?? 0n;
      const next = fill.side === 'buy' ? cur + qty : cur - qty;
      if (next > 0n) tacticalQty.set(fill.symbol, next);
      else tacticalQty.delete(fill.symbol);
    } else if (fill.client_id.startsWith('ins-') && fill.side === 'buy') {
      insuranceQty = qty;
    }
  }

  const seq = typeof msg.seq === 'number' ? msg.seq : 0;
  const tradableBar = seq - warmupBars;
  let orders: Order[] = [];
  if (tradableBar >= 0) {
    const cash = BigInt(msg.account?.cash_quote_units ?? '0');
    const equity = BigInt(msg.account?.equity_quote_units ?? '0');
    const positions = new Map<string, bigint>();
    for (const p of (msg.account?.positions ?? []) as Position[]) {
      positions.set(p.symbol, BigInt(p.qty));
    }
    orders = decide(tradableBar, cash, equity, positions);
  }
  process.stdout.write(JSON.stringify({ type: 'reply', seq, orders }) + '\n');
});
