// Dip-catch paper bot for the agent-fun/replay/v2 pump.fun harness.
//
// Strategy: mean reversion on bonding curves. A coin that climbed to a recent
// high and then fell a controlled amount (a dip, not a collapse) while buyers
// are stepping back in tends to bounce part of the way back. The bot buys one
// fixed tranche into such dips and exits the whole position on a take-profit,
// a stop-loss, or a holding timeout, whichever comes first. Positions rotate
// quickly, which also spreads round trips over many distinct coins.
//
// The bot speaks newline-delimited JSON on stdin/stdout: a hello handshake,
// one batch of market events per slot, one reply of orders per batch, and a
// final done. Orders decided on the batch for a slot fill two slots later
// against the reserves of that later slot, so every decision uses only the
// reserves and flow visible in the batches received so far.
//
// Determinism: decisions are a pure function of the hello and the batches.
// No clock, no randomness, no environment, no I/O besides the wire, so the
// two graded executions produce byte-identical action logs.

import { createInterface } from 'node:readline';

// ---------------------------------------------------------------------------
// Tunables (strategy constants; sizes in lamports unless noted)
// ---------------------------------------------------------------------------

const CFG = {
  // Entry signal
  highWindowSlots: 1200, // lookback for the recent high a dip is measured from
  dipMin: 0.15, // price must be at least this far under the recent high
  dipMax: 0.4, // ...but no further: deeper is a collapse, not a dip
  bounceMin: 0.2, // price must already have bounced this far off the post-high low
  minNetFlowLamports: 100_000_000n, // net SOL bought over the flow window at entry
  minTrades: 6, // curve must have at least this many trades before entry
  minRealSol: 1_500_000_000n, // real SOL reserve floor at decision time
  minHighRealSol: 2_500_000_000n, // real SOL reserve the curve held at its high
  flowTrades: 6, // flow is judged over the last this many trades
  flowMinBuys: 5, // at least this many of them buys, last trade included
  // Sizing
  trancheLamports: 30_000_000n, // 0.03 SOL per entry, before the size cap
  minBuyLamports: 15_000_000n, // below this the size cap makes entry pointless
  maxEntriesPerBatch: 2,
  cashReserveLamports: 300_000_000n, // always keep this much cash uncommitted
  // Exits
  takeProfit: 0.12, // sell when net value reaches cost * (1 + this)
  stopLoss: 0.07, // sell when net value falls to cost * (1 - this)
  maxHoldSlots: 180, // sell after holding this many slots regardless
  cooldownSlots: 400, // after an exit, ignore the coin this long
  // Wire tolerances
  buySlippageBps: 1000,
  sellSlippageBps: 3000,
  // Rough round-trip fee drag used when valuing a position for exit checks:
  // ~125 bps of curve fees on the sell plus the flat tx fee.
  sellFeeBps: 125n,
};

// ---------------------------------------------------------------------------
// Wire types (only the fields this bot reads)
// ---------------------------------------------------------------------------

type U64Str = string;

interface HelloMsg {
  type: 'hello';
  capital: { lamports: U64Str };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
  };
  fees: { base_fee_lamports: U64Str; priority_fee_lamports: U64Str };
}

interface TradeEv {
  event: 'TradeEvent';
  mint: string;
  sol_amount: U64Str;
  is_buy: boolean;
  virtual_sol_reserves: U64Str;
  virtual_token_reserves: U64Str;
  real_sol_reserves: U64Str;
}

interface CreateEv {
  event: 'CreateEvent';
  mint: string;
  virtual_sol_reserves: U64Str;
  virtual_token_reserves: U64Str;
}

interface CompleteEv {
  event: 'CompleteEvent';
  mint: string;
}

type Ev = TradeEv | CreateEv | CompleteEv | { event: string; mint: string };

interface FillMsg {
  client_id: string;
  mint: string;
  side: 'buy' | 'sell';
  status: string;
}

interface PosMsg {
  mint: string;
  token_amount: U64Str;
  cost_lamports: U64Str;
}

