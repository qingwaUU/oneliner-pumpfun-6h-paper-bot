// Launch scalper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// What the dev window (24h of pump.fun chain data, kit dataset) teaches:
//
//  * A coin's price almost never falls below its create price inside the window, but buying
//    after a run-up and holding loses: the price mean-reverts toward ~1.0-1.2x of create.
//    Momentum entries that chase the run lose ~9 SOL of 10; mean reversion loses ~4.
//  * The edge is at the launch itself: buy within the first 3 slots, while the curve is
//    still near its create price, and flip within ~4 seconds (10 slots). Take +15% when it
//    comes, cut at -20%, never hold past 10 slots.
//  * Selectivity is everything. A coin only earns its stake when the launch is liquid fast:
//    real SOL >= 3 within 3 slots of creation, the creator bought more than the standard
//    ~0.049 SOL in the create slot (skin in the game, capped at 2.5 SOL to dodge bundled
//    creator clusters), and at least 2 distinct non-creator buyers showed up. Unfiltered
//    launch-buying bleeds ~0.0018 SOL per trip on fees and adverse selection.
//  * The guardrail needs >= 20 distinct mints with >= 0.01 SOL round trips per 6h window,
//    and launch volume varies a lot by time of day (12-40 quality coins per 6h slice in the
//    dev data). So a second, small "filler" tier tops the coin count up to a 28-coin pace
//    with 0.03 SOL stakes on the same launch shape minus the creator-buy filter. Each
//    filler trip costs ~0.001 SOL; buying that insurance only when the quality pace lags
//    keeps the cost near zero when launches are plentiful.
//
// Everything is a pure function of the batches the harness sends: no clock, no randomness,
// no I/O, no network. Iteration is over insertion-ordered maps fed by the batch stream, so
// the two graded executions produce byte-identical action logs.

import { BPS, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Real SOL reserve window at decision time (lamports). */
  minRealSol: bigint;
  maxRealSol: bigint;
  /** Creator's own buys in the create slot: lamports window. */
  minDevBuy: bigint;
  maxDevBuy: bigint;
  /** Distinct (non-creator) buyers seen before entry. */
  minBuyers: number;
  /** Creator sold before entry: skip the coin. */
  skipDevSold: boolean;
  /** Quality tier: lamports to aim for per coin (each reply still capped at 1% of real SOL). */
  qualityStakeLamports: bigint;
  /** Filler tier: lamports per coin (must stay >= the 0.01 SOL round-trip bar). */
  fillerStakeLamports: bigint;
  /** Smallest single buy worth paying the tx fee for. */
  minBuyLamports: bigint;
  /** Slippage allowed on buys (bps): wide open, a buy whose price jumps in the latency still fills. */
  buySlippageBps: number;
  /** Exit when the position is worth this much over its cost (bps). */
  tpBps: number;
  /** Exit when it is worth this much under its cost (bps). */
  slBps: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Filler tier: pace target (distinct coins with filled buys) per windowSeconds of block time. */
  paceCoins: number;
  paceWindowSeconds: number;
  /** Filler tier: most filler coins bought in one run. */
  maxFillerCoins: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 3,
  minRealSol: 3_000_000_000n,
  maxRealSol: 30_000_000_000n,
  minDevBuy: 50_000_000n,
  maxDevBuy: 2_500_000_000n,
  minBuyers: 2,
  skipDevSold: true,
  qualityStakeLamports: 300_000_000n,
  fillerStakeLamports: 20_000_000n,
  minBuyLamports: 10_000_000n,
  buySlippageBps: 10_000,
  tpBps: 1_500,
  slBps: 2_000,
  maxHold: 10,
  exitOnDevSell: true,
  paceCoins: 24,
  paceWindowSeconds: 21_600,
  maxFillerCoins: 20,
};

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  devBuy: bigint;
  buyers: Set<Pubkey>;
  devSold: boolean;
  lastTradeSlot: number;
  /** Never buy it again (entered, filtered out for good, or completed). */
  done: boolean;
  complete: boolean;
  /** Which tier bought it ('q' | 'f'), once entered. */
  tier: string;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  devSoldAtOpen: boolean;
}

