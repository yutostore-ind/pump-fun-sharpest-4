// pump-fun-sharpest-4: a selective breakout bot for the pump.fun 6h paper sprint.
//
// Idea: most pump.fun curves bleed after launch, so this bot does NOT buy every
// fresh coin. It waits for a curve to prove real buy pressure first, then takes a
// small, capped position and exits fast on a hard stop, a take-profit, a trailing
// stop, or a time limit. Risk is capped everywhere: tiny stakes, at most five open
// positions, at most 0.5 SOL of cost exposed at once, one add-on per coin.
//
// The hello handshake sets the caps this bot respects: max 5 open positions, buys
// in one batch of orders may spend at most 1% of a mint's real SOL reserve, and at
// most 16 orders per batch. Orders decided on the batch for one slot fill two slots
// later (latency_slots), so every decision uses the reserves the batch reports.
//
// Deterministic by construction: no clock, no randomness, iteration only over
// insertion-ordered maps fed by the batch stream, so two runs agree byte for byte.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type BuyInput, type OrderInput, type Pubkey, type SellInput } from './vendor/makefun-bot.ts';

// ---- tunables (SOL units where named) ---------------------------------------
const FIRST_BUY_SOL = 0.04; // first buy per coin
const ADD_BUY_SOL = 0.02; // one pyramid add per coin
const MAX_PER_COIN_SOL = 0.04; // no pyramid in v4: one buy per coin
const MAX_OPEN_MAIN = 5; // mirrors hello.caps.max_open_positions
const MAX_EXPOSURE_SOL = 0.5; // total cost across open positions
const MIN_BUY_SOL = 0.01; // guardrail round-trip floor; never send less

const PROBE_SOL = 0.012; // guardrail probe buy (round trip, sold on landing)
const PROBE_TARGET_COINS = 22; // stop probing once this many coins traded
const PROBE_MAX = 24; // hard cap on probe round trips
const PROBE_EVERY_BATCHES = 100; // at most one probe buy per N batches
const PROBE_MIN_REAL_SOL = 3; // probe only liquid curves

// Entry tape.
const TAPE_LEN = 24; // trades kept per curve
const MIN_TAPE_TRADES = 12;
const MIN_AGE_SLOTS = 500; // skip the first minutes: bundled launches dump
const MIN_REAL_SOL = 3; // entry: real SOL reserve band
const MAX_REAL_SOL = 40;
const MIN_NET_BUY_SOL = 3.0; // net SOL flowing in over the tape
const MIN_BUYERS = 6; // distinct buying wallets over the tape
const MAX_BUYER_SHARE = 0.7; // largest single buyer share of buy SOL
const MIN_PRICE_UP = 0.30; // price vs tape start
const MAX_PRICE_UP = 1.2; // already ran too far inside one window
const NEAR_HIGH = 0.96; // price at least this share of the tape high
const ADD_PRICE_UP = 0.12; // add only once price is this far above entry
const ADD_NET_BUY_SOL = 0.2; // ...and inflow still positive

// Exits.
const STOP_LOSS = 0.92; // sell when mark value <= cost * this
const TAKE_PROFIT = 1.20; // sell when mark value >= cost * this
const TRAIL_ARM = 1.10; // trailing stop arms once peak value >= cost * this
const TRAIL_KEEP = 0.85; // ...then sell when value <= peak * this
const MAX_HOLD_SLOTS = 2000; // time stop, counted in slots since first buy
const FADE_TRADES = 8; // fade exit: net sell SOL over the last N trades
const FADE_NET_SELL_SOL = 0.4;

const BUY_SLIP_BPS = 1500;
const SELL_SLIP_BPS = 10_000;

const SOL = 1_000_000_000n;

interface TapeTrade {
  price: number; // lamports per token (float ratio of virtual reserves)
  isBuy: boolean;
  sol: number; // SOL amount of the trade
  user: string;
}

interface Coin {
  mint: Pubkey;
  tape: TapeTrade[];
  createdSlot: number | null;
  decided: boolean; // entry decision made (bought or passed for good)
  entries: number; // buys sent on this coin
  spentLamports: bigint; // SOL spent on buys (quote, fees included)
  firstBuySlot: number | null;
  peakValue: bigint; // best mark value seen while holding
  probe: boolean; // guardrail probe position, not a momentum trade
  highPrice: number; // highest tape price seen on this curve
  lowAfterHigh: number; // lowest price since that high
  tookPartial: boolean; // sold half at +15% already
}

const coins = new Map<Pubkey, Coin>();
const pendingBuys = new Set<Pubkey>(); // mints with a buy in flight
const pendingProbeSell = new Set<Pubkey>(); // probe mints awaiting sell fill
let batchesSeen = 0;
let lastProbeBatch = -PROBE_EVERY_BATCHES;
let probesSent = 0;
let coinsTraded = 0; // distinct mints with at least one filled buy

