// Dip Pyramid Press — a deterministic paper-trading bot for pumpfun-replay/v2.
//
// Idea, in one line: do not snipe launches and do not spray flow. Wait for a coin that has
// already proven it can attract a crowd (a real peak, many distinct traders, real SOL in the
// curve), buy a small probe only after it has dipped hard off that peak and started to bounce
// with buy flow returning, then press size in a ladder only while the position is winning.
// Winners are banked in pieces and trailed; losers are cut by a hard stop, a drain exit, or a
// time stop so one of the five position slots is never warehoused by a dead coin.
//
// The final window is a fresh six hours, so every rule below is a robustness rule first:
// per-coin exposure caps, an equity brake, cooldowns after exits, and no averaging down.
// Nothing here reads the clock, the environment, or any random source: the same batch stream
// always produces the same orders, byte for byte.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- sizing (SOL) -----------------------------------------------------------
const PROBE_SOL = 0.06; // first taste; big enough to clear the 0.01 round-trip bar easily
const PRESS_SOL = 0.24; // one ladder rung while winning
const MAX_COIN_COST_SOL = 1.8; // hard per-coin exposure cap (24% of starting capital)
const MIN_ORDER_SOL = 0.02; // below this the 1.25% curve fee + tx fee eat the edge
const CASH_FLOOR_SOL = 0.6; // never press the last cash into one curve; keep a probe reserve

// ---- candidate shape ---------------------------------------------------------
const MIN_AGE_SLOTS = 55; // let the launch lottery finish before judging a coin
const MAX_AGE_SLOTS = 13000; // older than ~1h: the crowd has usually moved on
const MIN_REAL_SOL = 1.2; // curve must hold real SOL: somebody actually paid in
const MAX_REAL_SOL = 68; // past this the graduation dump risk dominates the upside
const MIN_TRADES = 12;
const MIN_TRADERS = 7;
const MIN_PEAK_MULT = 1.3; // price multiple vs launch that counts as "proven"
const DIP_MIN = 0.1; // must be at least this far below its peak ...
const DIP_MAX = 0.76; // ... but not so far that it is a corpse
const BOUNCE_MIN = 0.035; // and already rebounding off its post-peak trough
const FLOW_WINDOW = 320; // slots of flow history used for the buy/sell balance
const FLOW_RATIO = 0.85; // recent buy SOL must beat recent sell SOL by this much

// ---- position management ------------------------------------------------------
const HARD_STOP = 0.5; // value/cost at or below this: out, no debate
const PRESS_MIN_GAIN = 1.04; // only add size to a position already winning
const PRESS_EVERY_SLOTS = 16; // ladder cadence; the per-batch cap does the rest
const MAX_PRESSES = 14;
const BANK_LEVELS: Array<[number, number]> = [
  [2.0, 0.35], // at 2x sell 35% of what is held
  [4.0, 0.4], // at 4x sell 40% of the remainder
  [8.0, 0.5], // at 8x sell half the remainder and let the stub run
];
const PROBE_VERDICT_SLOTS = 620; // unconfirmed probe older than this frees its slot
const TIME_STOP_SLOTS = 3200; // held this long without a real gain: out
const MAX_HOLD_SLOTS = 11000; // absolute hold cap unless it is a big, still-rising winner
const COOLDOWN_SLOTS = 900; // no re-entry into a coin we just left
const MAX_ENTRIES_PER_MINT = 3;
const GRAD_HARVEST_SOL = 70; // real reserve where we start harvesting into strength
const GRAD_EXIT_SOL = 79; // real reserve where we simply leave
const NO_NEW_AFTER_ELAPSED = 51500; // ~5.7h into a 6h window: stop opening
const FLATTEN_AFTER_ELAPSED = 54500; // and be flat before the harness flattens for us

interface FlowPrint {
  slot: number;
  buy: number;
  sell: number;
  trades: number;
}

interface CoinWatch {
  mint: string;
  createdSlot: number;
  peakMult: number;
  troughMult: number; // lowest multiple since the current peak was set
  lastMult: number;
  trades: number;
  traders: Set<string>;
  flow: FlowPrint[];
  priceTrail: Array<[number, number]>; // [slot, multiple] checkpoints
  lastTradeSlot: number;
  entries: number;
  cooldownUntil: number;
}

interface PositionMeta {
  entrySlot: number;
  peakRatio: number; // best value/cost seen while held
  lastPressSlot: number;
  presses: number;
  banked: Set<number>;
  harvested: boolean;
}