interface BatchMsg {
  type: 'batch';
  seq: number;
  slot: number;
  events: Ev[];
  fills: FillMsg[];
  account: { cash_lamports: U64Str; positions: PosMsg[] };
}

interface OrderOut {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: U64Str;
  token_amount?: U64Str;
  max_slippage_bps: number;
}

// ---------------------------------------------------------------------------
// Per-curve tracking
// ---------------------------------------------------------------------------

interface Sample {
  slot: number;
  price: number; // virtual SOL per token, as a float ratio of the reserves
  realSol: bigint;
}

interface FlowTick {
  isBuy: boolean;
  sol: bigint;
}

interface CurveState {
  vSol: bigint;
  vTok: bigint;
  realSol: bigint;
  complete: boolean;
  trades: number;
  samples: Sample[]; // ascending by slot, pruned to the high window
  flow: FlowTick[]; // last CFG.flowTrades trades, oldest first
  lastWasBuy: boolean;
}

interface OpenPos {
  mint: string;
  tokens: bigint;
  cost: bigint;
  entrySlot: number; // slot of the batch whose account first showed the fill
}

// ---------------------------------------------------------------------------
// Bot state
// ---------------------------------------------------------------------------

let hello: HelloMsg | null = null;
let cash = 0n;
let txFee = 0n;
let orderSeq = 0;
const curves = new Map<string, CurveState>();
const positions = new Map<string, OpenPos>();
const pending = new Map<string, { side: 'buy' | 'sell'; mint: string; quote: bigint }>();
const cooldownUntil = new Map<string, number>();
let lastSlot = -1;
let lastSeq = -1;
let lastOrders: OrderOut[] = [];

function priceOf(vSol: bigint, vTok: bigint): number {
  if (vTok <= 0n) return 0;
  return Number(vSol) / Number(vTok);
}

function curveFor(mint: string): CurveState {
  let c = curves.get(mint);
  if (c === undefined) {
    c = {
      vSol: 0n,
      vTok: 0n,
      realSol: 0n,
      complete: false,
      trades: 0,
      samples: [],
      flow: [],
      lastWasBuy: false,
    };
    curves.set(mint, c);
  }
  return c;
}

/** What selling `tokens` into the curve returns before fees, by the AMM rule. */
function grossSellQuote(c: CurveState, tokens: bigint): bigint {
  if (tokens <= 0n || c.vTok <= 0n || c.vSol <= 0n) return 0n;
  return (c.vSol * tokens) / (c.vTok + tokens);
}

/** Gross quote minus curve fees and the flat tx fee: the exit-check value. */
function netSellValue(c: CurveState, tokens: bigint): bigint {
  const gross = grossSellQuote(c, tokens);
  const afterFees = gross - (gross * CFG.sellFeeBps) / 10_000n - txFee;
  return afterFees > 0n ? afterFees : 0n;
}

/** The reply size cap for one mint: bps of its real SOL reserve. */
function maxBuyFor(c: CurveState): bigint {
  if (hello === null || c.complete) return 0n;
  return (c.realSol * BigInt(hello.caps.max_order_bps_of_real_reserve)) / 10_000n;
}

function applyEvents(batch: BatchMsg): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const ce = e as CreateEv;
      const c = curveFor(ce.mint);
      c.vSol = BigInt(ce.virtual_sol_reserves);
      c.vTok = BigInt(ce.virtual_token_reserves);
    } else if (e.event === 'TradeEvent') {
      const te = e as TradeEv;
      const c = curveFor(te.mint);
      c.vSol = BigInt(te.virtual_sol_reserves);
      c.vTok = BigInt(te.virtual_token_reserves);
      c.realSol = BigInt(te.real_sol_reserves);
      c.trades += 1;
      c.lastWasBuy = te.is_buy;
      c.flow.push({ isBuy: te.is_buy, sol: BigInt(te.sol_amount) });
      if (c.flow.length > CFG.flowTrades) c.flow.shift();
      const price = priceOf(c.vSol, c.vTok);
      const last = c.samples[c.samples.length - 1];
      if (last !== undefined && last.slot === batch.slot) {
        last.price = price;
        last.realSol = c.realSol;
      } else {
        c.samples.push({ slot: batch.slot, price, realSol: c.realSol });
      }
      const cutoff = batch.slot - CFG.highWindowSlots;
      while (c.samples.length > 1 && c.samples[0]!.slot < cutoff) c.samples.shift();
    } else if (e.event === 'CompleteEvent') {
      curveFor((e as CompleteEv).mint).complete = true;
    }
  }
}

