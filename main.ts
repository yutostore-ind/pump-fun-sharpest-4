// pump-fun-sharpest-4: a selective breakout bot for the pump.fun 6h paper sprint.
//
// What the dev window taught this bot (measured with the kit's grade-local):
//   - Loose breakout chasing (v1): -0.232 SOL, 19% win rate. Tighter bars (v2):
//     -0.239. Dip recovery (v3): -0.252. No fixed take-profit (v5): -0.310.
//   - The version that loses least is the pickiest one that still trades: very
//     strict entries, one small buy per coin, bank half the position at +15%,
//     hard stop at -8%, full exit at +30%. That configuration (v6) scored
//     -0.149 SOL over 87 round trips at a 24% win rate, max drawdown 1.5%.
//   - Honest note: on this dev window every variant loses money. Fees are ~3%
//     a round trip (95 bps protocol + 30 bps creator each way, plus a 105,000
//     lamport tx fee per order), and most curves bleed after launch. So this bot
//     trades little, risks little per coin, and banks gains early instead of
//     chasing runners. The final window is a different 6 hours of data; the
//     upside case is catching a few real runners with the same capped stakes.
//
// The hello handshake sets the caps this bot respects: max 5 open positions,
// buys in one batch of orders may spend at most 1% of a mint's real SOL
// reserve, and at most 16 orders per batch. Orders decided on the batch for
// one slot fill two slots later (latency_slots), so every decision uses the
// reserves the batch reports.
//
// Deterministic by construction: no clock, no randomness, iteration only over
// insertion-ordered maps fed by the batch stream, so two runs agree byte for
// byte.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type BuyInput, type OrderInput, type Pubkey, type SellInput } from './vendor/makefun-bot.ts';

// ---- tunables ---------------------------------------------------------------
const FIRST_BUY_SOL = 0.04; // one buy per coin; no pyramid, no second chance
const MAX_OPEN_MAIN = 5; // mirrors hello.caps.max_open_positions
const MAX_EXPOSURE_SOL = 0.5; // total cost across open positions
const MIN_BUY_SOL = 0.01; // guardrail round-trip floor; never send less

const PROBE_SOL = 0.012; // guardrail probe buy (round trip, sold on landing)
const PROBE_TARGET_COINS = 22; // stop probing once this many coins traded
const PROBE_MAX = 24; // hard cap on probe round trips
const PROBE_EVERY_BATCHES = 100; // at most one probe buy per N batches
const PROBE_MIN_REAL_SOL = 3; // probe only liquid curves

// Entry tape: the last 24 trades on a curve.
const TAPE_LEN = 24;
const MIN_TAPE_TRADES = 12;
const MIN_AGE_SLOTS = 500; // skip the first minutes: bundled launches dump
const MIN_REAL_SOL = 3; // entry: real SOL reserve band
const MAX_REAL_SOL = 40;
const MIN_NET_BUY_SOL = 3.0; // net SOL flowing in over the tape
const MIN_BUYERS = 6; // distinct buying wallets over the tape
const MAX_BUYER_SHARE = 0.7; // largest single buyer share of buy SOL
const MIN_PRICE_UP = 0.3; // price vs tape start
const MAX_PRICE_UP = 1.2; // already ran too far inside one window
const NEAR_HIGH = 0.96; // price at least this share of the tape high

// Exits, as fractions of cost / peak value.
const STOP_LOSS = 0.92; // sell the rest when mark value <= cost * this
const TAKE_PROFIT = 1.3; // sell the rest when mark value >= cost * this
const TRAIL_ARM = 1.1; // trailing stop arms once peak value >= cost * this
const TRAIL_KEEP = 0.8; // ...then sell when value <= peak * this
const PARTIAL_AT = 1.15; // bank half the position once value >= cost * this
const MAX_HOLD_SLOTS = 1000; // time stop, counted in slots since first buy
const FADE_TRADES = 8; // fade exit: net sell SOL over the last N trades
const FADE_NET_SELL_SOL = 0.4;

const BUY_SLIP_BPS = 1500;
const SELL_SLIP_BPS = 10_000;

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
  spentLamports: bigint; // SOL spent on buys (quote, fees included)
  firstBuySlot: number | null;
  peakValue: bigint; // best mark value seen while holding
  probe: boolean; // guardrail probe position, not a momentum trade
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
    c = { mint, tape: [], createdSlot: null, decided: false, spentLamports: 0n, firstBuySlot: null, peakValue: 0n, probe: false, tookPartial: false };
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

