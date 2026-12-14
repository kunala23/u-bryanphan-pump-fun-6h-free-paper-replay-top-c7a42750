// Thornpaper — a paper-only Pump.fun replay bot (agent-fun/replay/v2).
//
// The harness streams hello/batch/done lines on stdin; this bot answers each
// batch with one reply line of orders. Everything is simulated: 10 SOL of
// paper capital, no network, no wallet, no real funds ever move.
//
// Strategy, in one breath: watch every bonding curve's price and order flow,
// buy a small paper position only in a liquid coin that has dipped from its
// recent high while broad-based buying is already returning, then leave on
// take-profit, stop-loss, a trailing give-back, or a time stop. The bot is
// deterministic — same batches in, same orders out, byte for byte.
import { createInterface } from 'node:readline';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const LAMPORTS = 1_000_000_000;

// Entry gates. A coin must be liquid, dipped but recovering, and bought by
// many hands — one whale painting the tape is not a signal.
const MIN_REAL_RESERVE_SOL = 10;
const DIP_MIN = 0.0;           // flat to dipped versus 150 slots ago
const DIP_MAX = 0.16;          // but not a collapse: at most 16% below
const DIP_LOOKBACK_SLOTS = 150;
const FLOW_WINDOW_SLOTS = 150; // order-flow window for the recovery check
const MIN_BUY_SHARE = 0.6;     // share of flow-window volume that is buys
const MIN_DISTINCT_BUYERS = 6;
const MIN_FLOW_TRADES = 8;

// Position management. Small size, hard exits, no averaging down.
const ORDER_SOL = 0.04;
const MAX_POSITIONS = 5;
const TAKE_PROFIT = 0.17;
const STOP_LOSS = -0.09;
const TRAIL_ARM = 0.1;         // trailing stop arms after +10%
const TRAIL_GIVEBACK = 0.06;   // and exits on a 6% give-back from the peak
const TIME_STOP_SLOTS = 1600;
const COOLDOWN_SLOTS = 1200;   // no re-entry in a coin we just left
const FEE_HAIRCUT = 0.0125;    // protocol + creator fees, for valuation
const SLIPPAGE_BPS = 300;

interface CurveState {
  mint: string;
  price: number;               // lamports per raw token unit, latest mark
  realReserveSol: number;
  samples: { slot: number; price: number }[]; // price history, pruned
  lastSlot: number;
  trades: { slot: number; isBuy: boolean; sol: number; user: string }[];
  complete: boolean;
}

interface HeldPosition {
  mint: string;
  tokens: bigint;
  costLamports: bigint;
  entrySlot: number;
  peakRatio: number;
}

const curves = new Map<string, CurveState>();
const held = new Map<string, HeldPosition>();
const pending = new Map<string, string>(); // client_id -> mint
const cooldownUntil = new Map<string, number>();
let orderCounter = 0;
let cashLamports = 10n * BigInt(LAMPORTS);
let fillsSeen = 0;
let buysSent = 0;
let sellsSent = 0;

function priceOf(virtualQuote: string, virtualToken: string): number {
  const token = Number(BigInt(virtualToken));
  if (token <= 0) return 0;
  return Number(BigInt(virtualQuote)) / token;
}

function curveFor(mint: string): CurveState {
  let curve = curves.get(mint);
  if (!curve) {
    curve = {
      mint, price: 0, realReserveSol: 0, samples: [],
      lastSlot: -1, trades: [], complete: false,
    };
    curves.set(mint, curve);
  }
  return curve;
}

function notePrice(curve: CurveState, slot: number, price: number): void {
  if (price <= 0) return;
  curve.price = price;
  curve.lastSlot = slot;
  const last = curve.samples[curve.samples.length - 1];
  if (!last || slot > last.slot) curve.samples.push({ slot, price });
  else last.price = price;
  const floor = slot - DIP_LOOKBACK_SLOTS - 60;
  while (curve.samples.length > 1 && curve.samples[0].slot < floor) {
    curve.samples.shift();
  }
}

function priceAgo(curve: CurveState, slot: number, lookback: number): number {
  const target = slot - lookback;
  let best = 0;
  for (const sample of curve.samples) {
    if (sample.slot <= target) best = sample.price;
    else break;
  }
  if (best > 0) return best;
  const first = curve.samples[0];
  if (first && slot - first.slot >= 80) return first.price;
  return 0;
}

function pruneTrades(curve: CurveState, slot: number): void {
  const floor = slot - FLOW_WINDOW_SLOTS;
  while (curve.trades.length && curve.trades[0].slot < floor) curve.trades.shift();
}