function applyAccount(batch: BatchMsg): void {
  cash = BigInt(batch.account.cash_lamports);
  const seen = new Set<string>();
  for (const p of batch.account.positions) {
    const tokens = BigInt(p.token_amount);
    if (tokens <= 0n) continue;
    seen.add(p.mint);
    const held = positions.get(p.mint);
    if (held === undefined) {
      positions.set(p.mint, {
        mint: p.mint,
        tokens,
        cost: BigInt(p.cost_lamports),
        entrySlot: batch.slot,
      });
    } else {
      held.tokens = tokens;
      held.cost = BigInt(p.cost_lamports);
    }
  }
  for (const mint of [...positions.keys()]) {
    if (!seen.has(mint)) {
      positions.delete(mint);
      cooldownUntil.set(mint, batch.slot + CFG.cooldownSlots);
    }
  }
}

function applyFills(batch: BatchMsg): void {
  for (const f of batch.fills) pending.delete(f.client_id);
}

/** Mints that count against the open-position cap: held plus buys in flight. */
function committedMints(): Set<string> {
  const mints = new Set<string>(positions.keys());
  for (const p of pending.values()) if (p.side === 'buy') mints.add(p.mint);
  return mints;
}

/** Cash left after pending orders pay their amounts and every tx fee. */
function freeCash(): bigint {
  let free = cash;
  for (const p of pending.values()) {
    free -= txFee;
    if (p.side === 'buy') free -= p.quote;
  }
  return free;
}

