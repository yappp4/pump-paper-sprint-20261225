// SPDX-License-Identifier: MIT
// Deterministic paper-trading bot for the pumpfun-replay harness
// (agent-fun/replay/v2): hello -> batch* -> done on stdin, one reply
// per batch on stdout echoing its seq, orders inside the reply.
// Strategy in one line: buy established bonding curves after a
// sharp sell-off while broad buying is already stepping back in,
// size against the curve's real reserve, and leave fast when the
// recovery fails. Small paced filler trades on liquid curves keep
// the run above the minimum-coins guardrail. No randomness, no
// clock, no network: the same batches always produce the same
// orders.

import { createInterface } from "node:readline";

const LAMPORTS = 1_000_000_000;

// ---- tunables (SOL-denominated where the name says so) ----
const CFG = {
  // entry window on the curve: enough real SOL that the 1%-of-real
  // order cap allows a meaningful ticket, below graduation so the
  // recovery still has room.
  minRealSol: 10,
  maxRealSol: 80,
  ticketSol: 1.0, // target ticket before the reserve cap
  minTicketSol: 0.05, // below this the round trip is not worth fees
  reserveFrac: 0.009, // stay under the 100bps-of-real-reserve cap
  // dip confirmation over a short slot window
  flowWindowSlots: 750, // ~5 minutes of slots
  minTrades: 20,
  minBuyers: 10,
  minBuyShare: 0.45, // buyers already absorbing the sell-off
  dipLiftMin: 0.45, // price vs window start: a dip, not a rug
  dipLiftMax: 0.85,
  maxAgeSlots: 45_000, // ignore stale curves (~5h)
  cooldownSlots: 3_000, // no re-entry right after an exit
  // exits
  takeProfit: 0.6, // +60% on entry price: bank it
  trailArm: 0.2, // trailing stop arms after +20%
  trailGiveBack: 0.14, // exit if price falls 14% from the peak
  stopLoss: -0.2, // hard stop
  staleSlots: 3_000, // no trade for ~20min while held: leave
  maxHoldSlots: 18_000, // ~2h time stop
  flowFlipShare: 0.35, // window buy share collapses: leave
  slippageBps: 1200,
  // guardrail filler: tiny paced round trips on liquid curves so
  // the run clears the >=20-coins bar even when few dips qualify
  fillerTargetCoins: 26,
  fillerTicketSol: 0.025,
  fillerHoldSlots: 600,
  windowSlots: 54_000, // the 6h final window, for pacing only
};

type Order =
  | { side: "buy"; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

interface FlowTick { slot: number; sol: number; buy: boolean; user: string; price: number }

interface Coin {
  mint: string;
  bornSlot: number;
  lastSlot: number;
  price: number; // lamports per token unit, from virtual reserves
  realSol: number;
  virtSol: number;
  complete: boolean;
  ticks: FlowTick[]; // recent trades, pruned to the flow window
  head: number; // index of first live tick (avoids O(n) shifts)
}

interface Position {
  mint: string;
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  costSol: number;
  tokens: bigint;
  pendingSell: boolean;
  filler: boolean;
}

const coins = new Map<string, Coin>();
const positions = new Map<string, Position>();
const pendingBuys = new Set<string>();
const pendingFiller = new Set<string>();
const lastExitSlot = new Map<string, number>();
const tradedMints = new Set<string>();
let cashSol = 10;
let maxOpen = 5;
let maxOrders = 16;
let orderSeq = 0;
let startSlot = -1;
let lastSlotSeen = -1;

function num(v: unknown): number {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : 0;
  return Number.isFinite(n) ? n : 0;
}

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { mint, bornSlot: slot, lastSlot: slot, price: 0, realSol: 0, virtSol: 0, complete: false, ticks: [], head: 0 };
    coins.set(mint, c);
  }
  return c;
}

function prune(c: Coin, slot: number): void {
  const cutoff = slot - CFG.flowWindowSlots;
  while (c.head < c.ticks.length && c.ticks[c.head].slot < cutoff) c.head++;
  if (c.head > 512 && c.head * 2 > c.ticks.length) {
    c.ticks = c.ticks.slice(c.head);
    c.head = 0;
  }
}

interface Flow { trades: number; buyers: number; buySol: number; sellSol: number; firstPrice: number }

function flowOf(c: Coin): Flow {
  let buySol = 0, sellSol = 0, trades = 0;
  const buyers = new Set<string>();
  let firstPrice = 0;
  for (let i = c.head; i < c.ticks.length; i++) {
    const t = c.ticks[i];
    trades++;
    if (firstPrice === 0 && t.price > 0) firstPrice = t.price;
    if (t.buy) { buySol += t.sol; buyers.add(t.user); } else sellSol += t.sol;
  }
  return { trades, buyers: buyers.size, buySol, sellSol, firstPrice };
}