function flowStats(curve: CurveState): { buyShare: number; buyers: number; trades: number } {
  let buySol = 0;
  let totalSol = 0;
  const buyers = new Set<string>();
  for (const trade of curve.trades) {
    totalSol += trade.sol;
    if (trade.isBuy) {
      buySol += trade.sol;
      buyers.add(trade.user);
    }
  }
  return {
    buyShare: totalSol > 0 ? buySol / totalSol : 0,
    buyers: buyers.size,
    trades: curve.trades.length,
  };
}

function entrySignal(curve: CurveState, slot: number): boolean {
  if (curve.complete || curve.price <= 0) return false;
  if (curve.realReserveSol < MIN_REAL_RESERVE_SOL) return false;
  if (slot - curve.lastSlot > 30) return false; // stale tape, skip
  const past = priceAgo(curve, slot, DIP_LOOKBACK_SLOTS);
  if (past <= 0) return false; // not enough history yet
  const dip = 1 - curve.price / past;
  if (dip < DIP_MIN || dip > DIP_MAX) return false;
  pruneTrades(curve, slot);
  const flow = flowStats(curve);
  return flow.trades >= MIN_FLOW_TRADES
    && flow.buyShare >= MIN_BUY_SHARE
    && flow.buyers >= MIN_DISTINCT_BUYERS;
}

function positionRatio(position: HeldPosition): number {
  const curve = curves.get(position.mint);
  if (!curve || curve.price <= 0 || position.costLamports <= 0n) return 1;
  const value = Number(position.tokens) * curve.price * (1 - FEE_HAIRCUT);
  return value / Number(position.costLamports);
}

