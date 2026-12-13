// Dip-buying paper bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Thesis: most fresh pump.fun curves die within minutes, and chasing a vertical launch
// means buying the top of somebody else's exit. The coins worth touching are the rare
// ones that already proved demand -- several SOL of real reserves and a price several
// times the create price -- and then pulled back hard from their peak while fresh buyers
// are stepping in again. That combination (proven curve, deep pullback, flow turning
// back up, creator not selling) is the only main entry this bot takes.
//
// Each position is a single fixed-size buy, never averaged into: adding to a dip that
// keeps dipping, or pyramiding into a bounce that is already extended, both turned out
// to cost more in fees and adverse fills than the extra size earned.
// Exits are mechanical: take profit, hard stop, a trailing stop once the trade has been
// meaningfully green, a creator-sell exit, a flow-reversal exit, and a time stop.
//
// The competition guardrail wants a round trip of at least 0.01 SOL on at least 20
// coins. Main entries normally cover that; a pacer watches elapsed block time against
// completed-plus-open round trips and, if the run is falling behind the pace a six-hour
// window needs, buys a tiny 0.02 SOL probe on a liquid, calm curve and sells it shortly
// after it fills. A probe costs roughly its round-trip fees (~0.0007 SOL), which is
// cheap insurance against ranking below every guardrail-meeting entry.
//
// Everything is a pure function of the batch stream: no clock, no randomness, no I/O,
// no network. Iteration is over insertion-ordered maps and the batch's own events, so
// the two graded executions produce byte-identical action logs.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- entry shape -----------------------------------------------------------
const MIN_AGE_SLOTS = 300; // ~2 minutes: skip the bundled-launch dump phase
const MAX_AGE_SLOTS = 45_000; // ~5 hours: stale curves rarely revive in-window
const MIN_REAL_SOL = 12; // proven demand before we touch a curve
const MAX_REAL_SOL = 80; // near graduation the remaining upside is mostly gone
const MIN_PEAK_MULTIPLE = 2.5; // peak price vs create price
const DIP_MIN = 0.25; // current price at least this far below the peak
const DIP_MAX = 0.45; // deeper than this is a collapse, not a pullback
const PEAK_MAX_AGE = 4_500; // the peak must be recent (~30 minutes)
const REBOUND_FROM_TROUGH = 1.03; // price already lifting off the post-peak low
const FLOW_WINDOW = 100; // ~40 seconds of tape for the flow read
const MIN_FLOW_NET_SOL = 0.8;
const MIN_FLOW_BUYS = 8;
const MIN_FLOW_BUYERS = 6;
const MIN_BUY_SELL_RATIO = 2;
const MAX_SINGLE_SELL_SOL = 2.5;
const MAX_CREATOR_SELL_SOL = 0.1;

// ---- sizing ----------------------------------------------------------------
const FIRST_BUY_SOL = 0.1;
const MIN_BUY_SOL = 0.03;
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 10_000; // exits must land; a refused sell is the expensive outcome
const MAX_NEW_PER_BATCH = 2;
const MAX_ENTRIES_PER_MINT = 1;
const REENTRY_COOLDOWN = 1_500;

// ---- exits (on estimated liquidation value vs cost, fees included) ---------
const TAKE_PROFIT = 0.3;
const STOP_LOSS = 0.10;
const TRAIL_ARM = 0.12;
const TRAIL_GIVEBACK = 0.10;
const MAX_HOLD_SLOTS = 1_500; // ~10 minutes
const FLOW_EXIT_NET_SOL = -1.5;
const CREATOR_EXIT_SOL = 0.5;

// ---- guardrail pacer --------------------------------------------------------
const PROBE_SOL = 0.02;
const PROBE_HOLD_SLOTS = 30;
const PROBE_MIN_REAL_SOL = 12;
const ROUND_TRIP_TARGET = 26; // guardrail is 20; aim a little past it
const ASSUMED_WINDOW_SEC = 6 * 3600;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number; // lamports, as a float (amounts here are far below 2^53)
  user: Pubkey;
  price: number; // virtual quote / virtual token, scaled by 1e12 for readability
}

interface Coin {
  mint: Pubkey;
  creator: Pubkey | null;
  createdSlot: number | null;
  createPrice: number;
  peakPrice: number;
  peakSlot: number;
  troughAfterPeak: number;
  lastPrice: number;
  lastTradeSlot: number;
  tape: TapeTrade[];
  entries: number;
  cooldownUntil: number;
}