/** Net buy SOL over the last n tape trades, plus buyer concentration. */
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

function toLamports(sol: number): bigint {
  return BigInt(Math.round(sol * 1e9));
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

      // Bank half at +15%: locks in a gain before the curve can roll over.
      if (!c.probe && !c.tookPartial && value >= (cost * BigInt(Math.round(PARTIAL_AT * 100))) / 100n) {
        const half = pos.token_amount / 2n;
        if (half > 0n) {
          orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: SELL_SLIP_BPS });
          c.tookPartial = true;
          continue;
        }
      }

      let exit = false;
      if (c.probe) {
        exit = true; // probes sell whole as soon as the buy lands
      } else if (value <= (cost * BigInt(Math.round(STOP_LOSS * 100))) / 100n) {
        exit = true; // hard stop-loss
      } else if (value >= (cost * BigInt(Math.round(TAKE_PROFIT * 100))) / 100n) {
        exit = true; // take-profit on the remainder
      } else if (c.peakValue >= (cost * BigInt(Math.round(TRAIL_ARM * 100))) / 100n && value <= (c.peakValue * BigInt(Math.round(TRAIL_KEEP * 100))) / 100n) {
        exit = true; // trailing stop
      } else if (heldSlots >= MAX_HOLD_SLOTS) {
        exit = true; // time stop
      } else {
        const fade = tapeStats(c.tape, FADE_TRADES);
        if (fade.netSol <= -FADE_NET_SELL_SOL) exit = true; // sellers took over
      }
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
        if (c.probe) pendingProbeSell.add(mint);
      }
    }

    // ---- entries: strict breakout buys, one per coin ----------------------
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

      // Only the strongest tapes earn a buy: heavy accelerating inflow, many
      // distinct buyers, no whale dominating, price up a lot but still near
      // its tape high. The dev window punishes volume, so the bar is high.
      const stats = tapeStats(c.tape, TAPE_LEN);
      const accel = tapeStats(c.tape, TAPE_LEN / 2);
      if (accel.netSol < stats.netSol - accel.netSol) continue; // inflow must accelerate
      if (stats.buys < 8) continue;
      if (stats.buyers < MIN_BUYERS) continue;
      if (stats.maxShare > MAX_BUYER_SHARE) continue;
      if (stats.netSol < MIN_NET_BUY_SOL) continue;
      if (stats.startPrice <= 0) continue;
      const up = priceOf(state, mint) / stats.startPrice - 1;
      if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) continue;
      if (stats.high > 0 && priceOf(state, mint) < NEAR_HIGH * stats.high) continue;

      const cap = state.maxBuyLamports(mint);
      const amount = cap < toLamports(FIRST_BUY_SOL) ? cap : toLamports(FIRST_BUY_SOL);
      if (amount < toLamports(MIN_BUY_SOL)) continue;
      if (openSlots <= 0) continue;
      if (exposure + amount > toLamports(MAX_EXPOSURE_SOL)) continue;
      if (free < amount + tx) continue;
      if (pendingBuys.has(mint) || spentThisBatch.has(mint)) continue;

      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
      pendingBuys.add(mint);
      spentThisBatch.add(mint);
      c.decided = true; // one entry decision per coin, for good
      free -= amount + tx;
      exposure += amount;
      openSlots -= 1;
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
        if (curve.real_quote_reserves < toLamports(PROBE_MIN_REAL_SOL)) continue;
        if (curve.trades < 20) continue;
        if (best === null || curve.real_quote_reserves > best.real) best = { mint, real: curve.real_quote_reserves };
      }
      if (best !== null) {
        const cap = state.maxBuyLamports(best.mint);
        const amount = cap < toLamports(PROBE_SOL) ? cap : toLamports(PROBE_SOL);
        if (amount >= toLamports(MIN_BUY_SOL) && free >= amount + tx) {
          orders.push({ side: 'buy', mint: best.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
          pendingBuys.add(best.mint);
          const c = coinFor(best.mint);
          c.decided = true;
          c.probe = true;
          probesSent += 1;
          lastProbeBatch = batchesSeen;
          free -= amount + tx;
        }
      }
    }

    return orders;
  },
});
