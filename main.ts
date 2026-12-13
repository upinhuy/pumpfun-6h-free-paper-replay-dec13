// pumpfun-6h-free-paper-replay: selective early-momentum paper bot.
//
// How it works, in one paragraph: the harness sends one hello message before
// the first batch (seed, capital, caps, fees), then one batch per slot with
// that slot's events, marks and fills. This bot answers every batch with its
// orders for that slot. It watches each new bonding curve from its first
// trades, buys only coins whose price has already run up on mostly-buy
// volume while still young, and exits on a take-profit, a stop-loss, a
// trailing give-back, or a trade-count time stop — one whole-position sell
// per exit, so each round trip pays the transaction fee only twice.
//
// Determinism: every decision is a pure function of the state the harness
// sent (reserves, slots, trade counts). No clock, no environment, no
// Math.random, so the two grading executions produce identical action logs.

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from "./vendor/makefun-bot.ts";

// ---------------------------------------------------------------- tunables
const BUY_LAMPORTS = 150_000_000n; // 0.15 SOL target per entry
const MIN_BUY_LAMPORTS = 20_000_000n; // 0.02 SOL: below this the tx fee eats the trade
const MAX_NEW_PER_BATCH = 2; // at most two fresh entries per batch
const CASH_RESERVE = 500_000_000n; // keep 0.5 SOL uncommitted once holding
const MIN_TRADES_TO_ENTER = 6; // need a little tape before judging momentum
const MAX_TRADES_TO_ENTER = 80; // still young: do not chase old runners
const ENTRY_GAIN_BPS = 1000; // +10% vs the first-seen price
const RECENT_GAIN_BPS = 500; // +5% vs five trades ago
const MIN_BUY_SHARE_BPS = 6000; // >= 60% of recent volume from buys
const TAKE_PROFIT_BPS = 5000; // +50% vs entry
const STOP_LOSS_BPS = -1000; // -10% vs entry
const TRAIL_ARM_BPS = 1500; // trailing stop arms at +15%
const TRAIL_GIVEBACK_BPS = 800; // exit 8% below the peak since entry
const MAX_HOLD_TRADES = 150; // time stop, counted in that coin's trades
const SLIPPAGE_BPS = 300;
const WINDOW_TRADES = 10; // recent-volume window, in trades

// ---------------------------------------------------------------- per-coin tape
interface CoinStat {
  createdSlot: number | null;
  complete: boolean;
  trades: number;
  lastSlot: number;
  // First-seen price, kept forever: the entry-gain rule measures from here.
  firstNum: bigint | null;
  firstDen: bigint | null;
  // Price history as (virtual quote reserves / virtual token reserves) pairs,
  // newest last, capped at six entries so "five trades ago" is always at hand.
  prices: Array<[bigint, bigint]>;
  // Recent volume window: SOL amounts of the last WINDOW_TRADES trades.
  recent: Array<{ buy: boolean; sol: bigint }>;
}

interface Entry {
  entryNum: bigint;
  entryDen: bigint;
  peakNum: bigint;
  peakDen: bigint;
  entryTrades: number;
}

const stats = new Map<string, CoinStat>();
const entries = new Map<string, Entry>();

function priceOf(mint: string, state: BotState): [bigint, bigint] | null {
  const curve = state.curves.get(mint);
  if (curve === undefined) return null;
  if (curve.virtual_token_reserves === 0n) return null;
  return [curve.virtual_quote_reserves, curve.virtual_token_reserves];
}

// Compare two prices a/b and c/d without floats: true when a/b >= c/d.
function atLeast(a: [bigint, bigint], b: [bigint, bigint]): boolean {
  return a[0] * b[1] >= b[0] * a[1];
}

// True when price `now` is at least `bps` above price `base`.
function gainAtLeast(now: [bigint, bigint], base: [bigint, bigint], bps: number): boolean {
  // now/base >= (10000 + bps) / 10000
  return now[0] * base[1] * 10000n >= base[0] * now[1] * BigInt(10000 + bps);
}