interface Held {
  mint: Pubkey;
  firstBuySlot: number;
  entryPrice: number;
  spentLamports: number; // our own tally of filled buy quote amounts
  bestValueRatio: number; // best liquidation value / cost seen
  probe: boolean;
  creatorSoldSol: number; // creator sells seen since entry (reset on entry)
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const boughtMints = new Set<Pubkey>(); // filled buys of at least 0.01 SOL
const roundTripped = new Set<Pubkey>(); // bought >= 0.01 SOL and later sold
let firstBlockTime: number | null = null;
let probeInFlight = false;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return (Number(virtualQuote) / Number(virtualToken)) * 1e12;
}

/** Estimated SOL received for selling `tokens` into the curve, after curve fees. */
function liquidationLamports(state: BotState, mint: Pubkey, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens === 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const t = Number(tokens);
  if (vq <= 0 || vt <= 0) return 0;
  const gross = (vq * t) / (vt + t);
  const feeBps = state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
  return gross * (1 - feeBps / 10_000) - Number(state.txFeeLamports());
}

interface Flow {
  netSol: number;
  buys: number;
  buyers: number;
  buySol: number;
  sellSol: number;
  largestSellSol: number;
  creatorSellSol: number;
  startPrice: number;
}

function flowOf(coin: Coin, nowSlot: number): Flow {
  const from = nowSlot - FLOW_WINDOW;
  const buyers = new Set<Pubkey>();
  const flow: Flow = {
    netSol: 0,
    buys: 0,
    buyers: 0,
    buySol: 0,
    sellSol: 0,
    largestSellSol: 0,
    creatorSellSol: 0,
    startPrice: 0,
  };
  for (const trade of coin.tape) {
    if (trade.slot < from) continue;
    if (flow.startPrice === 0) flow.startPrice = trade.price;
    const sol = trade.sol / SOL;
    if (trade.buy) {
      flow.buys += 1;
      flow.buySol += sol;
      flow.netSol += sol;
      buyers.add(trade.user);
    } else {
      flow.sellSol += sol;
      flow.netSol -= sol;
      if (sol > flow.largestSellSol) flow.largestSellSol = sol;
      if (coin.creator !== null && trade.user === coin.creator) flow.creatorSellSol += sol;
    }
  }
  flow.buyers = buyers.size;
  return flow;
}

function recordEvents(batch: Batch): Pubkey[] {
  const touched: Pubkey[] = [];
  const seen = new Set<Pubkey>();
  for (const event of batch.events) {
    if (firstBlockTime === null && event.block_time !== null) firstBlockTime = event.block_time;
    if (event.event === 'CreateEvent') {
      const price = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
      coins.set(event.mint, {
        mint: event.mint,
        creator: event.creator,
        createdSlot: event.slot,
        createPrice: price,
        peakPrice: price,
        peakSlot: event.slot,
        troughAfterPeak: price,
        lastPrice: price,
        lastTradeSlot: event.slot,
        tape: [],
        entries: 0,
        cooldownUntil: 0,
      });
      continue;
    }
    if (event.event !== 'TradeEvent') continue;
    const price = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
    let coin = coins.get(event.mint);
    if (!coin) {
      // First seen mid-life (created before the window): baseline is this price, and
      // the stricter real-reserve floor in the entry check covers the unknown history.
      coin = {
        mint: event.mint,
        creator: event.creator,
        createdSlot: null,
        createPrice: price,
        peakPrice: price,
        peakSlot: event.slot,
        troughAfterPeak: price,
        lastPrice: price,
        lastTradeSlot: event.slot,
        tape: [],
        entries: 0,
        cooldownUntil: 0,
      };
      coins.set(event.mint, coin);
    }
    coin.lastPrice = price;
    coin.lastTradeSlot = event.slot;
    if (price > coin.peakPrice) {
      coin.peakPrice = price;
      coin.peakSlot = event.slot;
      coin.troughAfterPeak = price;
    } else if (price < coin.troughAfterPeak) {
      coin.troughAfterPeak = price;
    }
    coin.tape.push({
      slot: event.slot,
      buy: event.is_buy,
      sol: Number(BigInt(event.quote_amount)),
      user: event.user,
      price,
    });
    // Keep only the tape the flow window can still read, plus a hard cap for hot coins.
    const cutoff = event.slot - FLOW_WINDOW - 50;
    while (coin.tape.length > 0 && coin.tape[0].slot < cutoff) coin.tape.shift();
    while (coin.tape.length > 160) coin.tape.shift();
    const position = held.get(event.mint);
    if (position && !event.is_buy && coin.creator !== null && event.user === coin.creator) {
      position.creatorSoldSol += Number(BigInt(event.quote_amount)) / SOL;
    }
    if (!seen.has(event.mint)) {
      seen.add(event.mint);
      touched.push(event.mint);
    }
  }
  return touched;
}

function recordFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      if (fill.side === 'buy') {
        const position = held.get(fill.mint);
        if (position && position.spentLamports === 0) held.delete(fill.mint);
        probeInFlight = false;
      }
      continue;
    }
    const quote = Number(BigInt(fill.quote_lamports));
    if (fill.side === 'buy') {
      if (quote >= 0.01 * SOL) boughtMints.add(fill.mint);
      const position = held.get(fill.mint);
      if (position) {
        position.spentLamports += quote;
        if (position.probe) probeInFlight = false;
      }
    } else {
      if (boughtMints.has(fill.mint)) roundTripped.add(fill.mint);
      held.delete(fill.mint);
      const coin = coins.get(fill.mint);
      if (coin) coin.cooldownUntil = batch.slot + REENTRY_COOLDOWN;
    }
  }
}

function pendingMints(state: BotState): Set<Pubkey> {
  const mints = new Set<Pubkey>();
  for (const pending of state.pending.values()) mints.add(pending.order.mint);
  return mints;
}

/** Score a touched coin as a dip entry; null when it does not qualify. */
function dipScore(state: BotState, coin: Coin, slot: number): number | null {
  const curve = state.curves.get(coin.mint);
  if (!curve || curve.complete || coin.lastPrice <= 0 || coin.createPrice <= 0) return null;
  if (coin.entries >= MAX_ENTRIES_PER_MINT || slot < coin.cooldownUntil) return null;
  if (coin.createdSlot !== null) {
    const age = slot - coin.createdSlot;
    if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return null;
  }
  const realSol = Number(curve.real_quote_reserves) / SOL;
  const minReal = coin.createdSlot === null ? MIN_REAL_SOL * 2 : MIN_REAL_SOL;
  if (realSol < minReal || realSol > MAX_REAL_SOL) return null;
  if (coin.peakPrice < coin.createPrice * MIN_PEAK_MULTIPLE) return null;
  if (slot - coin.peakSlot > PEAK_MAX_AGE) return null;
  const dip = 1 - coin.lastPrice / coin.peakPrice;
  if (dip < DIP_MIN || dip > DIP_MAX) return null;
  if (coin.troughAfterPeak > 0 && coin.lastPrice < coin.troughAfterPeak * REBOUND_FROM_TROUGH) return null;
  const flow = flowOf(coin, slot);
  if (flow.netSol < MIN_FLOW_NET_SOL) return null;
  if (flow.buys < MIN_FLOW_BUYS || flow.buyers < MIN_FLOW_BUYERS) return null;
  if (flow.buySol < flow.sellSol * MIN_BUY_SELL_RATIO) return null;
  if (flow.largestSellSol > MAX_SINGLE_SELL_SOL) return null;
  if (flow.creatorSellSol > MAX_CREATOR_SELL_SOL) return null;
  if (flow.startPrice > 0 && coin.lastPrice < flow.startPrice * 0.98) return null;
  // Prefer deeper dips on more liquid curves with stronger inflow per SOL of reserve.
  return dip * 2 + flow.netSol / Math.max(realSol, 1) + Math.min(realSol, 40) / 200;
}