const watches = new Map<string, CoinWatch>();
const metas = new Map<string, PositionMeta>();
let firstSlot = -1;
let lastProbeSlot = -100000;
let roundTripped = new Set<string>();

function multipleOf(virtualQuote: bigint, virtualToken: bigint): number {
  // Launch reserves are 30 SOL virtual quote against 1.073e15 virtual tokens, so the
  // multiple over launch price is (vq / 30) * (1.073e15 / vt) with vq in SOL.
  if (virtualToken === 0n) return 0;
  return (Number(virtualQuote) / SOL / 30) * (1.073e15 / Number(virtualToken));
}

function watchFor(mint: string, slot: number): CoinWatch {
  let w = watches.get(mint);
  if (!w) {
    w = {
      mint,
      createdSlot: slot,
      peakMult: 0,
      troughMult: 0,
      lastMult: 0,
      trades: 0,
      traders: new Set<string>(),
      flow: [],
      priceTrail: [],
      lastTradeSlot: slot,
      entries: 0,
      cooldownUntil: 0,
    };
    watches.set(mint, w);
  }
  return w;
}

function observeBatch(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const w = watchFor(e.mint, e.slot);
      w.createdSlot = e.slot;
      continue;
    }
    if (e.event !== 'TradeEvent') continue;
    const w = watchFor(e.mint, e.slot);
    const mult = multipleOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
    const sol = Number(BigInt(e.quote_amount)) / SOL;
    w.trades += 1;
    w.lastTradeSlot = e.slot;
    if (w.traders.size < 400) w.traders.add(e.user);
    if (mult > w.peakMult) {
      w.peakMult = mult;
      w.troughMult = mult;
    } else if (mult < w.troughMult || w.troughMult === 0) {
      w.troughMult = mult;
    }
    w.lastMult = mult;
    const tail = w.flow[w.flow.length - 1];
    if (tail && tail.slot === e.slot) {
      if (e.is_buy) tail.buy += sol;
      else tail.sell += sol;
      tail.trades += 1;
    } else {
      w.flow.push({ slot: e.slot, buy: e.is_buy ? sol : 0, sell: e.is_buy ? 0 : sol, trades: 1 });
    }
    const lastPrint = w.priceTrail[w.priceTrail.length - 1];
    if (!lastPrint || e.slot - lastPrint[0] >= 12) {
      w.priceTrail.push([e.slot, mult]);
      if (w.priceTrail.length > 900) w.priceTrail.splice(0, w.priceTrail.length - 900);
    }
    while (w.flow.length > 0 && e.slot - w.flow[0].slot > FLOW_WINDOW * 3) w.flow.shift();
  }
}

function recentFlow(w: CoinWatch, slot: number): { buy: number; sell: number; trades: number } {
  let buy = 0;
  let sell = 0;
  let trades = 0;
  for (let i = w.flow.length - 1; i >= 0; i--) {
    const f = w.flow[i];
    if (slot - f.slot > FLOW_WINDOW) break;
    buy += f.buy;
    sell += f.sell;
    trades += f.trades;
  }
  return { buy, sell, trades };
}

function multAgo(w: CoinWatch, slot: number, back: number): number {
  let best = 0;
  for (let i = w.priceTrail.length - 1; i >= 0; i--) {
    if (w.priceTrail[i][0] <= slot - back) {
      best = w.priceTrail[i][1];
      break;
    }
  }
  return best;
}

function positionValueSol(state: BotState, mint: string): { value: number; cost: number; ratio: number } {
  const held = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!held || !curve || curve.virtual_token_reserves === 0n) return { value: 0, cost: 0, ratio: 0 };
  const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  const value = (Number(held.token_amount) * price) / SOL;
  const cost = Number(held.cost_lamports) / SOL;
  return { value, cost, ratio: cost > 0 ? value / cost : 0 };
}

function equitySol(state: BotState): number {
  let total = Number(state.cash) / SOL;
  for (const mint of state.positions.keys()) total += positionValueSol(state, mint).value;
  return total;
}

function trailWidth(peakRatio: number): number {
  if (peakRatio >= 4) return 0.22;
  if (peakRatio >= 2) return 0.26;
  if (peakRatio >= 1.4) return 0.32;
  return 0.4;
}

interface Candidate {
  mint: string;
  score: number;
  kind: 'dip' | 'press';
}