// True when price `now` is at least `bps` below price `base`.
function dropAtLeast(now: [bigint, bigint], base: [bigint, bigint], bps: number): boolean {
  // now/base <= (10000 - bps) / 10000
  return now[0] * base[1] * 10000n <= base[0] * now[1] * BigInt(10000 - bps);
}

function buyShareBps(stat: CoinStat): number {
  let buys = 0n;
  let total = 0n;
  for (const t of stat.recent) {
    total += t.sol;
    if (t.buy) buys += t.sol;
  }
  if (total === 0n) return 0;
  return Number((buys * 10000n) / total);
}

function noteTrade(stat: CoinStat, price: [bigint, bigint], buy: boolean, sol: bigint, slot: number): void {
  stat.trades += 1;
  stat.lastSlot = slot;
  if (stat.firstNum === null) {
    stat.firstNum = price[0];
    stat.firstDen = price[1];
  }
  stat.prices.push(price);
  if (stat.prices.length > 6) stat.prices.shift();
  stat.recent.push({ buy, sol });
  if (stat.recent.length > WINDOW_TRADES) stat.recent.shift();
}

// Fold one batch of chain events into the per-coin tape.
function observe(batch: Batch): void {
  for (const event of batch.events) {
    if (event.event === "CreateEvent") {
      let stat = stats.get(event.mint);
      if (stat === undefined) {
        stat = {
          createdSlot: event.slot,
          complete: false,
          trades: 0,
          lastSlot: event.slot,
          firstNum: null,
          firstDen: null,
          prices: [],
          recent: [],
        };
        stats.set(event.mint, stat);
      }
      stat.createdSlot = event.slot;
    } else if (event.event === "TradeEvent") {
      let stat = stats.get(event.mint);
      if (stat === undefined) {
        stat = {
          createdSlot: null,
          complete: false,
          trades: 0,
          lastSlot: event.slot,
          firstNum: null,
          firstDen: null,
          prices: [],
          recent: [],
        };
        stats.set(event.mint, stat);
      }
      if (BigInt(event.virtual_token_reserves) === 0n) continue;
      noteTrade(
        stat,
        [BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves)],
        event.is_buy,
        BigInt(event.sol_amount),
        event.slot,
      );
    } else {
      const stat = stats.get(event.mint);
      if (stat !== undefined) stat.complete = true;
    }
  }
}

// Decide the exits for positions already held. One sell order per position,
// for the whole token balance, so the exit pays one transaction fee.
function planExits(state: BotState, orders: OrderInput[]): void {
  for (const [mint, position] of state.positions.entries()) {
    const now = priceOf(mint, state);
    if (now === null) continue;
    const entry = entries.get(mint);
    if (entry === undefined) continue; // entry record syncs below; never sell blind
    const stat = stats.get(mint);
    // Keep the trailing peak current.
    if (atLeast(now, [entry.peakNum, entry.peakDen])) {
      entry.peakNum = now[0];
      entry.peakDen = now[1];
    }
    const entryPrice: [bigint, bigint] = [entry.entryNum, entry.entryDen];
    const peak: [bigint, bigint] = [entry.peakNum, entry.peakDen];
    const aged = stat !== undefined && stat.trades - entry.entryTrades >= MAX_HOLD_TRADES;
    const takeProfit = gainAtLeast(now, entryPrice, TAKE_PROFIT_BPS);
    const stopLoss = dropAtLeast(now, entryPrice, -STOP_LOSS_BPS);
    const trailing =
      gainAtLeast(peak, entryPrice, TRAIL_ARM_BPS) && dropAtLeast(now, peak, TRAIL_GIVEBACK_BPS);
    if (takeProfit || stopLoss || trailing || aged) {
      orders.push({
        side: "sell",
        mint,
        token_amount: BigInt(position.token_amount),
        max_slippage_bps: SLIPPAGE_BPS,
      });
    }
  }
}