function exitOrders(state: BotState, slot: number, pending: Set<Pubkey>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const position of held.values()) {
    const holding = state.positions.get(position.mint);
    if (!holding || holding.token_amount === 0n || pending.has(position.mint)) continue;
    const curve = state.curves.get(position.mint);
    if (!curve || curve.complete) continue; // the replay closes completed curves itself
    const cost = Number(holding.cost_lamports);
    const value = liquidationLamports(state, position.mint, holding.token_amount);
    const ratio = cost > 0 ? value / cost : 1;
    if (ratio > position.bestValueRatio) position.bestValueRatio = ratio;
    const coin = coins.get(position.mint);
    let exit = false;
    if (position.probe) {
      exit = slot - position.firstBuySlot >= PROBE_HOLD_SLOTS || ratio >= 1 + TAKE_PROFIT || ratio <= 1 - STOP_LOSS;
    } else {
      const flow = coin ? flowOf(coin, slot) : null;
      exit =
        ratio >= 1 + TAKE_PROFIT ||
        ratio <= 1 - STOP_LOSS ||
        (position.bestValueRatio >= 1 + TRAIL_ARM && ratio <= position.bestValueRatio - TRAIL_GIVEBACK) ||
        slot - position.firstBuySlot >= MAX_HOLD_SLOTS ||
        position.creatorSoldSol >= CREATOR_EXIT_SOL ||
        (flow !== null && flow.netSol <= FLOW_EXIT_NET_SOL && slot - position.firstBuySlot > 100);
    }
    if (exit) {
      orders.push({
        side: 'sell',
        mint: position.mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

function entryOrders(
  state: BotState,
  slot: number,
  touched: Pubkey[],
  pending: Set<Pubkey>,
  budget: number,
): OrderInput[] {
  const scored: { coin: Coin; score: number }[] = [];
  for (const mint of touched) {
    if (held.has(mint) || pending.has(mint) || state.positions.has(mint)) continue;
    const coin = coins.get(mint);
    if (!coin) continue;
    const score = dipScore(state, coin, slot);
    if (score !== null) scored.push({ coin, score });
  }
  scored.sort((a, b) => b.score - a.score);
  const orders: OrderInput[] = [];
  let free = state.freeCashLamports();
  const tx = state.txFeeLamports();
  let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
  for (const { coin } of scored) {
    if (orders.length >= Math.min(budget, MAX_NEW_PER_BATCH) || slots <= 0) break;
    const cap = state.maxBuyLamports(coin.mint);
    const amount = Math.min(Number(cap), Math.floor(FIRST_BUY_SOL * SOL));
    if (amount < MIN_BUY_SOL * SOL) continue;
    if (free < BigInt(amount) + tx) continue;
    orders.push({ side: 'buy', mint: coin.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    free -= BigInt(amount) + tx;
    slots -= 1;
    coin.entries += 1;
    held.set(coin.mint, {
      mint: coin.mint,
      firstBuySlot: slot,
      entryPrice: coin.lastPrice,
      spentLamports: 0,
      bestValueRatio: 1,
      probe: false,
      creatorSoldSol: 0,
    });
  }
  return orders;
}

/** Tiny round trip on a calm, liquid curve when the guardrail pace is behind. */
function probeOrder(
  state: BotState,
  batch: Batch,
  touched: Pubkey[],
  pending: Set<Pubkey>,
): OrderInput[] {
  if (probeInFlight || firstBlockTime === null) return [];
  let openProbes = 0;
  for (const position of held.values()) if (position.probe) openProbes += 1;
  if (openProbes >= 2) return [];
  const now = batch.events.find((event) => event.block_time !== null)?.block_time ?? null;
  if (now === null) return [];
  const elapsed = now - firstBlockTime;
  if (elapsed < 1800) return []; // give main entries the first half hour
  const desired = Math.min(ROUND_TRIP_TARGET, Math.floor((elapsed / ASSUMED_WINDOW_SEC) * ROUND_TRIP_TARGET) + 2);
  const covered = new Set<Pubkey>([...roundTripped, ...held.keys()]);
  if (covered.size >= desired) return [];
  if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return [];
  const tx = state.txFeeLamports();
  const amount = Math.floor(PROBE_SOL * SOL);
  if (state.freeCashLamports() < BigInt(amount) + tx) return [];
  let best: Coin | null = null;
  let bestReal = 0;
  for (const mint of touched) {
    if (held.has(mint) || pending.has(mint) || roundTripped.has(mint) || state.positions.has(mint)) continue;
    const coin = coins.get(mint);
    const curve = state.curves.get(mint);
    if (!coin || !curve || curve.complete) continue;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    if (realSol < PROBE_MIN_REAL_SOL || realSol <= bestReal) continue;
    if (Number(state.maxBuyLamports(mint)) < amount) continue;
    if (flowOf(coin, batch.slot).netSol < -0.5) continue; // not mid-dump
    best = coin;
    bestReal = realSol;
  }
  if (!best) return [];
  probeInFlight = true;
  held.set(best.mint, {
    mint: best.mint,
    firstBuySlot: batch.slot,
    entryPrice: best.lastPrice,
    spentLamports: 0,
    bestValueRatio: 1,
    probe: true,
    creatorSoldSol: 0,
  });
  return [{ side: 'buy', mint: best.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS }];
}

await runBot({
  onBatch(state, batch) {
    const touched = recordEvents(batch);
    recordFills(batch);
    // Positions the harness closed (completion/flatten/write-off) leave our book too.
    for (const mint of [...held.keys()]) {
      const position = held.get(mint);
      if (
        position &&
        position.spentLamports > 0 &&
        !state.positions.has(mint) &&
        !pendingMints(state).has(mint)
      ) {
        held.delete(mint);
      }
    }
    const pending = pendingMints(state);
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const orders: OrderInput[] = [];
    orders.push(...exitOrders(state, batch.slot, pending));
    const selling = new Set(orders.map((order) => order.mint));
    const stillPending = new Set([...pending, ...selling]);
    orders.push(...entryOrders(state, batch.slot, touched, stillPending, maxOrders - orders.length));
    if (orders.length < maxOrders) {
      orders.push(...probeOrder(state, batch, touched, stillPending));
    }
    return orders.slice(0, maxOrders);
  },
});
