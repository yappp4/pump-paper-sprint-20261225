// Dip-absorption paper trader for the pump.fun 6-hour replay.
//
// Idea in one line: established bonding curves that just got sold down hard
// while many distinct buyers are absorbing the flow tend to bounce; buy that
// dip with a small, reserve-relative ticket, then leave on strength, on a
// trailing giveback, or when the tape goes quiet. A separate paced filler
// lane keeps the distinct-coin round-trip guardrail reachable without ever
// crowding the core book.
//
// Protocol: agent-fun/replay/v2, newline-delimited JSON on stdin/stdout.
// Everything here is deterministic: no wall clock, no randomness, and every
// ranking ends in a lexicographic mint tie-break so two runs agree exactly.

import { createInterface } from "node:readline";

const LAMPORTS_PER_SOL = 1_000_000_000;

// Slot clock: Solana targets ~400ms per slot, so these spans are approximate
// durations expressed in the only clock the replay gives us.
const FLOW_WINDOW_SLOTS = 750; // ~5 minutes of tape for dip detection
const CORE_TIME_STOP_SLOTS = 18_000; // ~2 hours maximum core hold
const FILLER_TIME_STOP_SLOTS = 1_800; // ~12 minutes maximum filler hold
const REENTRY_COOLDOWN_SLOTS = 4_500; // ~30 minutes before a mint is eligible again
const SIX_HOUR_SLOTS = 54_000; // the full replay window, for filler pacing
const STALE_SLOTS = 900; // no fresh trade for ~6 minutes means a dead tape

// Core dip-entry filters.
const CORE_REAL_MIN_SOL = 10;
const CORE_REAL_MAX_SOL = 80;
const DIP_RATIO_LOW = 0.45; // price now vs price at window start
const DIP_RATIO_HIGH = 0.85;
const MIN_DISTINCT_BUYERS = 10;
const MIN_BUY_SHARE = 0.45;
const TICKET_BPS_OF_REAL = 90; // 0.9% of real reserve, under the 100bps cap
const TICKET_CAP_SOL = 0.8;

// Filler lane: tiny tickets on liquid curves, only to keep pace.
const FILLER_REAL_MIN_SOL = 8;
const FILLER_REAL_MAX_SOL = 80;
const FILLER_TICKET_SOL = 0.025;
const FILLER_TARGET_COINS = 26;
const FILLER_MAX_OPEN = 2;
const FILLER_FRESH_SLOTS = 300; // last trade must be this recent

// Exit rules.
const TAKE_PROFIT = 1.6; // +60%
const STOP_LOSS = 0.8; // -20%
const TRAIL_ARM = 1.2; // trailing only arms after +20%
const TRAIL_GIVEBACK = 0.86; // then exit on a 14% fall from the peak
const FILLER_TAKE = 1.12;
const FILLER_STOP = 0.88;

const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 800;

type TradePrint = {
  slot: number;
  price: number;
  isBuy: boolean;
  user: string;
};

type CurveState = {
  mint: string;
  realQuote: number; // lamports, as a float for ratio maths
  virtualQuote: number;
  virtualToken: number;
  lastTradeSlot: number;
  completed: boolean;
  prints: TradePrint[];
};

type Holding = {
  mint: string;
  lane: "core" | "filler";
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  lastTradeSlotSeen: number;
};

type Order = Record<string, unknown>;

const curves = new Map<string, CurveState>();
const holdings = new Map<string, Holding>();
const pendingBuys = new Map<string, "core" | "filler">();
const pendingSells = new Set<string>();
const cooldownUntil = new Map<string, number>();
const boughtEnough = new Set<string>(); // filled buys of at least 0.01 SOL
const soldAfterBuy = new Set<string>(); // filled sells on those mints
const fillerAttempted = new Set<string>();

let maxOpenPositions = 5;
let maxOrdersPerBatch = 16;
let firstSlotSeen: number | null = null;
let orderCounter = 0;

function priceOf(curve: CurveState): number {
  if (curve.virtualToken <= 0) return 0;
  return curve.virtualQuote / curve.virtualToken;
}

function curveFor(mint: string): CurveState {
  let curve = curves.get(mint);
  if (!curve) {
    curve = {
      mint,
      realQuote: 0,
      virtualQuote: 0,
      virtualToken: 0,
      lastTradeSlot: -1,
      completed: false,
      prints: [],
    };
    curves.set(mint, curve);
  }
  return curve;
}