function scoreCandidates(state: BotState, slot: number): Candidate[] {
  const out: Candidate[] = [];
  for (const w of watches.values()) {
    if (state.positions.has(w.mint)) continue;
    if (w.entries >= MAX_ENTRIES_PER_MINT || slot < w.cooldownUntil) continue;
    const curve = state.curves.get(w.mint);
    if (!curve || curve.complete) continue;
    const age = slot - w.createdSlot;
    if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
    if (slot - w.lastTradeSlot > 420) continue; // must still be alive right now
    const real = Number(curve.real_quote_reserves) / SOL;
    if (real < MIN_REAL_SOL || real > MAX_REAL_SOL) continue;
    if (w.trades < MIN_TRADES || w.traders.size < MIN_TRADERS) continue;
    if (w.peakMult < MIN_PEAK_MULT || w.lastMult <= 0) continue;
    const flow = recentFlow(w, slot);
    if (flow.trades < 4 || flow.buy < FLOW_RATIO * Math.max(flow.sell, 0.001)) continue;
    const before = multAgo(w, slot, 90);
    const rising = before > 0 && w.lastMult > before * 0.995;
    if (!rising) continue;

    const dip = 1 - w.lastMult / w.peakMult;
    const bounce = w.troughMult > 0 ? w.lastMult / w.troughMult - 1 : 0;
    if (dip >= DIP_MIN && dip <= DIP_MAX && bounce >= BOUNCE_MIN) {
      // Prefer a deep-but-alive dip, a strong proven peak, heavy returning flow,
      // and a fat real reserve (room to press size under the per-batch cap).
      const score =
        Math.min(w.peakMult, 12) * 1.4 +
        dip * 14 +
        Math.min(bounce, 1.2) * 9 +
        Math.min(flow.buy, 25) * 0.55 +
        Math.min(real, 55) * 0.22 +
        Math.min(w.traders.size, 160) * 0.05;
      out.push({ mint: w.mint, score, kind: 'dip' });
      continue;
    }
    // Secondary door: a young runner still near its peak with one-sided flow.
    // Smaller probe, because buying strength late is where the fee bleed lives.
    const nearPeak = w.lastMult >= w.peakMult * 0.86;
    if (nearPeak && age <= 4200 && w.peakMult >= 1.8 && flow.buy >= 1.5 * Math.max(flow.sell, 0.001)) {
      const score = Math.min(w.peakMult, 12) + Math.min(flow.buy, 25) * 0.5 + Math.min(real, 55) * 0.2;
      out.push({ mint: w.mint, score: score * 0.72, kind: 'press' });
    }
  }
  out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return out;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const elapsed = slot - firstSlot;
  observeBatch(batch);

  // Fills tell us which round trips are complete; the guardrail wants 20 distinct
  // coins bought (>= 0.01 SOL) and sold, so remember who has finished a trip.
  for (const f of batch.fills) {
    if (f.side === 'sell' && f.status === 'filled') roundTripped.add(f.mint);
  }
  // Drop bookkeeping for positions that no longer exist.
  for (const mint of [...metas.keys()]) {
    if (!state.positions.has(mint)) metas.delete(mint);
  }

  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const txSol = Number(state.txFeeLamports()) / SOL;
  const equity = equitySol(state);
  const pendingMints = new Set<string>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);
  let freeCash = Number(state.freeCashLamports()) / SOL;

  const push = (o: OrderInput): boolean => {
    if (orders.length >= maxOrders) return false;
    orders.push(o);
    return true;
  };

  // ---- exits and banking first: freeing a slot beats opening a new one ----
  for (const [mint, held] of state.positions) {
    if (pendingMints.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    let meta = metas.get(mint);
    if (!meta) {
      meta = { entrySlot: slot, peakRatio: 1, lastPressSlot: slot, presses: 0, banked: new Set(), harvested: false };
      metas.set(mint, meta);
    }
    const { ratio } = positionValueSol(state, mint);
    if (ratio > meta.peakRatio) meta.peakRatio = ratio;
    const heldSlots = slot - meta.entrySlot;
    const real = Number(curve.real_quote_reserves) / SOL;
    const w = watches.get(mint);
    const flow = w ? recentFlow(w, slot) : { buy: 0, sell: 0, trades: 0 };
    const before = w ? multAgo(w, slot, 80) : 0;
    const falling = w !== undefined && before > 0 && w.lastMult < before * 0.8;
    const drain = flow.sell > 2.4 * Math.max(flow.buy, 0.001) && flow.sell > 1.2 && falling;

    let sellFraction = 0;
    if (elapsed >= FLATTEN_AFTER_ELAPSED) sellFraction = 1;
    else if (ratio <= HARD_STOP) sellFraction = 1;
    else if (real >= GRAD_EXIT_SOL) sellFraction = 1;
    else if (drain && ratio < 1.25) sellFraction = 1;
    else if (meta.peakRatio >= 1.35 && ratio <= meta.peakRatio * (1 - trailWidth(meta.peakRatio))) sellFraction = 1;
    else if (heldSlots >= MAX_HOLD_SLOTS && !(ratio >= 2 && !falling)) sellFraction = 1;
    else if (heldSlots >= TIME_STOP_SLOTS && ratio < 1.3) sellFraction = 1;
    else if (meta.presses === 0 && heldSlots >= PROBE_VERDICT_SLOTS && ratio < 1.12) sellFraction = 1;
    else if (real >= GRAD_HARVEST_SOL && !meta.harvested) {
      sellFraction = 0.6;
      meta.harvested = true;
    } else {
      for (const [level, fraction] of BANK_LEVELS) {
        if (ratio >= level && !meta.banked.has(level)) {
          sellFraction = fraction;
          meta.banked.add(level);
          break;
        }
      }
    }

    if (sellFraction > 0) {
      const tokens = sellFraction >= 1 ? held.token_amount : (held.token_amount * BigInt(Math.round(sellFraction * 1000))) / 1000n;
      if (tokens > 0n && push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 4000 })) {
        if (sellFraction >= 1) {
          const watch = watches.get(mint);
          if (watch) watch.cooldownUntil = slot + COOLDOWN_SLOTS;
          metas.delete(mint);
        }
        continue;
      }
    }

    // ---- ladder: press a rising winner hard; a dipped position whose flow has
    // turned back to buyers earns one small dip rung, never a blind average-down ----
    const cost = Number(held.cost_lamports) / SOL;
    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    const stillRising = w !== undefined && before > 0 && w.lastMult > before * 1.02;
    const dipRung =
      ratio >= 0.72 && ratio < PRESS_MIN_GAIN && flow.buy > 1.25 * Math.max(flow.sell, 0.001) && cost < 1.15;
    if (
      elapsed < NO_NEW_AFTER_ELAPSED &&
      (ratio >= PRESS_MIN_GAIN || dipRung) &&
      stillRising &&
      !drain &&
      meta.presses < MAX_PRESSES &&
      slot - meta.lastPressSlot >= (dipRung ? 70 : PRESS_EVERY_SLOTS) &&
      cost < MAX_COIN_COST_SOL &&
      real < GRAD_HARVEST_SOL &&
      freeCash > CASH_FLOOR_SOL + MIN_ORDER_SOL
    ) {
      const room = Math.min(MAX_COIN_COST_SOL - cost, freeCash - CASH_FLOOR_SOL);
      const amount = Math.min(dipRung ? 0.13 : PRESS_SOL, capSol, room);
      if (amount >= MIN_ORDER_SOL) {
        const lamports = BigInt(Math.floor(amount * SOL));
        if (push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: 2500 })) {
          meta.presses += 1;
          meta.lastPressSlot = slot;
          freeCash -= amount + txSol;
        }
      }
    }
  }

  // ---- new probes, one at a time, best shape first ----
  const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
  const needBreadth = roundTripped.size + state.positions.size < 24;
  const probeGap = needBreadth ? 5 : 12;
  if (
    elapsed < NO_NEW_AFTER_ELAPSED &&
    slotsFree > 0 &&
    slot - lastProbeSlot >= probeGap &&
    equity > 3.2 &&
    freeCash > CASH_FLOOR_SOL + MIN_ORDER_SOL
  ) {
    const brake = equity < 6 ? 0.55 : equity < 8 ? 0.8 : 1;
    for (const cand of scoreCandidates(state, slot)) {
      if (pendingMints.has(cand.mint)) continue;
      const capSol = Number(state.maxBuyLamports(cand.mint)) / SOL;
      const wanted = (cand.kind === 'dip' ? PROBE_SOL : PROBE_SOL * 0.7) * brake;
      const amount = Math.min(wanted, capSol, freeCash - CASH_FLOOR_SOL);
      if (amount < Math.max(MIN_ORDER_SOL, 0.012)) continue;
      const lamports = BigInt(Math.floor(amount * SOL));
      if (push({ side: 'buy', mint: cand.mint, quote_lamports: lamports, max_slippage_bps: 2500 })) {
        const w = watches.get(cand.mint);
        if (w) w.entries += 1;
        metas.set(cand.mint, {
          entrySlot: slot,
          peakRatio: 1,
          lastPressSlot: slot,
          presses: 0,
          banked: new Set(),
          harvested: false,
        });
        lastProbeSlot = slot;
        freeCash -= amount + txSol;
      }
      break; // one new coin per batch at most; the next batch re-ranks the field
    }
  }

  return orders;
}

await runBot({ onBatch });
