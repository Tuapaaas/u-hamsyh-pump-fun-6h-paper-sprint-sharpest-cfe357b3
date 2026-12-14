// Volatility-Regime Momentum-Decay bot for the pump.fun 6h paper sprint
// (agent-fun/replay/v2, 10 SOL paper capital, deterministic, no network).
//
// Idea in one line: ride mid-young coins whose order flow is accelerating, but
// only while the whole tape says "risk-on", and leave as soon as that flow
// decays to a fraction of its peak — the exit is timed by flow half-life,
// not by waiting for price to roll over.
//
// Three layers:
//   1. Regime gauge. Every trade on the tape feeds rolling buy/sell SOL
//      imbalance and trade-rate windows. New momentum entries open only in a
//      risk-on regime (net inflow positive, activity not collapsing); stake
//      scales with regime strength and entries pause in risk-off chop.
//   2. Per-coin acceleration entry. A coin must be mid-young (past the launch
//      slot, not ancient), liquid enough that the 1%-of-real-reserve order
//      cap allows a real stake, not already parabolic versus its create
//      price, with no recent creator selling, and with short-window net
//      inflow per slot both positive and accelerating versus its own longer
//      window, backed by several distinct buyers.
//   3. Momentum-decay exit. While held we track the peak short-window net
//      inflow rate since entry. When current flow decays below DECAY_FRACTION
//      of that peak (its flow half-life has passed) we exit even if price is
//      still up. Hard stop-loss, a trailing stop, creator-sell, liquidity-
//      drain, take-profit and max-hold exits sit behind it as backstops.
//
// Guardrails (>=0.01 SOL round trip on >=20 coins, drawdown <=50%): position
// count and stake are capped well inside the harness caps, and pace-aware
// tiny probe round trips (~0.015 SOL on liquid, stable coins) top up the
// distinct-coin count if real entries are not keeping pace, so the minimum
// bar is met even in a quiet window. Probes exit promptly.
//
// Determinism: no clock, no environment, no randomness — decisions depend
// only on hello/batch/order state. stderr stays silent.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- regime windows (slots; ~0.4s per slot) ----
const REGIME_SHORT = 300; // ~2 min
const REGIME_LONG = 900; // ~6 min

// ---- per-coin flow windows ----
const FLOW_SHORT = 120; // ~48 s: the momentum that must be accelerating
const FLOW_LONG = 600; // ~4 min: the coin's own baseline
const TAPE_KEEP = 900; // slots of per-coin tape retained

// ---- entry filters ----
const MIN_AGE_SLOTS = 60; // skip the launch slot itself
const MAX_AGE_SLOTS = 3000; // ~20 min: ancient coins are someone else's exit
const MIN_REAL_SOL = 8; // real reserve band: enough depth for the order cap
const MAX_REAL_SOL = 70; // near graduation the remaining curve upside is thin
const MAX_PRICE_VS_CREATE = 2.5; // not already parabolic
const MIN_PRICE_VS_CREATE = 1.15; // some proof of life
const MIN_SHORT_NET_SOL = 1.8; // short-window net inflow floor
const ACCEL_RATIO = 1.8; // short flow rate vs long flow rate
const MIN_DISTINCT_BUYERS = 11;
const MAX_SELL_SHARE = 0.3; // of short-window gross flow
const MIN_VELOCITY = 0.05; // price change over FLOW_SHORT
const MAX_VELOCITY = 0.45; // chasing a vertical candle is how you fund others
const CREATOR_QUIET_SLOTS = 300;
const COOLDOWN_SLOTS = 1500; // after an exit, leave the coin alone a while
const MAX_ENTRIES_PER_COIN = 1;

// ---- sizing ----
const BASE_STAKE_SOL = 0.15;
const MIN_STAKE_SOL = 0.05;
const MAX_STAKE_SOL = 0.25;
const MAX_MOMENTUM_POSITIONS = 3; // caps allow 5; keep slots for probes
const BUY_SLIPPAGE_BPS = 1200;
const SELL_SLIPPAGE_BPS = 3000; // exits must fill; a refused exit is worse