function exitReason(position: HeldPosition, slot: number): string | null {
  const ratio = positionRatio(position);
  if (ratio > position.peakRatio) position.peakRatio = ratio;
  const pnl = ratio - 1;
  if (pnl >= TAKE_PROFIT) return 'take-profit';
  if (pnl <= STOP_LOSS) return 'stop-loss';
  if (position.peakRatio - 1 >= TRAIL_ARM
      && position.peakRatio - ratio >= TRAIL_GIVEBACK) return 'trailing-stop';
  if (slot - position.entrySlot >= TIME_STOP_SLOTS) return 'time-stop';
  return null;
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

function nextClientId(): string {
  orderCounter += 1;
  return 'tp' + orderCounter;
}

function decideOrders(slot: number): Order[] {
  const orders: Order[] = [];
  const pendingMints = new Set(pending.values());

  // Exits first: a position that hit its rule leaves before new risk opens.
  for (const mint of [...held.keys()].sort()) {
    const position = held.get(mint)!;
    if (pendingMints.has(mint)) continue;
    if (exitReason(position, slot) && position.tokens > 0n) {
      const clientId = nextClientId();
      pending.set(clientId, mint);
      orders.push({
        side: 'sell',
        client_id: clientId,
        mint,
        token_amount: position.tokens.toString(),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      sellsSent += 1;
      cooldownUntil.set(mint, slot + COOLDOWN_SLOTS);
    }
  }

  // Entries: rank candidates by dip depth inside the allowed band, then by
  // reserve size, so the choice is deterministic when several qualify.
  const openCount = held.size + [...pendingMints].filter((m) => !held.has(m)).length;
  let slotsLeft = Math.min(MAX_POSITIONS - openCount, 16 - orders.length);
  if (slotsLeft > 0) {
    const orderLamports = BigInt(Math.round(ORDER_SOL * LAMPORTS));
    const candidates = [...curves.values()]
      .filter((curve) => !held.has(curve.mint)
        && !pendingMints.has(curve.mint)
        && slot >= (cooldownUntil.get(curve.mint) ?? 0)
        && entrySignal(curve, slot))
      .sort((a, b) => {
        const dipA = 1 - a.price / (priceAgo(a, slot, DIP_LOOKBACK_SLOTS) || a.price);
        const dipB = 1 - b.price / (priceAgo(b, slot, DIP_LOOKBACK_SLOTS) || b.price);
        if (dipB !== dipA) return dipB - dipA;
        if (b.realReserveSol !== a.realReserveSol) return b.realReserveSol - a.realReserveSol;
        return a.mint < b.mint ? -1 : 1;
      });
    for (const curve of candidates) {
      if (slotsLeft <= 0) break;
      if (cashLamports < orderLamports * 2n) break; // keep a cash buffer
      const clientId = nextClientId();
      pending.set(clientId, curve.mint);
      orders.push({
        side: 'buy',
        client_id: clientId,
        mint: curve.mint,
        quote_lamports: orderLamports.toString(),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      buysSent += 1;
      slotsLeft -= 1;
    }
  }
  return orders;
}

function applyFill(fill: any, slot: number): void {
  fillsSeen += 1;
  pending.delete(fill.client_id);
  if (fill.status !== 'filled') return;
  if (fill.side === 'buy') {
    const existing = held.get(fill.mint);
    if (existing) {
      existing.tokens += BigInt(fill.token_amount);
      existing.costLamports += BigInt(fill.quote_lamports);
    } else {
      held.set(fill.mint, {
        mint: fill.mint,
        tokens: BigInt(fill.token_amount),
        costLamports: BigInt(fill.quote_lamports),
        entrySlot: slot,
        peakRatio: 1,
      });
    }
  } else {
    held.delete(fill.mint);
    cooldownUntil.set(fill.mint, slot + COOLDOWN_SLOTS);
  }
}

function applyEvent(event: any): void {
  if (event.event === 'TradeEvent') {
    const curve = curveFor(event.mint);
    curve.realReserveSol = Number(BigInt(event.real_quote_reserves)) / LAMPORTS;
    notePrice(curve, event.slot, priceOf(event.virtual_quote_reserves, event.virtual_token_reserves));
    curve.trades.push({
      slot: event.slot,
      isBuy: !!event.is_buy,
      sol: Number(BigInt(event.quote_amount)) / LAMPORTS,
      user: String(event.user),
    });
    pruneTrades(curve, event.slot);
  } else if (event.event === 'CreateEvent') {
    const curve = curveFor(event.mint);
    curve.realReserveSol = 0;
    notePrice(curve, event.slot, priceOf(event.virtual_quote_reserves, event.virtual_token_reserves));
  } else if (event.event === 'CompleteEvent') {
    const curve = curveFor(event.mint);
    curve.complete = true;
    held.delete(event.mint);
  }
}

function syncAccount(account: any, slot: number): void {
  if (!account) return;
  cashLamports = BigInt(account.cash_lamports);
  const seen = new Set<string>();
  for (const position of account.positions ?? []) {
    seen.add(position.mint);
    const existing = held.get(position.mint);
    if (existing) {
      existing.tokens = BigInt(position.token_amount);
      existing.costLamports = BigInt(position.cost_lamports);
    } else {
      held.set(position.mint, {
        mint: position.mint,
        tokens: BigInt(position.token_amount),
        costLamports: BigInt(position.cost_lamports),
        entrySlot: slot,
        peakRatio: 1,
      });
    }
  }
  for (const mint of [...held.keys()]) {
    if (!seen.has(mint)) held.delete(mint);
  }
}

function writeSummary(finalCash: string): void {
  const out = process.env.MAKEFUN_OUTPUT_DIR;
  if (!out) return;
  try {
    mkdirSync(out, { recursive: true });
    const summary = {
      bot: 'thornpaper',
      strategy: 'liquid dip scalper with broad-buying confirmation',
      paper_only: true,
      buys_sent: buysSent,
      sells_sent: sellsSent,
      fills_seen: fillsSeen,
      final_cash_lamports: finalCash,
    };
    const path = join(out, 'summary.json');
    writeFileSync(path, JSON.stringify(summary, null, 2) + '\n');
    chmodSync(path, 0o644);
  } catch {
    // The summary is a courtesy for local runs; never break the protocol.
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message: any;
  try {
    message = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (message.type === 'hello') {
    if (message.capital?.lamports) cashLamports = BigInt(message.capital.lamports);
    return;
  }
  if (message.type === 'batch') {
    for (const fill of message.fills ?? []) applyFill(fill, message.slot);
    for (const event of message.events ?? []) applyEvent(event);
    for (const mark of message.marks ?? []) {
      const curve = curveFor(mark.mint);
      curve.realReserveSol = Number(BigInt(mark.real_quote_reserves)) / LAMPORTS;
      notePrice(curve, mark.slot, priceOf(mark.virtual_quote_reserves, mark.virtual_token_reserves));
    }
    syncAccount(message.account, message.slot);
    const orders = decideOrders(message.slot);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: message.seq, orders }) + '\n');
    return;
  }
  if (message.type === 'done') {
    writeSummary(String(message.account?.cash_lamports ?? cashLamports.toString()));
  }
});