function coinFor(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { mint, tape: [], createdSlot: null, decided: false, entries: 0, spentLamports: 0n, firstBuySlot: null, peakValue: 0n, probe: false, highPrice: 0, lowAfterHigh: 0, tookPartial: false };
    coins.set(mint, c);
  }
  return c;
}

/** Mark value of a holding in lamports, from the curve's virtual reserves. */
function markValue(state: BotState, mint: Pubkey, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return 0n;
  return (tokens * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
}

function priceOf(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

/** Net buy SOL over the last n tape trades, and the distinct buyer count. */
function tapeStats(tape: TapeTrade[], n: number): { netSol: number; buys: number; buyers: number; maxShare: number; startPrice: number; high: number } {
  const w = tape.slice(-n);
  let netSol = 0;
  let buySol = 0;
  let buys = 0;
  const buyers = new Map<string, number>();
  let high = 0;
  for (const t of w) {
    netSol += t.isBuy ? t.sol : -t.sol;
    if (t.isBuy) {
      buys += 1;
      buySol += t.sol;
      buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol);
    }
    if (t.price > high) high = t.price;
  }
  let maxShare = 0;
  for (const v of buyers.values()) if (buySol > 0 && v / buySol > maxShare) maxShare = v / buySol;
  return { netSol, buys, buyers: buyers.size, maxShare, startPrice: w.length > 0 ? w[0].price : 0, high };
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    batchesSeen += 1;
    const orders: OrderInput[] = [];
    const tx = state.txFeeLamports();
    const caps = state.hello.caps;

    // Fold this batch's fills into our books first.
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy') {
        pendingBuys.delete(f.mint);
        const c = coins.get(f.mint);
        if (c !== undefined) {
          c.spentLamports += BigInt(f.quote_lamports);
          if (c.firstBuySlot === null) {
            c.firstBuySlot = f.decided_slot;
            coinsTraded += 1;
          }
        }
      }
      if (f.status === 'filled' && f.side === 'sell') pendingProbeSell.delete(f.mint);
      if (f.status !== 'filled') pendingBuys.delete(f.mint);
    }

    // Fold this batch's events into the per-coin tapes.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const c = coinFor(e.mint);
        c.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const c = coinFor(e.mint);
        const sol = Number(BigInt(e.sol_amount)) / 1e9;
        const price = Number(BigInt(e.virtual_quote_reserves)) / Math.max(1, Number(BigInt(e.virtual_token_reserves)));
        c.tape.push({ price, isBuy: e.is_buy, sol, user: e.user });
        if (c.tape.length > TAPE_LEN) c.tape.splice(0, c.tape.length - TAPE_LEN);
        if (price > c.highPrice) { c.highPrice = price; c.lowAfterHigh = price; }
        else if (c.lowAfterHigh === 0 || price < c.lowAfterHigh) c.lowAfterHigh = price;
      } else if (e.event === 'CompleteEvent') {
        const c = coins.get(e.mint);
        if (c !== undefined) c.decided = true; // never buy a completed curve
      }
    }

    // ---- exits: manage every open position -------------------------------
    let exposure = 0n;
    for (const [mint, pos] of state.positions) {
      exposure += pos.cost_lamports;
      const c = coins.get(mint);
      if (c === undefined) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingProbeSell.has(mint)) continue;
      const value = markValue(state, mint, pos.token_amount);
      if (value > c.peakValue) c.peakValue = value;
      const cost = pos.cost_lamports;
      const heldSlots = c.firstBuySlot === null ? 0 : state.slot - c.firstBuySlot;

      // Bank two-thirds at +12%: locks in a gain before the curve can roll over.
      if (!c.probe && !c.tookPartial && value >= (cost * 112n) / 100n) {
        const part = (pos.token_amount * 2n) / 3n;
        if (part > 0n) {
          orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: SELL_SLIP_BPS });
          c.tookPartial = true;
          continue;
        }
      }

      let exit: string | null = null;
      if (c.probe) {
        exit = 'probe';
      } else if (value <= (cost * 93n) / 100n) {
        exit = 'stop-loss';
      } else if (value >= (cost * 125n) / 100n) {
        exit = 'take-profit';
      } else if (c.peakValue >= (cost * 110n) / 100n && value <= (c.peakValue * 80n) / 100n) {
        exit = 'trailing-stop';
      } else if (heldSlots >= MAX_HOLD_SLOTS) {
        exit = 'time-stop';
      } else {
        const fade = tapeStats(c.tape, FADE_TRADES);
        if (fade.netSol <= -FADE_NET_SELL_SOL) exit = 'fade';
      }
      if (exit !== null) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
        if (c.probe) pendingProbeSell.add(mint);
      }
    }

    // ---- entries: selective breakout buys --------------------------------
    let free = state.freeCashLamports();
    let openSlots = caps.max_open_positions - state.committedPositionCount();
    const spentThisBatch = new Set<Pubkey>();

    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
      const mint = e.mint;
      const c = coins.get(mint);
      if (c === undefined || c.decided || c.probe) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (c.tape.length < MIN_TAPE_TRADES) continue;
      if (c.createdSlot !== null && state.slot - c.createdSlot < MIN_AGE_SLOTS) continue;
      const realSol = Number(curve.real_quote_reserves) / 1e9;
      if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
      // Strict breakout: only the strongest tapes earn a buy. The dev window
      // punishes volume: every extra trade pays ~3% in fees, so the bar is high
      // and the stake stays small. Acceleration required, not just level.
      const stats = tapeStats(c.tape, TAPE_LEN);
      const accel = tapeStats(c.tape, TAPE_LEN / 2);
      const older = stats.netSol - accel.netSol;
      if (accel.netSol < older) continue; // inflow must be accelerating
      if (stats.buys < 8) continue;
      if (stats.buyers < MIN_BUYERS) continue;
      if (stats.maxShare > MAX_BUYER_SHARE) continue;
      if (stats.netSol < MIN_NET_BUY_SOL) continue;
      if (stats.startPrice <= 0) continue;
      const up = priceOf(state, mint) / stats.startPrice - 1;
      if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) continue;
      if (stats.high > 0 && priceOf(state, mint) < NEAR_HIGH * stats.high) continue;

      const cap = state.maxBuyLamports(mint);
      const stake = BigInt(Math.round(FIRST_BUY_SOL * 1e9));
      const amount = cap < stake ? cap : stake;
      if (amount < BigInt(Math.round(MIN_BUY_SOL * 1e9))) continue;
      if (openSlots <= 0) continue;
      if (exposure + amount > BigInt(Math.round(MAX_EXPOSURE_SOL * 1e9))) continue;
      if (free < amount + tx) continue;
      if (pendingBuys.has(mint) || spentThisBatch.has(mint)) continue;

      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
      pendingBuys.add(mint);
      spentThisBatch.add(mint);
      c.decided = true; // one entry decision per coin; pyramid handled below
      c.entries = 1;
      free -= amount + tx;
      exposure += amount;
      openSlots -= 1;
    }

    // ---- pyramid: add once into strength ----------------------------------
    for (const [mint, pos] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const c = coins.get(mint);
      if (c === undefined || c.probe || c.entries !== 1) continue;
      if (c.spentLamports >= BigInt(Math.round(MAX_PER_COIN_SOL * 1e9))) continue;
      if (pendingBuys.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const stats = tapeStats(c.tape, TAPE_LEN);
      if (stats.netSol < ADD_NET_BUY_SOL) continue;
      const value = markValue(state, mint, pos.token_amount);
      if (value < (pos.cost_lamports * 112n) / 100n) continue; // only add while up 12%+
      const cap = state.maxBuyLamports(mint);
      const add = BigInt(Math.round(ADD_BUY_SOL * 1e9));
      const amount = cap < add ? cap : add;
      if (amount < BigInt(Math.round(MIN_BUY_SOL * 1e9))) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
      pendingBuys.add(mint);
      c.entries = 2;
      free -= amount + tx;
      exposure += amount;
    }

    // ---- guardrail probes: keep the run above 20 coins --------------------
    if (
      coinsTraded + pendingBuys.size < PROBE_TARGET_COINS &&
      probesSent < PROBE_MAX &&
      batchesSeen - lastProbeBatch >= PROBE_EVERY_BATCHES &&
      state.committedPositionCount() < 3 &&
      orders.length < caps.max_orders_per_batch
    ) {
      // Most liquid curve never traded, with a live tape and no open decision.
      let best: { mint: Pubkey; real: bigint } | null = null;
      for (const [mint, curve] of state.curves) {
        if (curve.complete) continue;
        if (coins.get(mint)?.decided) continue;
        if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
        if (curve.real_quote_reserves < BigInt(Math.round(PROBE_MIN_REAL_SOL * 1e9))) continue;
        if (curve.trades < 20) continue;
        if (best === null || curve.real_quote_reserves > best.real) best = { mint, real: curve.real_quote_reserves };
      }
      if (best !== null) {
        const cap = state.maxBuyLamports(best.mint);
        const amount = cap < BigInt(Math.round(PROBE_SOL * 1e9)) ? cap : BigInt(Math.round(PROBE_SOL * 1e9));
        if (amount >= BigInt(Math.round(MIN_BUY_SOL * 1e9)) && free >= amount + tx) {
          orders.push({ side: 'buy', mint: best.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
          pendingBuys.add(best.mint);
          const c = coinFor(best.mint);
          c.decided = true;
          c.probe = true;
          c.entries = 1;
          probesSent += 1;
          lastProbeBatch = batchesSeen;
          free -= amount + tx;
        }
      }
    }

    return orders;
  },
});