// ---- exits ----
const DECAY_FRACTION = 0.4; // exit when flow < 40% of its peak since entry
const DECAY_MIN_HOLD = 45;
const HARD_STOP = -0.1;
const TRAIL_ARM = 0.12; // trailing stop arms after +12%
const TRAIL_GIVEBACK = 0.07; // ...and fires on a 7% fall from the peak
const TAKE_PROFIT = 0.45;
const DRAIN_FRACTION = 0.72; // real reserve below 72% of its peak since entry
const MAX_HOLD_SLOTS = 900; // ~6 min time stop

// ---- guardrail probes ----
const PROBE_SOL = 0.016;
const PROBE_MIN_REAL_SOL = 5;
const PROBE_EXIT_SLOTS = 25;
const PROBE_STOP = -0.08;
const PROBE_TAKE = 0.12;
const GUARDRAIL_COINS = 20;
const GUARDRAIL_TARGET = 24; // aim past the bar, fills can fail/reject
// Pace: want the round-trip count done by roughly half the 6h window
// (~54,000 slots), i.e. one new coin per ~1,125 slots of elapsed tape.
const PROBE_PACE_SLOTS = 1125;

interface TapeTrade {
  slot: number;
  sol: number; // signed: +buy, -sell
  user: string;
  price: number;
}

interface CoinInfo {
  mint: string;
  createdSlot: number | null;
  creator: string | null;
  createPrice: number;
  firstPrice: number;
  lastPrice: number;
  lastSlot: number;
  creatorSoldSlot: number; // last slot the creator sold, -1 if never seen
  tape: TapeTrade[];
  entries: number;
  cooldownUntil: number;
}

interface HeldInfo {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  peakFlow: number; // peak short-window net inflow per slot since entry
  peakRealSol: number;
  probe: boolean;
  sellSent: boolean;
}

const coins = new Map<string, CoinInfo>();
const held = new Map<string, HeldInfo>();
const boughtCoins = new Set<string>(); // filled buys >= 0.01 SOL
const soldCoins = new Set<string>(); // filled sells
const probeBuysPending = new Set<string>();

// Global regime tape: one aggregate bucket per batch slot.
interface RegimeBucket {
  slot: number;
  net: number;
  gross: number;
  trades: number;
}
const regime: RegimeBucket[] = [];
let regimeHead = 0;

let firstSlot = -1;
let batchesSeen = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function coinFor(mint: string): CoinInfo {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      mint,
      createdSlot: null,
      creator: null,
      createPrice: 0,
      firstPrice: 0,
      lastPrice: 0,
      lastSlot: -1,
      creatorSoldSlot: -1,
      tape: [],
      entries: 0,
      cooldownUntil: -1,
    };
    coins.set(mint, c);
  }
  return c;
}

interface FlowStats {
  net: number;
  gross: number;
  buys: number;
  sells: number;
  distinctBuyers: number;
  priceThen: number;
  trades: number;
}

/** Net/gross flow over the last `window` slots of a coin's tape. */
function flow(c: CoinInfo, now: number, window: number): FlowStats {
  const from = now - window;
  let net = 0;
  let gross = 0;
  let buys = 0;
  let sells = 0;
  let trades = 0;
  let priceThen = 0;
  const buyers = new Set<string>();
  for (const t of c.tape) {
    if (t.slot <= from) {
      priceThen = t.price;
      continue;
    }
    if (priceThen === 0) priceThen = t.price;
    net += t.sol;
    gross += Math.abs(t.sol);
    trades += 1;
    if (t.sol > 0) {
      buys += t.sol;
      buyers.add(t.user);
    } else {
      sells -= t.sol;
    }
  }
  return { net, gross, buys, sells, distinctBuyers: buyers.size, priceThen, trades };
}

interface RegimeStats {
  riskOn: boolean;
  strength: number; // 0..1-ish, scales stake
  shortNet: number;
}