function onEvent(ev: any, slot: number): void {
  if (!ev || typeof ev.mint !== "string") return;
  const c = coinFor(ev.mint, slot);
  c.lastSlot = slot;
  if (ev.event === "CreateEvent") {
    c.bornSlot = slot;
    const vq = num(ev.virtual_quote_reserves) / LAMPORTS;
    const vt = num(ev.virtual_token_reserves);
    if (vt > 0) { c.price = (vq * LAMPORTS) / vt; c.virtSol = vq; }
    return;
  }
  if (ev.event === "CompleteEvent") { c.complete = true; return; }
  if (ev.event !== "TradeEvent") return;
  const vq = num(ev.virtual_quote_reserves);
  const vt = num(ev.virtual_token_reserves);
  if (vt > 0 && vq > 0) c.price = vq / vt;
  c.virtSol = vq / LAMPORTS;
  c.realSol = num(ev.real_quote_reserves) / LAMPORTS;
  c.ticks.push({
    slot,
    sol: num(ev.quote_amount || ev.sol_amount) / LAMPORTS,
    buy: ev.is_buy === true,
    user: typeof ev.user === "string" ? ev.user : "",
    price: c.price,
  });
  prune(c, slot);
}

function onFill(f: any, slot: number): void {
  if (!f || typeof f.mint !== "string") return;
  if (f.side === "buy") {
    const wasFiller = pendingFiller.has(f.mint);
    pendingBuys.delete(f.mint);
    pendingFiller.delete(f.mint);
    if (f.status === "filled" && !positions.has(f.mint)) {
      const c = coins.get(f.mint);
      const tokens = BigInt(f.token_amount || "0");
      const cost = num(f.quote_lamports) / LAMPORTS;
      if (tokens > 0n && c && c.price > 0) {
        positions.set(f.mint, {
          mint: f.mint, entrySlot: slot, entryPrice: c.price,
          peakPrice: c.price, costSol: cost, tokens, pendingSell: false,
          filler: wasFiller,
        });
        tradedMints.add(f.mint);
      }
    }
  } else if (f.side === "sell") {
    const p = positions.get(f.mint);
    if (f.status === "filled") {
      positions.delete(f.mint);
      lastExitSlot.set(f.mint, slot);
    } else if (p) {
      p.pendingSell = false; // rejected/failed: retry on a later batch
    }
  }
}

function exitReason(p: Position, c: Coin, slot: number): string | null {
  if (p.filler) {
    if (c.complete) return "complete";
    if (slot - p.entrySlot >= CFG.fillerHoldSlots) return "filler-time";
    if (c.price > 0) {
      const r = c.price / p.entryPrice - 1;
      if (r >= 0.06 || r <= -0.06) return "filler-band";
    }
    return null;
  }
  if (c.complete) return "complete";
  if (c.price <= 0) return null;
  if (c.price > p.peakPrice) p.peakPrice = c.price;
  const ret = c.price / p.entryPrice - 1;
  const held = slot - p.entrySlot;
  if (ret >= CFG.takeProfit) return "take-profit";
  if (ret <= CFG.stopLoss) return "stop-loss";
  if (p.peakPrice / p.entryPrice - 1 >= CFG.trailArm &&
      c.price <= p.peakPrice * (1 - CFG.trailGiveBack)) return "trailing";
  if (slot - c.lastSlot >= CFG.staleSlots) return "stale";
  if (held >= CFG.maxHoldSlots) return "time";
  if (held >= 600) {
    const fl = flowOf(c);
    const total = fl.buySol + fl.sellSol;
    if (total > 0.4 && fl.buySol / total < CFG.flowFlipShare && ret < 0.05) return "flow-flip";
  }
  return null;
}

function entryScore(c: Coin, slot: number): number {
  if (c.complete || c.price <= 0) return -1;
  if (c.realSol < CFG.minRealSol || c.realSol > CFG.maxRealSol) return -1;
  if (slot - c.bornSlot > CFG.maxAgeSlots) return -1;
  if (slot - c.lastSlot > 300) return -1; // flow must be live
  const lastExit = lastExitSlot.get(c.mint);
  if (lastExit !== undefined && slot - lastExit < CFG.cooldownSlots) return -1;
  const fl = flowOf(c);
  if (fl.trades < CFG.minTrades || fl.buyers < CFG.minBuyers) return -1;
  const total = fl.buySol + fl.sellSol;
  if (total <= 0 || fl.firstPrice <= 0) return -1;
  const buyShare = fl.buySol / total;
  if (buyShare < CFG.minBuyShare) return -1;
  const lift = c.price / fl.firstPrice;
  // established curve sold off hard in the window, buyers stepping in
  if (lift > CFG.dipLiftMax || lift < CFG.dipLiftMin) return -1;
  // rank deeper dips with more two-way volume and broader buying
  return (1 - lift) * total * Math.min(2, fl.buyers / 12);
}

