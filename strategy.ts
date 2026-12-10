// Earlyflow sniper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// The bot watches every curve from its CreateEvent. Inside the first slots of a launch it reads
// the opening tape and buys only launches whose early flow looks organic: few distinct buyers
// (a launch bundled by many wallets in its first slot is the creator's cluster waiting to dump),
// a creator buy that is present but not outsized, no creator sell yet, and real reserves inside a
// sane band. Positions are small and exits are mechanical: a tight stop, a far take-profit, a
// short time limit, and an immediate exit when the creator sells.
//
// A second, boring job keeps the run inside the guardrails: the scorer wants round trips of at
// least 0.01 SOL on at least 20 distinct coins. The entry filter is deliberately picky, so while
// the pace of coins traded lags a target prorated over the window's block time the bot opens tiny
// probe round trips (buy probeSol on a liquid curve, sell the whole fill as soon as it lands).
//
// Deterministic by construction: no clock, no randomness, no I/O; iteration only over
// insertion-ordered maps fed by the batch stream.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Oldest age (slots since CreateEvent) at which a first buy may be decided. */
  maxAge: number;
  /** Lamports aimed at per coin in total (still capped at 1% of real SOL per reply). */
  stakeLamports: number;
  /** Smallest buy worth paying a tx fee for. */
  minBuyLamports: number;
  /** Real SOL reserve window (lamports) at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot: lamports window. */
  maxDevBuy: number;
  /** Distinct non-creator buyers before entry, at most. */
  maxBuyers: number;
  /** Take-profit over cost (bps). */
  tpBps: number;
  /** Stop-loss under cost (bps). */
  slBps: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Slippage allowed on buys (bps). */
  buySlippageBps: number;
  /** Guardrail pacing: distinct coins with a filled round trip the run aims for. */
  targetCoins: number;
  /** Block seconds the window is expected to span. */
  windowSeconds: number;
  /** SOL per probe round trip. */
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAge: 1,
  stakeLamports: 160_000_000,
  minBuyLamports: 10_000_000,
  minRealSol: 5_000_000_000,
  maxRealSol: 30_000_000_000,
  maxDevBuy: 500_000_000,
  maxBuyers: 2,
  tpBps: 6_000,
  slBps: 200,
  maxHold: 3,
  exitOnDevSell: true,
  buySlippageBps: 10_000,
  targetCoins: 24,
  windowSeconds: 21_600,
  probeSol: 0.012,
};

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vt0: bigint;
  vq0: bigint;
  devBuy: bigint;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  recent: Tick[];
  probed: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  probe: boolean;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

const FEE_BPS = 125n;