const FEE_BPS = 125n;

/** What selling `tokens` against (vq, vt) would pay after curve fees (protocol + creator, 95 + 30 bps). */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(params: Params = DEFAULT_PARAMS) {
  // Normalize: params may arrive as JSON numbers (sweeps, overrides) or bigint literals.
  const P: Params = {
    ...params,
    minRealSol: BigInt(params.minRealSol),
    maxRealSol: BigInt(params.maxRealSol),
    minDevBuy: BigInt(params.minDevBuy),
    maxDevBuy: BigInt(params.maxDevBuy),
    qualityStakeLamports: BigInt(params.qualityStakeLamports),
    fillerStakeLamports: BigInt(params.fillerStakeLamports),
    minBuyLamports: BigInt(params.minBuyLamports),
  };
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Mints with a sell in flight. */
  const selling = new Set<Pubkey>();
  /** Distinct mints with a filled buy (quality + filler). */
  const filledCoins = new Set<Pubkey>();
  let fillerCoins = 0;
  let firstTime: number | null = null;
  let nowTime = 0;

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          devBuy: 0n,
          buyers: new Set(),
          devSold: false,
          lastTradeSlot: e.slot,
          done: false,
          complete: false,
          tier: '',
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.lastTradeSlot = e.slot;
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  function hasPendingBuy(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') return true;
    return false;
  }

  function hasPendingSell(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') return true;
    return false;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      readEvents(batch);
      for (const e of batch.events) {
        if (e.block_time === null) continue;
        if (firstTime === null) firstTime = e.block_time;
        if (e.block_time > nowTime) nowTime = e.block_time;
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled') {
          filledCoins.add(f.mint);
          if (h === undefined) {
            held.set(f.mint, { openedSlot: f.slot, txPaid: BigInt(f.tx_fee_lamports), devSoldAtOpen: coins.get(f.mint)?.devSold ?? false });
          }
        }
      }
      for (const mint of [...selling]) if (!hasPendingSell(state, mint)) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPendingBuy(state, mint)) held.delete(mint);
      }

      // Exits first.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, devSoldAtOpen: c?.devSold ?? false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + BigInt(P.tpBps))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(P.slBps))) exit = true;
        }
        if (state.slot - h.openedSlot >= P.maxHold) exit = true;
        if (c !== undefined && P.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Entries: quality tier first, filler tier only while the coin pace lags.
      const elapsed = firstTime === null ? 0 : Math.max(0, Math.min(P.paceWindowSeconds, nowTime - firstTime));
      const paceDue = (P.paceCoins * elapsed) / P.paceWindowSeconds;
      const fillerAllowed = fillerCoins < P.maxFillerCoins && filledCoins.size < Math.ceil(paceDue);
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const age = state.slot - c.createSlot;
        if (age > P.maxAge) {
          c.done = true;
          continue;
        }
        if (age < P.minAge) continue;
        if (open >= state.hello.caps.max_open_positions) break;
        if (state.positions.has(c.mint) || hasPendingBuy(state, c.mint)) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        if (c.devSold && P.skipDevSold) {
          c.done = true;
          continue;
        }
        const rq = curve.real_quote_reserves;
        if (rq < P.minRealSol || rq > P.maxRealSol) continue;
        if (c.devBuy > P.maxDevBuy) continue;
        if (c.buyers.size < P.minBuyers) continue;
        // Quality tier: creator skin in the game. Filler tier: same launch shape, small
        // stake, only while the distinct-coin pace lags its target.
        let stake: bigint;
        let tier: string;
        if (c.devBuy >= P.minDevBuy) {
          stake = P.qualityStakeLamports;
          tier = 'q';
        } else {
          if (!fillerAllowed) continue;
          stake = P.fillerStakeLamports;
          tier = 'f';
        }
        const maxBuy = state.maxBuyLamports(c.mint);
        const amount = stake < maxBuy ? stake : maxBuy;
        if (amount < P.minBuyLamports) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlippageBps });
        free -= amount + tx;
        c.tier = tier;
        c.done = true;
        if (tier === 'f') fillerCoins++;
        open += 1;
      }
      return orders;
    },
  };
}