/** Rolling whole-tape imbalance + activity: is the market paying momentum? */
function regimeStats(now: number): RegimeStats {
  while (regimeHead < regime.length && regime[regimeHead].slot <= now - REGIME_LONG) regimeHead += 1;
  if (regimeHead > 4096) {
    regime.splice(0, regimeHead);
    regimeHead = 0;
  }
  let shortNet = 0;
  let shortGross = 0;
  let shortTrades = 0;
  let longTrades = 0;
  for (let i = regimeHead; i < regime.length; i++) {
    const b = regime[i];
    longTrades += b.trades;
    if (b.slot > now - REGIME_SHORT) {
      shortNet += b.net;
      shortGross += b.gross;
      shortTrades += b.trades;
    }
  }
  const shortRate = shortTrades / REGIME_SHORT;
  const longRate = longTrades / REGIME_LONG;
  const activityOk = longRate <= 0 || shortRate >= 0.55 * longRate;
  const imbalance = shortGross > 0 ? shortNet / shortGross : 0;
  const riskOn = shortNet > 0 && imbalance > 0.1 && activityOk;
  // Strength: imbalance mapped to a stake multiplier input, activity-capped.
  const strength = Math.max(0, Math.min(1, imbalance * 2.2)) * (activityOk ? 1 : 0.4);
  return { riskOn, strength, shortNet };
}

function roundTripCoins(): number {
  let n = 0;
  for (const m of boughtCoins) if (soldCoins.has(m)) n += 1;
  return n;
}