function ingestEvent(ev: any): void {
  if (!ev || typeof ev.mint !== "string") return;
  const curve = curveFor(ev.mint);
  if (ev.event === "CompleteEvent") {
    curve.completed = true;
    return;
  }
  if (ev.event !== "TradeEvent") return;
  curve.virtualQuote = Number(ev.virtual_quote_reserves ?? ev.virtual_sol_reserves ?? 0);
  curve.virtualToken = Number(ev.virtual_token_reserves ?? 0);
  curve.realQuote = Number(ev.real_quote_reserves ?? ev.real_sol_reserves ?? 0);
  const slot = Number(ev.slot ?? 0);
  curve.lastTradeSlot = Math.max(curve.lastTradeSlot, slot);
  const price = priceOf(curve);
  if (price > 0) {
    curve.prints.push({ slot, price, isBuy: Boolean(ev.is_buy), user: String(ev.user ?? "") });
  }
}

function ingestMark(mark: any): void {
  if (!mark || typeof mark.mint !== "string") return;
  const curve = curveFor(mark.mint);
  curve.virtualQuote = Number(mark.virtual_quote_reserves ?? curve.virtualQuote);
  curve.virtualToken = Number(mark.virtual_token_reserves ?? curve.virtualToken);
  curve.realQuote = Number(mark.real_quote_reserves ?? curve.realQuote);
}

function prunePrints(curve: CurveState, nowSlot: number): void {
  const cutoff = nowSlot - FLOW_WINDOW_SLOTS;
  let drop = 0;
  while (drop < curve.prints.length && curve.prints[drop].slot < cutoff) drop += 1;
  if (drop > 0) curve.prints.splice(0, drop);
}

function ingestFill(fill: any, nowSlot: number): void {
  if (!fill || typeof fill.mint !== "string") return;
  const mint: string = fill.mint;
  if (fill.side === "buy") {
    const lane = pendingBuys.get(mint) ?? "core";
    pendingBuys.delete(mint);
    if (fill.status === "filled") {
      if (Number(fill.quote_lamports ?? 0) >= 10_000_000) boughtEnough.add(mint);
      const curve = curves.get(mint);
      const tokens = Number(fill.token_amount ?? 0);
      const spent = Number(fill.quote_lamports ?? 0);
      const entryPrice = tokens > 0 ? spent / tokens : curve ? priceOf(curve) : 0;
      holdings.set(mint, {
        mint,
        lane,
        entrySlot: nowSlot,
        entryPrice,
        peakPrice: entryPrice,
        lastTradeSlotSeen: curve ? curve.lastTradeSlot : nowSlot,
      });
    } else {
      cooldownUntil.set(mint, nowSlot + 750);
    }
  } else if (fill.side === "sell") {
    pendingSells.delete(mint);
    if (fill.status === "filled") {
      if (boughtEnough.has(mint)) soldAfterBuy.add(mint);
      holdings.delete(mint);
      cooldownUntil.set(mint, nowSlot + REENTRY_COOLDOWN_SLOTS);
    }
  }
}

// ---------------------------------------------------------------------------
// Exits. Checked before any new entry so a batch never both sells a mint and
// buys it back, and so freed slots are visible to the entry scan below.
// ---------------------------------------------------------------------------

function flowStats(curve: CurveState): { buyers: number; buyShare: number; prints: number } {
  const distinct = new Set<string>();
  let buys = 0;
  for (const print of curve.prints) {
    if (print.isBuy) {
      buys += 1;
      if (print.user) distinct.add(print.user);
    }
  }
  const total = curve.prints.length;
  return { buyers: distinct.size, buyShare: total > 0 ? buys / total : 0, prints: total };
}

function shouldExit(holding: Holding, curve: CurveState | undefined, nowSlot: number): boolean {
  if (!curve || curve.completed) return true;
  const price = priceOf(curve);
  if (price <= 0 || holding.entryPrice <= 0) return false;
  if (price > holding.peakPrice) holding.peakPrice = price;
  const ratio = price / holding.entryPrice;
  const heldSlots = nowSlot - holding.entrySlot;
  const quietSlots = nowSlot - curve.lastTradeSlot;

  if (holding.lane === "filler") {
    if (ratio >= FILLER_TAKE || ratio <= FILLER_STOP) return true;
    if (heldSlots >= FILLER_TIME_STOP_SLOTS) return true;
    if (quietSlots >= STALE_SLOTS && heldSlots >= 450) return true;
    return false;
  }

  if (ratio >= TAKE_PROFIT) return true;
  if (ratio <= STOP_LOSS) return true;
  const peakRatio = holding.peakPrice / holding.entryPrice;
  if (peakRatio >= TRAIL_ARM && price <= holding.peakPrice * TRAIL_GIVEBACK) return true;
  if (heldSlots >= CORE_TIME_STOP_SLOTS) return true;
  // Stale tape: nothing has traded for a while, so the bounce thesis is dead
  // and the slot in the book is worth more than the position.
  if (quietSlots >= STALE_SLOTS && heldSlots >= 750) return true;
  // Flow flip: sellers have taken over the recent tape while we are under
  // water, which is exactly the absorption failure this strategy fears.
  const stats = flowStats(curve);
  if (stats.prints >= 12 && stats.buyShare < 0.3 && ratio < 0.95 && heldSlots >= 375) return true;
  return false;
}

