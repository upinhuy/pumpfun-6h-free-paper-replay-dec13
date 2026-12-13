// Selective early-momentum paper bot for the Pump.fun 6h replay.
//
// hello: one hello message arrives before the first batch (seed, capital,
// caps, fees), then one batch per slot with that slot's events, marks and
// fills. The bot answers every batch with its orders for that slot. It
// watches each new bonding curve from its first trades, buys only coins
// whose price has already run up on mostly-buy volume while still young,
// and exits on a take-profit, a stop-loss, a trailing give-back, or a
// trade-count time stop — one whole-position sell per exit, so each round
// trip pays the transaction fee only twice.
//
// Determinism: every decision is a pure function of the state the harness
// sent (reserves, slots, trade counts). No clock, no environment, no
// Math.random, so the two grading executions produce identical action logs.

import {
  type Batch,
  type Bot,
  type BotState,
  type OrderInput,
} from "./vendor/makefun-bot.ts";

export interface Params {
  buyLamports: bigint;
  minBuyLamports: bigint;
  maxNewPerBatch: number;
  cashReserve: bigint;
  minTradesToEnter: number;
  maxTradesToEnter: number;
  entryGainBps: number;
  recentGainBps: number;
  minBuyShareBps: number;
  takeProfitBps: number;
  stopLossBps: number;
  trailArmBps: number;
  trailGivebackBps: number;
  maxHoldTrades: number;
  slippageBps: number;
  windowTrades: number;
}

export const DEFAULT_PARAMS: Params = {
  buyLamports: 150_000_000n, // 0.15 SOL target per entry
  minBuyLamports: 20_000_000n, // 0.02 SOL: below this the tx fee eats the trade
  maxNewPerBatch: 2,
  cashReserve: 500_000_000n, // keep 0.5 SOL uncommitted once holding
  minTradesToEnter: 6,
  maxTradesToEnter: 80,
  entryGainBps: 1000, // +10% vs the first-seen price
  recentGainBps: 500, // +5% vs five trades ago
  minBuyShareBps: 6000, // >= 60% of recent volume from buys
  takeProfitBps: 10000, // +100% vs entry
  stopLossBps: -1500, // -15% vs entry
  trailArmBps: 1500, // trailing stop arms at +15%
  trailGivebackBps: 800, // exit 8% below the peak since entry
  maxHoldTrades: 150, // time stop, counted in that coin's trades
  slippageBps: 1000,
  windowTrades: 10,
};

interface CoinStat {
  createdSlot: number | null;
  complete: boolean;
  trades: number;
  lastSlot: number;
  firstNum: bigint | null;
  firstDen: bigint | null;
  prices: Array<[bigint, bigint]>;
  recent: Array<{ buy: boolean; sol: bigint }>;
}

interface Entry {
  entryNum: bigint;
  entryDen: bigint;
  peakNum: bigint;
  peakDen: bigint;
  entryTrades: number;
}

export function createBot(p: Params = DEFAULT_PARAMS): Bot {
  const stats = new Map<string, CoinStat>();
  const entries = new Map<string, Entry>();
  const alreadyTraded = new Set<string>();

  function priceOf(mint: string, state: BotState): [bigint, bigint] | null {
    const curve = state.curves.get(mint);
    if (curve === undefined) return null;
    if (curve.virtual_token_reserves === 0n) return null;
    return [curve.virtual_quote_reserves, curve.virtual_token_reserves];
  }

  function atLeast(a: [bigint, bigint], b: [bigint, bigint]): boolean {
    return a[0] * b[1] >= b[0] * a[1];
  }

  function gainAtLeast(now: [bigint, bigint], base: [bigint, bigint], bps: number): boolean {
    return now[0] * base[1] * 10000n >= base[0] * now[1] * BigInt(10000 + bps);
  }

  function dropAtLeast(now: [bigint, bigint], base: [bigint, bigint], bps: number): boolean {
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
    if (stat.recent.length > p.windowTrades) stat.recent.shift();
  }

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

  function planExits(state: BotState, orders: OrderInput[]): void {
    for (const [mint, position] of state.positions.entries()) {
      const now = priceOf(mint, state);
      if (now === null) continue;
      const entry = entries.get(mint);
      if (entry === undefined) continue;
      const stat = stats.get(mint);
      if (atLeast(now, [entry.peakNum, entry.peakDen])) {
        entry.peakNum = now[0];
        entry.peakDen = now[1];
      }
      const entryPrice: [bigint, bigint] = [entry.entryNum, entry.entryDen];
      const peak: [bigint, bigint] = [entry.peakNum, entry.peakDen];
      const aged = stat !== undefined && stat.trades - entry.entryTrades >= p.maxHoldTrades;
      const takeProfit = gainAtLeast(now, entryPrice, p.takeProfitBps);
      const stopLoss = dropAtLeast(now, entryPrice, -p.stopLossBps);
      const trailing =
        gainAtLeast(peak, entryPrice, p.trailArmBps) && dropAtLeast(now, peak, p.trailGivebackBps);
      if (takeProfit || stopLoss || trailing || aged) {
        orders.push({
          side: "sell",
          mint,
          token_amount: BigInt(position.token_amount),
          max_slippage_bps: p.slippageBps,
        });
      }
    }
  }

  function planEntries(state: BotState, orders: OrderInput[]): void {
    if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return;
    const pendingBuys = new Set<string>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === "buy") pendingBuys.add(pending.order.mint);
    }
    const held = new Set(state.positions.keys());
    const candidates: Array<{ mint: string; stat: CoinStat }> = [];
    for (const [mint, stat] of stats) {
      if (stat.complete) continue;
      if (stat.trades < p.minTradesToEnter || stat.trades > p.maxTradesToEnter) continue;
      if (held.has(mint) || pendingBuys.has(mint)) continue;
      if (stat.prices.length < 6) continue;
      if (stat.firstNum === null || stat.firstDen === null) continue;
      const first: [bigint, bigint] = [stat.firstNum, stat.firstDen];
      const now: [bigint, bigint] = stat.prices[stat.prices.length - 1];
      if (!gainAtLeast(now, first, p.entryGainBps)) continue;
      const ref: [bigint, bigint] = stat.prices[stat.prices.length - 6];
      if (!gainAtLeast(now, ref, p.recentGainBps)) continue;
      if (buyShareBps(stat) < p.minBuyShareBps) continue;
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
      if (added >= p.maxNewPerBatch) break;
      if (state.committedPositionCount() + added >= state.hello.caps.max_open_positions) break;
      let size = p.buyLamports;
      const cap = state.maxBuyLamports(mint);
      if (cap < size) size = cap;
      if (size < p.minBuyLamports) continue;
      const reserve = state.positions.size === 0 && added === 0 ? 0n : p.cashReserve;
      const free = state.freeCashLamports() - BigInt(added) * (p.buyLamports + txFee);
      if (free - size - txFee < reserve) continue;
      orders.push({ side: "buy", mint, quote_lamports: size, max_slippage_bps: p.slippageBps });
      added += 1;
    }
  }

  return {
    onBatch(state, batch) {
      observe(batch);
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
      planEntries(state, orders);
      return orders;
    },
  };
}