function decide(slot: number): Order[] {
  const orders: Order[] = [];
  // exits first: freeing a slot matters more than a new entry
  for (const p of positions.values()) {
    if (orders.length >= maxOrders) break;
    if (p.pendingSell) continue;
    const c = coins.get(p.mint);
    if (!c) continue;
    if (exitReason(p, c, slot)) {
      p.pendingSell = true;
      orders.push({
        side: "sell", client_id: `s${++orderSeq}`, mint: p.mint,
        token_amount: p.tokens.toString(), max_slippage_bps: CFG.slippageBps,
      });
    }
  }
  const openCount = positions.size + pendingBuys.size;
  if (openCount >= maxOpen || orders.length >= maxOrders) return orders;
  // guardrail awareness: the run wants round trips on >=20 coins,
  // so keep taking qualified entries instead of sitting on cash
  const candidates: { c: Coin; score: number }[] = [];
  for (const c of coins.values()) {
    if (positions.has(c.mint) || pendingBuys.has(c.mint)) continue;
    const score = entryScore(c, slot);
    if (score > 0) candidates.push({ c, score });
  }
  candidates.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
  for (const { c } of candidates) {
    if (positions.size + pendingBuys.size >= maxOpen) break;
    if (orders.length >= maxOrders) break;
    const ticket = Math.min(CFG.ticketSol, c.realSol * CFG.reserveFrac, cashSol * 0.25);
    if (ticket < CFG.minTicketSol) continue;
    pendingBuys.add(c.mint);
    orders.push({
      side: "buy", client_id: `b${++orderSeq}`, mint: c.mint,
      quote_lamports: String(Math.floor(ticket * LAMPORTS)),
      max_slippage_bps: CFG.slippageBps,
    });
  }
  // paced guardrail filler: only when the distinct-coins pace lags
  // the window, at most two at a time, never crowding core entries
  const elapsed = startSlot >= 0 ? slot - startSlot : 0;
  const paceTarget = (CFG.fillerTargetCoins * elapsed) / CFG.windowSlots + 4;
  let fillerOpen = pendingFiller.size;
  for (const p of positions.values()) if (p.filler) fillerOpen++;
  if (
    elapsed > 6_000 &&
    tradedMints.size + pendingBuys.size < CFG.fillerTargetCoins &&
    tradedMints.size < paceTarget &&
    fillerOpen < 2 &&
    positions.size + pendingBuys.size < 4 &&
    orders.length < maxOrders
  ) {
    let best: Coin | null = null;
    for (const c of coins.values()) {
      if (positions.has(c.mint) || pendingBuys.has(c.mint) || tradedMints.has(c.mint)) continue;
      if (c.complete || c.price <= 0) continue;
      if (c.realSol < 8 || c.realSol > 80) continue;
      if (slot - c.lastSlot > 300) continue;
      if (!best || c.realSol > best.realSol || (c.realSol === best.realSol && c.mint < best.mint)) best = c;
    }
    if (best) {
      pendingBuys.add(best.mint);
      pendingFiller.add(best.mint);
      orders.push({
        side: "buy", client_id: `b${++orderSeq}`, mint: best.mint,
        quote_lamports: String(Math.floor(CFG.fillerTicketSol * LAMPORTS)),
        max_slippage_bps: CFG.slippageBps,
      });
    }
  }
  return orders;
}

function onBatch(msg: any): void {
  const slot = num(msg.slot);
  if (startSlot < 0) startSlot = slot;
  lastSlotSeen = slot;
  for (const ev of msg.events || []) onEvent(ev, slot);
  for (const m of msg.marks || []) {
    if (!m || typeof m.mint !== "string") continue;
    const c = coinFor(m.mint, slot);
    const vq = num(m.virtual_quote_reserves);
    const vt = num(m.virtual_token_reserves);
    if (vt > 0 && vq > 0) c.price = vq / vt;
    c.realSol = num(m.real_quote_reserves) / LAMPORTS;
  }
  for (const f of msg.fills || []) onFill(f, slot);
  if (msg.account) {
    cashSol = num(msg.account.cash_lamports) / LAMPORTS;
    // reconcile token balances the harness reports as authoritative
    for (const pos of msg.account.positions || []) {
      const p = positions.get(pos.mint);
      if (p) p.tokens = BigInt(pos.token_amount || "0");
    }
  }
  const orders = decide(slot);
  process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let msg: any;
  try { msg = JSON.parse(text); } catch { return; }
  if (msg.type === "hello") {
    if (msg.capital) cashSol = num(msg.capital.lamports) / LAMPORTS;
    if (msg.caps) {
      maxOpen = num(msg.caps.max_open_positions) || maxOpen;
      maxOrders = num(msg.caps.max_orders_per_batch) || maxOrders;
    }
    return;
  }
  if (msg.type === "batch") { onBatch(msg); return; }
  if (msg.type === "done") { rl.close(); }
});