function nextClientId(tag: string): string {
  orderCounter += 1;
  return `${tag}-${orderCounter}`;
}

function collectExits(positions: any[], nowSlot: number, orders: Order[]): void {
  const sorted = [...positions].sort((a, b) => String(a.mint).localeCompare(String(b.mint)));
  for (const position of sorted) {
    if (orders.length >= maxOrdersPerBatch) return;
    const mint = String(position.mint);
    if (pendingSells.has(mint)) continue;
    const tokens = String(position.token_amount ?? "0");
    if (tokens === "0") continue;
    let holding = holdings.get(mint);
    if (!holding) {
      // A position we have no record of (should not happen): adopt it as a
      // core holding priced at its average cost so exits still apply.
      const curve = curves.get(mint);
      const tokenCount = Number(tokens);
      const cost = Number(position.cost_lamports ?? 0);
      const entryPrice = tokenCount > 0 ? cost / tokenCount : curve ? priceOf(curve) : 0;
      holding = {
        mint,
        lane: "core",
        entrySlot: nowSlot,
        entryPrice,
        peakPrice: entryPrice,
        lastTradeSlotSeen: curve ? curve.lastTradeSlot : nowSlot,
      };
      holdings.set(mint, holding);
    }
    if (shouldExit(holding, curves.get(mint), nowSlot)) {
      pendingSells.add(mint);
      orders.push({
        side: "sell",
        client_id: nextClientId("x"),
        mint,
        token_amount: tokens,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Core entries: the dip-absorption scan.
// ---------------------------------------------------------------------------

type Candidate = { mint: string; score: number; ticketLamports: number };

function scanCoreCandidates(nowSlot: number, cashLamports: number): Candidate[] {
  const found: Candidate[] = [];
  for (const curve of curves.values()) {
    if (curve.completed) continue;
    if (holdings.has(curve.mint) || pendingBuys.has(curve.mint) || pendingSells.has(curve.mint)) continue;
    if ((cooldownUntil.get(curve.mint) ?? 0) > nowSlot) continue;
    const realSol = curve.realQuote / LAMPORTS_PER_SOL;
    if (realSol < CORE_REAL_MIN_SOL || realSol > CORE_REAL_MAX_SOL) continue;
    prunePrints(curve, nowSlot);
    if (curve.prints.length < 15) continue;
    const windowStartPrice = curve.prints[0].price;
    const price = priceOf(curve);
    if (windowStartPrice <= 0 || price <= 0) continue;
    const dipRatio = price / windowStartPrice;
    if (dipRatio < DIP_RATIO_LOW || dipRatio > DIP_RATIO_HIGH) continue;
    const stats = flowStats(curve);
    if (stats.buyers < MIN_DISTINCT_BUYERS) continue;
    if (stats.buyShare < MIN_BUY_SHARE) continue;
    // Ticket: 0.9% of the real reserve, capped, and never more than a
    // quarter of remaining cash so five slots can always be filled.
    let ticket = Math.floor((curve.realQuote * TICKET_BPS_OF_REAL) / 10_000);
    ticket = Math.min(ticket, Math.floor(TICKET_CAP_SOL * LAMPORTS_PER_SOL));
    ticket = Math.min(ticket, Math.floor(cashLamports / 4));
    if (ticket < 10_000_000) continue;
    // Deeper dip plus broader absorption ranks first.
    const score = (1 - dipRatio) * 2 + stats.buyShare + Math.min(stats.buyers, 40) / 100;
    found.push({ mint: curve.mint, score, ticketLamports: ticket });
  }
  found.sort((a, b) => b.score - a.score || a.mint.localeCompare(b.mint));
  return found;
}

// ---------------------------------------------------------------------------
// Filler lane: paced against the six-hour window so the round-trip guardrail
// is met by small, liquid, short-lived tickets instead of a late scramble.
// ---------------------------------------------------------------------------

function fillerPaceBehind(nowSlot: number): boolean {
  if (firstSlotSeen === null) return false;
  const elapsed = Math.min(nowSlot - firstSlotSeen, SIX_HOUR_SLOTS);
  const expectedByNow = (FILLER_TARGET_COINS * elapsed) / SIX_HOUR_SLOTS;
  const inFlight = [...holdings.values()].filter((h) => h.lane === "filler").length + pendingBuys.size;
  return soldAfterBuy.size + inFlight < expectedByNow;
}

function scanFillerCandidate(nowSlot: number): string | null {
  const liquid: { mint: string; realSol: number }[] = [];
  for (const curve of curves.values()) {
    if (curve.completed) continue;
    if (holdings.has(curve.mint) || pendingBuys.has(curve.mint) || pendingSells.has(curve.mint)) continue;
    if (fillerAttempted.has(curve.mint) || soldAfterBuy.has(curve.mint)) continue;
    if ((cooldownUntil.get(curve.mint) ?? 0) > nowSlot) continue;
    const realSol = curve.realQuote / LAMPORTS_PER_SOL;
    if (realSol < FILLER_REAL_MIN_SOL || realSol > FILLER_REAL_MAX_SOL) continue;
    if (nowSlot - curve.lastTradeSlot > FILLER_FRESH_SLOTS) continue;
    liquid.push({ mint: curve.mint, realSol });
  }
  // Deepest reserve first (cheapest round trip), mint order breaks ties.
  liquid.sort((a, b) => b.realSol - a.realSol || a.mint.localeCompare(b.mint));
  return liquid.length > 0 ? liquid[0].mint : null;
}

// ---------------------------------------------------------------------------
// Batch handling and the stdin/stdout loop.
// ---------------------------------------------------------------------------

function openSlotCount(positions: any[]): number {
  // Positions on the account plus buys already sent but not yet filled.
  // Sells in flight still occupy their slot until the fill lands.
  return positions.length + pendingBuys.size;
}

function handleBatch(msg: any): Order[] {
  const nowSlot = Number(msg.slot ?? 0);
  if (firstSlotSeen === null) firstSlotSeen = nowSlot;
  for (const ev of msg.events ?? []) ingestEvent(ev);
  for (const mark of msg.marks ?? []) ingestMark(mark);
  for (const fill of msg.fills ?? []) ingestFill(fill, nowSlot);

  const account = msg.account ?? {};
  const positions: any[] = Array.isArray(account.positions) ? account.positions : [];
  let cash = Number(account.cash_lamports ?? 0);
  const orders: Order[] = [];

  collectExits(positions, nowSlot, orders);

  // Core entries get first claim on free slots and cash.
  const coreCandidates = scanCoreCandidates(nowSlot, cash);
  for (const candidate of coreCandidates) {
    if (orders.length >= maxOrdersPerBatch) break;
    if (openSlotCount(positions) >= maxOpenPositions) break;
    if (candidate.ticketLamports > cash) continue;
    pendingBuys.set(candidate.mint, "core");
    cash -= candidate.ticketLamports;
    orders.push({
      side: "buy",
      client_id: nextClientId("c"),
      mint: candidate.mint,
      quote_lamports: String(candidate.ticketLamports),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
  }

  // Filler only when pacing says we are behind, at most two open, and never
  // taking the last free slot away from a future core dip.
  const fillerOpen =
    [...holdings.values()].filter((h) => h.lane === "filler").length +
    [...pendingBuys.values()].filter((lane) => lane === "filler").length;
  const fillerTicket = Math.floor(FILLER_TICKET_SOL * LAMPORTS_PER_SOL);
  if (
    orders.length < maxOrdersPerBatch &&
    fillerOpen < FILLER_MAX_OPEN &&
    openSlotCount(positions) < maxOpenPositions - 1 &&
    cash > fillerTicket * 4 &&
    soldAfterBuy.size < FILLER_TARGET_COINS &&
    fillerPaceBehind(nowSlot)
  ) {
    const mint = scanFillerCandidate(nowSlot);
    if (mint) {
      fillerAttempted.add(mint);
      pendingBuys.set(mint, "filler");
      orders.push({
        side: "buy",
        client_id: nextClientId("f"),
        mint,
        quote_lamports: String(fillerTicket),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    }
  }

  return orders;
}

function handleHello(msg: any): void {
  const caps = msg.caps ?? {};
  if (Number.isFinite(caps.max_open_positions)) maxOpenPositions = Number(caps.max_open_positions);
  if (Number.isFinite(caps.max_orders_per_batch)) maxOrdersPerBatch = Number(caps.max_orders_per_batch);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line: string) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: any;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.type === "hello") {
    handleHello(msg);
    return;
  }
  if (msg.type === "batch") {
    let orders: Order[] = [];
    try {
      orders = handleBatch(msg);
    } catch {
      orders = [];
    }
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    return;
  }
  // "done" needs no reply; the harness closes the pipe after it.
});