// Decide fresh entries. A coin qualifies when it is young, its price has run
// up at least 10% from first sight and 5% over the last five trades, and buys
// dominate its recent volume. Coins never traded by this bot go first, so the
// bot spreads across many distinct mints instead of re-trading one winner.
function planEntries(state: BotState, orders: OrderInput[], alreadyTraded: Set<string>): void {
  if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return;
  const pendingBuys = new Set<string>();
  for (const pending of state.pending.values()) {
    if (pending.order.side === "buy") pendingBuys.add(pending.order.mint);
  }
  const held = new Set(state.positions.keys());
  const candidates: Array<{ mint: string; stat: CoinStat }> = [];
  for (const [mint, stat] of stats) {
    if (stat.complete) continue;
    if (stat.trades < MIN_TRADES_TO_ENTER || stat.trades > MAX_TRADES_TO_ENTER) continue;
    if (held.has(mint) || pendingBuys.has(mint)) continue;
    if (stat.prices.length < 6) continue;
    if (stat.firstNum === null || stat.firstDen === null) continue;
    const first: [bigint, bigint] = [stat.firstNum, stat.firstDen];
    const now: [bigint, bigint] = stat.prices[stat.prices.length - 1];
    if (!gainAtLeast(now, first, ENTRY_GAIN_BPS)) continue;
    const ref: [bigint, bigint] = stat.prices[stat.prices.length - 6];
    if (!gainAtLeast(now, ref, RECENT_GAIN_BPS)) continue;
    if (buyShareBps(stat) < MIN_BUY_SHARE_BPS) continue;
    candidates.push({ mint, stat });
  }
  candidates.sort((a, b) => {
    const aTraded = alreadyTraded.has(a.mint) ? 1 : 0;
    const bTraded = alreadyTraded.has(b.mint) ? 1 : 0;
    if (aTraded !== bTraded) return aTraded - bTraded;
    return a.stat.trades - b.stat.trades;
  });
  const txFee = state.txFeeLamports();
  let added = 0;
  for (const { mint } of candidates) {
    if (added >= MAX_NEW_PER_BATCH) break;
    if (state.committedPositionCount() + added >= state.hello.caps.max_open_positions) break;
    let size = BUY_LAMPORTS;
    const cap = state.maxBuyLamports(mint);
    if (cap < size) size = cap;
    if (size < MIN_BUY_LAMPORTS) continue;
    const reserve = state.positions.size === 0 && added === 0 ? 0n : CASH_RESERVE;
    const free = state.freeCashLamports() - BigInt(added) * (BUY_LAMPORTS + txFee);
    if (free - size - txFee < reserve) continue;
    orders.push({ side: "buy", mint, quote_lamports: size, max_slippage_bps: SLIPPAGE_BPS });
    added += 1;
  }
}

const alreadyTraded = new Set<string>();

await runBot({
  onBatch(state, batch) {
    observe(batch);
    // Sync entry records with the account the harness reports: a position
    // that appears without a record gets its entry price from the live curve
    // now; a position that is gone has its record dropped.
    for (const [mint, position] of state.positions.entries()) {
      void position;
      if (!entries.has(mint)) {
        const now = priceOf(mint, state);
        const stat = stats.get(mint);
        if (now !== null) {
          entries.set(mint, {
            entryNum: now[0],
            entryDen: now[1],
            peakNum: now[0],
            peakDen: now[1],
            entryTrades: stat !== undefined ? stat.trades : 0,
          });
          alreadyTraded.add(mint);
        }
      }
    }
    for (const mint of [...entries.keys()]) {
      if (!state.positions.has(mint)) entries.delete(mint);
    }
    const orders: OrderInput[] = [];
    planExits(state, orders);
    planEntries(state, orders, alreadyTraded);
    return orders;
  },
});