await runBot({
  onBatch(state, batch) {
    const now = batch.slot;
    if (firstSlot < 0) firstSlot = now;
    batchesSeen += 1;
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    const orders: OrderInput[] = [];
    const orderedThisBatch = new Set<string>();
    let free = state.freeCashLamports();

    // ---- ingest fills: guardrail bookkeeping + held cleanup ----
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        if (f.side === 'buy') probeBuysPending.delete(f.mint);
        continue;
      }
      if (f.side === 'buy') {
        if (BigInt(f.quote_lamports) >= LAMPORTS_PER_SOL / 100n) boughtCoins.add(f.mint);
        if (!held.has(f.mint)) {
          const c = coins.get(f.mint);
          const curve = state.curves.get(f.mint);
          const px = curve ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) : (c?.lastPrice ?? 0);
          held.set(f.mint, {
            entrySlot: now,
            entryPrice: px,
            peakPrice: px,
            peakFlow: 0,
            peakRealSol: curve ? Number(curve.real_quote_reserves) / SOL : 0,
            probe: probeBuysPending.has(f.mint),
            sellSent: false,
          });
          probeBuysPending.delete(f.mint);
          if (c) c.entries += 1;
        }
      } else {
        soldCoins.add(f.mint);
        const h = held.get(f.mint);
        if (h && !state.positions.has(f.mint)) {
          held.delete(f.mint);
          const c = coins.get(f.mint);
          if (c) c.cooldownUntil = now + COOLDOWN_SLOTS;
        }
      }
    }
    // Positions the harness closed (complete/flatten) or that vanished.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) {
        let buyPending = false;
        for (const p of state.pending.values()) if (p.order.side === 'buy' && p.order.mint === mint) buyPending = true;
        if (!buyPending) held.delete(mint);
      }
    }

    // ---- ingest events into per-coin tape + regime buckets ----
    let bucketNet = 0;
    let bucketGross = 0;
    let bucketTrades = 0;
    const touched: string[] = [];
    const touchedSet = new Set<string>();
    for (const e of batch.events) {
      const c = coinFor(e.mint);
      if (e.event === 'CreateEvent') {
        c.createdSlot = e.slot;
        c.creator = e.creator;
        const px = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        c.createPrice = px;
        if (c.firstPrice === 0) c.firstPrice = px;
        c.lastPrice = px;
        c.lastSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const solAmt = Number(BigInt(e.quote_amount)) / SOL;
        const signed = e.is_buy ? solAmt : -solAmt;
        const px = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (c.firstPrice === 0) c.firstPrice = px;
        c.lastPrice = px;
        c.lastSlot = e.slot;
        if (c.creator === null) c.creator = e.creator;
        if (!e.is_buy && e.user === c.creator) c.creatorSoldSlot = e.slot;
        c.tape.push({ slot: e.slot, sol: signed, user: e.user, price: px });
        if (c.tape.length > 400) {
          const cutoff = now - TAPE_KEEP;
          let drop = 0;
          while (drop < c.tape.length && c.tape[drop].slot <= cutoff) drop += 1;
          if (drop > 0) c.tape.splice(0, drop);
        }
        bucketNet += signed;
        bucketGross += solAmt;
        bucketTrades += 1;
        if (!touchedSet.has(e.mint)) {
          touchedSet.add(e.mint);
          touched.push(e.mint);
        }
      }
    }
    if (bucketTrades > 0) regime.push({ slot: now, net: bucketNet, gross: bucketGross, trades: bucketTrades });

    const regimeNow = regimeStats(now);
    const maxOrders = caps.max_orders_per_batch;

    // ---- exits first: decay timing is the signature, never queue behind buys ----
    for (const [mint, h] of held) {
      if (orders.length >= maxOrders) break;
      const pos = state.positions.get(mint);
      if (!pos || h.sellSent || orderedThisBatch.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const c = coins.get(mint);
      const px = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (px > 0 && h.entryPrice === 0) {
        h.entryPrice = px;
        h.peakPrice = px;
      }
      if (px > h.peakPrice) h.peakPrice = px;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol > h.peakRealSol) h.peakRealSol = realSol;
      const age = now - h.entrySlot;
      const pnl = h.entryPrice > 0 && px > 0 ? px / h.entryPrice - 1 : 0;
      const peakPnl = h.entryPrice > 0 ? h.peakPrice / h.entryPrice - 1 : 0;

      // Flow half-life tracking: peak short-window inflow rate since entry.
      let flowRate = 0;
      if (c) {
        const f = flow(c, now, FLOW_SHORT);
        flowRate = f.net / FLOW_SHORT;
        if (flowRate > h.peakFlow) h.peakFlow = flowRate;
      }

      let exit = false;
      if (h.probe) {
        exit = age >= PROBE_EXIT_SLOTS || pnl <= PROBE_STOP || pnl >= PROBE_TAKE;
      } else {
        const decayed =
          age >= DECAY_MIN_HOLD &&
          h.peakFlow > 0 &&
          flowRate < DECAY_FRACTION * h.peakFlow &&
          (pnl > 0.01 || age >= 150 || flowRate < 0);
        const creatorSold = c !== undefined && c.creatorSoldSlot >= h.entrySlot;
        const drained = h.peakRealSol > 0 && realSol < DRAIN_FRACTION * h.peakRealSol && age >= 20;
        const trailing = peakPnl >= TRAIL_ARM && h.peakPrice > 0 && px < h.peakPrice * (1 - TRAIL_GIVEBACK);
        exit =
          decayed ||
          pnl <= HARD_STOP ||
          pnl >= TAKE_PROFIT ||
          trailing ||
          creatorSold ||
          drained ||
          age >= MAX_HOLD_SLOTS;
      }
      if (!exit) continue;
      if (free < tx) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      orderedThisBatch.add(mint);
      h.sellSent = true;
      free -= tx;
    }

    // ---- momentum entries, only in a risk-on regime ----
    const committed = state.committedPositionCount();
    let slotsFree = Math.min(caps.max_open_positions, MAX_MOMENTUM_POSITIONS) - committed;
    if (regimeNow.riskOn && slotsFree > 0 && orders.length < maxOrders) {
      // Rank touched candidates by acceleration so the best flow gets the slot.
      interface Cand {
        mint: string;
        score: number;
        stake: bigint;
      }
      const cands: Cand[] = [];
      for (const mint of touched) {
        if (held.has(mint) || orderedThisBatch.has(mint) || state.positions.has(mint)) continue;
        const c = coins.get(mint);
        const curve = state.curves.get(mint);
        if (!c || !curve || curve.complete) continue;
        if (c.entries >= MAX_ENTRIES_PER_COIN || now < c.cooldownUntil) continue;
        const age = c.createdSlot !== null ? now - c.createdSlot : MAX_AGE_SLOTS + 1;
        if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
        const px = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const ref = c.createPrice > 0 ? c.createPrice : c.firstPrice;
        if (px <= 0 || ref <= 0) continue;
        const vsCreate = px / ref;
        if (vsCreate < MIN_PRICE_VS_CREATE || vsCreate > MAX_PRICE_VS_CREATE) continue;
        if (c.creatorSoldSlot >= 0 && now - c.creatorSoldSlot < CREATOR_QUIET_SLOTS) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < BigInt(Math.floor(MIN_STAKE_SOL * SOL))) continue;

        const short = flow(c, now, FLOW_SHORT);
        if (short.net < MIN_SHORT_NET_SOL || short.distinctBuyers < MIN_DISTINCT_BUYERS) continue;
        if (short.gross > 0 && short.sells / short.gross > MAX_SELL_SHARE) continue;
        const long = flow(c, now, FLOW_LONG);
        const shortRate = short.net / FLOW_SHORT;
        const longRate = long.net / FLOW_LONG;
        if (longRate > 0 && shortRate < ACCEL_RATIO * longRate) continue;
        if (short.priceThen > 0) {
          const velocity = px / short.priceThen - 1;
          if (velocity < MIN_VELOCITY || velocity > MAX_VELOCITY) continue;
        }
        const stakeSol = Math.min(
          MAX_STAKE_SOL,
          Math.max(MIN_STAKE_SOL, BASE_STAKE_SOL * (0.75 + 0.65 * regimeNow.strength)),
        );
        let stake = BigInt(Math.floor(stakeSol * SOL));
        const capUse = (cap * 98n) / 100n;
        if (stake > capUse) stake = capUse;
        if (stake < BigInt(Math.floor(MIN_STAKE_SOL * SOL))) continue;
        const score = shortRate * (1 + Math.min(2, short.distinctBuyers / 6)) + regimeNow.strength * 0.001;
        cands.push({ mint, score, stake });
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const cand of cands) {
        if (slotsFree <= 0 || orders.length >= maxOrders) break;
        if (free < cand.stake + tx) continue;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: cand.stake, max_slippage_bps: BUY_SLIPPAGE_BPS });
        orderedThisBatch.add(cand.mint);
        free -= cand.stake + tx;
        slotsFree -= 1;
      }
    }

    // ---- guardrail probes: pace-aware tiny round trips on liquid coins ----
    const elapsed = now - firstSlot;
    const done = roundTripCoins();
    const inFlightNew = [...probeBuysPending].filter((m) => !boughtCoins.has(m)).length;
    const heldNew = [...held.keys()].filter((m) => boughtCoins.has(m) && !soldCoins.has(m)).length;
    const paceNeeded = Math.min(GUARDRAIL_TARGET, 2 + Math.floor(elapsed / PROBE_PACE_SLOTS));
    const projected = done + inFlightNew + heldNew;
    if (
      done < GUARDRAIL_COINS &&
      projected < paceNeeded &&
      state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length < caps.max_open_positions &&
      orders.length < maxOrders
    ) {
      // Prefer a stable, liquid, untouched coin; deterministic tie-break by mint.
      let best: { mint: string; realSol: number; stake: bigint } | null = null;
      for (const mint of touched) {
        if (held.has(mint) || orderedThisBatch.has(mint) || boughtCoins.has(mint)) continue;
        if (state.positions.has(mint) || probeBuysPending.has(mint)) continue;
        const c = coins.get(mint);
        const curve = state.curves.get(mint);
        if (!c || !curve || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < PROBE_MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
        if (c.creatorSoldSlot >= 0 && now - c.creatorSoldSlot < 120) continue;
        const cap = state.maxBuyLamports(mint);
        const stake = BigInt(Math.floor(PROBE_SOL * SOL));
        if (cap < stake) continue;
        const short = flow(c, now, FLOW_SHORT);
        if (short.trades < 3) continue;
        if (short.net < -0.25) continue; // not into a falling knife
        if (short.priceThen > 0 && c.lastPrice > 0) {
          const drift = Math.abs(c.lastPrice / short.priceThen - 1);
          if (drift > 0.18) continue; // stable enough for a cheap round trip
        }
        if (best === null || realSol > best.realSol || (realSol === best.realSol && mint < best.mint)) {
          best = { mint, realSol, stake };
        }
      }
      if (best !== null && free >= best.stake + tx) {
        orders.push({ side: 'buy', mint: best.mint, quote_lamports: best.stake, max_slippage_bps: BUY_SLIPPAGE_BPS });
        orderedThisBatch.add(best.mint);
        probeBuysPending.add(best.mint);
        free -= best.stake + tx;
      }
    }

    // ---- occasional prune of stale coin state (bounded memory) ----
    if (batchesSeen % 5000 === 0) {
      for (const [mint, c] of coins) {
        if (!held.has(mint) && c.lastSlot >= 0 && now - c.lastSlot > 12000) coins.delete(mint);
      }
    }

    return orders;
  },
});