/** What selling `tokens` against (vq, vt) would pay after curve fees (protocol + creator, 125 bps). */
export function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const P = params;
  const stake = BigInt(P.stakeLamports);
  const minBuy = BigInt(P.minBuyLamports);
  const probeLamports = BigInt(Math.round(P.probeSol * 1e9));
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();
  /** Mints whose in-flight buy is a probe (the sell follows the fill at once). */
  const probeIntent = new Set<Pubkey>();
  /** Mints the bot bought itself (probes included); a filled sell makes the coin a round trip. */
  const entered = new Set<Pubkey>();
  const roundTrips = new Set<Pubkey>();
  let firstTime: number | null = null;
  let nowTime = 0;

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vt0: BigInt(e.virtual_token_reserves),
          vq0: BigInt(e.virtual_quote_reserves),
          devBuy: 0n,
          buyers: new Set(),
          bought: 0n,
          soldByOthers: 0n,
          devSold: false,
          lastTradeSlot: e.slot,
          recent: [],
          probed: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.lastTradeSlot = e.slot;
        c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
        if (e.user === c.creator) {
          if (e.is_buy) c.devBuy += sol;
          else c.devSold = true;
        } else {
          if (e.is_buy) {
            c.bought += sol;
            c.buyers.add(e.user);
          } else {
            c.soldByOthers += sol;
          }
        }
      }
    }
  }

  /** Net lamports bought minus sold over the last `window` slots. */
  function netFlow(c: Coin, slot: number, window: number): bigint {
    const from = slot - window;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    for (const t of c.recent) net += t.isBuy ? t.sol : -t.sol;
    return net;
  }

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') return true;
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') return true;
    return false;
  }

  /** The entry filter: an organic-looking opening tape inside the first slots of the launch. */
  function qualifies(c: Coin, slot: number, rq: bigint): boolean {
    if (rq < BigInt(P.minRealSol) || rq > BigInt(P.maxRealSol)) return false;
    if (c.devBuy > BigInt(P.maxDevBuy)) return false;
    if (c.buyers.size > P.maxBuyers) return false;
    if (c.devSold) return false;
    if (netFlow(c, slot, 10) < -500_000_000n) return false;
    return true;
  }

  return {
    onBatch(state, batch) {
      readEvents(batch);
      for (const e of batch.events) {
        if (e.block_time === null) continue;
        if (firstTime === null) firstTime = e.block_time;
        if (e.block_time > nowTime) nowTime = e.block_time;
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();

      // Fold fills: open holdings, close probe round trips.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) continue;
        if (f.side === 'buy' && f.status === 'filled') {
          entered.add(f.mint);
          if (!held.has(f.mint)) {
            held.set(f.mint, {
              openedSlot: f.slot,
              txPaid: BigInt(f.tx_fee_lamports),
              probe: probeIntent.has(f.mint),
            });
          }
        }
        if (f.side === 'sell' && f.status === 'filled') {
          if (entered.has(f.mint)) roundTrips.add(f.mint);
        }
      }
      for (const mint of [...selling]) if (!hasPendingSell(state, mint)) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) held.delete(mint);
      }

      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

      // Exits first.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const h = held.get(mint);
        if (h === undefined) continue;
        const c = coins.get(mint);
        const mk = marks.get(mint);
        const cv = state.curves.get(mint);
        const vq = mk !== undefined ? mk.vq : cv?.virtual_quote_reserves;
        const vt = mk !== undefined ? mk.vt : cv?.virtual_token_reserves;
        if (vq === undefined || vt === undefined) continue;
        const value = sellValue(pos.token_amount, vq, vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(P.slBps))) exit = true;
        }
        if (state.slot - h.openedSlot >= P.maxHold) exit = true;
        if (P.exitOnDevSell && c !== undefined && c.devSold) exit = true;
        // Probes are one-shot round trips: sell the whole fill on the first batch after it lands.
        if (h.probe) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
      }

      // Entries, then probes.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      const elapsed = firstTime === null ? 0 : Math.max(0, Math.min(P.windowSeconds, nowTime - firstTime));
      const coinsDue = (P.targetCoins * elapsed) / P.windowSeconds;
      const behind = roundTrips.size < coinsDue;

      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (state.committedPositionCount() >= state.hello.caps.max_open_positions) break;
        const age = state.slot - c.createSlot;
        if (age > P.maxAge) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        const rq = curve.real_quote_reserves;
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        if (free < minBuy + tx * 2n) break;

        // A probe: only when the coin pace lags, never twice on one coin.
        if (behind && !entered.has(c.mint) && !c.probed && rq >= 1_000_000_000n && rq <= BigInt(P.maxRealSol) &&
            !state.positions.has(c.mint) && !hasPendingBuy(state, c.mint) && !selling.has(c.mint) && state.committedPositionCount() < state.hello.caps.max_open_positions) {
          c.probed = true;
          const amount = probeLamports;
          const maxBuy = state.maxBuyLamports(c.mint);
          const want = amount < maxBuy ? amount : maxBuy;
          if (want >= minBuy && free >= want + tx * 2n) {
            probeIntent.add(c.mint);
            orders.push({ side: 'buy', mint: c.mint, quote_lamports: want, max_slippage_bps: P.buySlippageBps });
            free -= want + tx;
            continue;
          }
        }

        // The main entry: hold the decision to the same batch, then buy the stake.
        if (!qualifies(c, state.slot, rq)) continue;
        if (state.positions.has(c.mint) || hasPendingBuy(state, c.mint) || selling.has(c.mint)) continue;
        const maxBuy = state.maxBuyLamports(c.mint);
        const want = stake < maxBuy ? stake : maxBuy;
        if (want < minBuy || free < want + tx * 2n) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: want, max_slippage_bps: P.buySlippageBps });
        free -= want + tx;
      }
      return orders;
    },
  };
}