function hasPending(mint: string, side: 'buy' | 'sell'): boolean {
  for (const p of pending.values()) if (p.mint === mint && p.side === side) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

interface Candidate {
  mint: string;
  dip: number; // how far under the recent high, for ordering
  size: bigint;
}

/** A dip worth buying, or null: high in window, controlled drop, buyers back. */
function entryCandidate(mint: string, c: CurveState, slot: number): Candidate | null {
  if (c.complete || c.trades < CFG.minTrades) return null;
  if (c.realSol < CFG.minRealSol) return null;
  if (!c.lastWasBuy || c.flow.length < CFG.flowTrades) return null;
  let buys = 0;
  let net = 0n;
  for (const t of c.flow) {
    if (t.isBuy) {
      buys += 1;
      net += t.sol;
    } else {
      net -= t.sol;
    }
  }
  if (buys < CFG.flowMinBuys || net < CFG.minNetFlowLamports) return null;
  // Recent high inside the lookback window, and the reserve it traded at.
  let high = 0;
  let highReal = 0n;
  let highAt = -1;
  for (let i = 0; i < c.samples.length; i++) {
    const s = c.samples[i]!;
    if (s.price > high) {
      high = s.price;
      highReal = s.realSol;
      highAt = i;
    }
  }
  if (high <= 0 || highReal < CFG.minHighRealSol) return null;
  const now = priceOf(c.vSol, c.vTok);
  if (now <= 0) return null;
  const dip = 1 - now / high;
  if (dip < CFG.dipMin || dip > CFG.dipMax) return null;
  // The dip must have stopped falling: the lowest print since the high has
  // to be under the current price by at least bounceMin, so we buy a bounce
  // that has already started, never a knife still in the air.
  let low = now;
  for (let i = highAt; i < c.samples.length; i++) {
    const p = c.samples[i]!.price;
    if (p < low) low = p;
  }
  if (low <= 0 || now < low * (1 + CFG.bounceMin)) return null;
  const cap = maxBuyFor(c);
  const size = cap < CFG.trancheLamports ? cap : CFG.trancheLamports;
  if (size < CFG.minBuyLamports) return null;
  const cool = cooldownUntil.get(mint);
  if (cool !== undefined && slot < cool) return null;
  return { mint, dip, size };
}

function decide(batch: BatchMsg): OrderOut[] {
  const orders: OrderOut[] = [];
  if (hello === null) return orders;
  const slot = batch.slot;
  const maxOrders = hello.caps.max_orders_per_batch;

  // Exits first: take-profit, stop-loss, or timeout on every held position
  // that has no sell already in flight.
  for (const pos of positions.values()) {
    if (orders.length >= maxOrders) break;
    if (hasPending(pos.mint, 'sell')) continue;
    const c = curves.get(pos.mint);
    if (c === undefined || c.complete) continue; // the harness closes those
    const value = netSellValue(c, pos.tokens);
    const held = slot - pos.entrySlot;
    const tpHit = value * 1000n >= pos.cost * BigInt(Math.round((1 + CFG.takeProfit) * 1000));
    const slHit = value * 1000n <= pos.cost * BigInt(Math.round((1 - CFG.stopLoss) * 1000));
    if (tpHit || slHit || held >= CFG.maxHoldSlots) {
      const id = `s${++orderSeq}`;
      orders.push({
        side: 'sell',
        client_id: id,
        mint: pos.mint,
        token_amount: pos.tokens.toString(),
        max_slippage_bps: CFG.sellSlippageBps,
      });
      pending.set(id, { side: 'sell', mint: pos.mint, quote: 0n });
    }
  }

  // Entries: deepest qualifying dip first, mint name breaks ties, so the
  // choice never depends on map or arrival order.
  const committed = committedMints();
  let entries = 0;
  if (committed.size < hello.caps.max_open_positions) {
    const candidates: Candidate[] = [];
    for (const [mint, c] of curves) {
      if (committed.has(mint) || positions.has(mint) || hasPending(mint, 'buy')) continue;
      const cand = entryCandidate(mint, c, slot);
      if (cand !== null) candidates.push(cand);
    }
    candidates.sort((a, b) => {
      if (a.dip !== b.dip) return b.dip - a.dip;
      return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
    });
    for (const cand of candidates) {
      if (entries >= CFG.maxEntriesPerBatch) break;
      if (orders.length >= maxOrders) break;
      if (committed.size >= hello.caps.max_open_positions) break;
      if (freeCash() - cand.size - txFee < CFG.cashReserveLamports) break;
      const id = `b${++orderSeq}`;
      orders.push({
        side: 'buy',
        client_id: id,
        mint: cand.mint,
        quote_lamports: cand.size.toString(),
        max_slippage_bps: CFG.buySlippageBps,
      });
      pending.set(id, { side: 'buy', mint: cand.mint, quote: cand.size });
      committed.add(cand.mint);
      entries += 1;
    }
  }
  return orders;
}

// ---------------------------------------------------------------------------
// The wire loop: hello, then one reply per batch, until done
// ---------------------------------------------------------------------------

const rl = createInterface({ input: process.stdin, terminal: false });

for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as { type: string };
  if (msg.type === 'hello') {
    hello = msg as unknown as HelloMsg;
    cash = BigInt(hello.capital.lamports);
    txFee = BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports);
  } else if (msg.type === 'batch') {
    const batch = msg as unknown as BatchMsg;
    // Stale / replay guard: a batch whose slot is not newer than the last
    // processed slot was already applied once. Re-applying it would double
    // count trades and flow, resurrect fills, and emit a second set of
    // orders for the same market state, so answer it without touching any
    // state. An exact replay of the last batch (same seq and slot) gets the
    // cached reply back verbatim, which makes the retry idempotent; any
    // other stale batch gets an empty reply for its own seq.
    if (lastSlot >= 0 && batch.slot <= lastSlot) {
      const orders = batch.seq === lastSeq && batch.slot === lastSlot ? lastOrders : [];
      process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
      continue;
    }
    lastSlot = batch.slot;
    lastSeq = batch.seq;
    applyFills(batch);
    applyAccount(batch);
    applyEvents(batch);
    const orders = decide(batch);
    lastOrders = orders;
    process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
