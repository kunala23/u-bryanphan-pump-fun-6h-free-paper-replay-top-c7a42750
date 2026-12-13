// Paper-only Pump.fun replay bot (agent-fun/replay/v2).
// Deterministic dip scalper: it reads hello/batch/done lines, tracks each
// bonding curve's price and recent order flow, buys small paper positions in
// liquid coins that dipped recently while broad-based buying returns, and
// exits on take-profit, stop-loss,
// trailing give-back, or a time stop. No network, no wallet, no real funds:
// every order is a simulated reply to the replay harness.
import { createInterface } from 'node:readline';
import { mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

const SOL = 1_000_000_000;
const PARAMS = {
  minRealSol: 15,         // curve must already hold this much real SOL
  maxRealSol: 80,         // stay away from near-graduation curves
  minTrades: 40,          // some history before trusting flow
  minAgeSlots: 40,
  maxAgeSlots: 12000,
  lookbackSlots: 150,     // dip window
  minMomentum: -0.15,     // price dipped, but is not in free fall
  maxMomentum: 0.05,      // and has not already bounced away
  minBuyShare: 0.62,      // share of recent volume that is buys
  minRecentBuyers: 7,     // distinct recent buyers (broad, not one wallet)
  recentTrades: 24,       // flow window size, in trades
  sizeSol: 0.06,          // target paper size per position (small: less curve impact)
  reserveShare: 0.009,    // stay under the 1%-of-real-reserve order cap
  minSizeSol: 0.02,       // comfortably above the 0.01 SOL round-trip bar
  takeProfit: 1.20,
  stopLoss: 0.90,
  trailArm: 1.10,         // trailing stop arms after +10%
  trailGiveBack: 0.06,    // exit if price falls 6% from the peak
  maxHoldSlots: 1600,
  slippageBps: 900,
  maxPositions: 5,
};

type Coin = {
  mint: string;
  createdSlot: number | null;
  price: number;
  realSol: number;
  trades: number;
  complete: boolean;
  history: Array<{ slot: number; price: number }>;
  flow: Array<{ buy: boolean; sol: number; user: string }>;
  entered: boolean;
  peakRatio: number;
  entrySlot: number;
};

const coins = new Map<string, Coin>();
let cashLamports = 0;
let positions = new Map<string, { tokens: bigint; cost: bigint }>();
const pendingBuys = new Set<string>();
const pendingSells = new Set<string>();
let orderSeq = 0;
let batches = 0;
let ordersSent = 0;

function coin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, createdSlot: null, price: 0, realSol: 0, trades: 0, complete: false,
      history: [], flow: [], entered: false, peakRatio: 1, entrySlot: slot,
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(virtualQuote: string, virtualToken: string): number {
  const q = Number(BigInt(virtualQuote));
  const t = Number(BigInt(virtualToken));
  return t > 0 ? q / t : 0;
}

function applyEvent(e: any): void {
  const c = coin(e.mint, e.slot);
  if (e.event === 'CreateEvent') {
    c.createdSlot = e.slot;
    c.price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
    c.realSol = 0;
  } else if (e.event === 'TradeEvent') {
    c.price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
    c.realSol = Number(BigInt(e.real_quote_reserves)) / SOL;
    c.trades += 1;
    c.flow.push({ buy: !!e.is_buy, sol: Number(BigInt(e.quote_amount ?? e.sol_amount)) / SOL, user: e.user });
    if (c.flow.length > PARAMS.recentTrades) c.flow.shift();
    const last = c.history[c.history.length - 1];
    if (!last || e.slot - last.slot >= 10) {
      c.history.push({ slot: e.slot, price: c.price });
      if (c.history.length > 400) c.history.shift();
    } else {
      last.price = c.price;
    }
  } else if (e.event === 'CompleteEvent') {
    c.complete = true;
  }
}

function momentum(c: Coin, slot: number): number | null {
  const target = slot - PARAMS.lookbackSlots;
  let base: number | null = null;
  for (const h of c.history) {
    if (h.slot <= target) base = h.price;
    else break;
  }
  if (base === null || base <= 0 || c.price <= 0) return null;
  return c.price / base - 1;
}

function flowStats(c: Coin): { buyShare: number; buyers: number } {
  let buy = 0, total = 0;
  const buyers = new Set<string>();
  for (const f of c.flow) {
    total += f.sol;
    if (f.buy) { buy += f.sol; buyers.add(f.user); }
  }
  return { buyShare: total > 0 ? buy / total : 0, buyers: buyers.size };
}

function decide(slot: number, touched: Set<string>): any[] {
  const orders: any[] = [];

  // Exits first: protect paper capital before looking for new entries.
  for (const [mint, pos] of positions) {
    if (pendingSells.has(mint)) continue;
    const c = coins.get(mint);
    if (!c || c.price <= 0 || pos.tokens <= 0n) continue;
    const entryPrice = Number(pos.cost) / Number(pos.tokens);
    if (entryPrice <= 0) continue;
    const ratio = c.price / entryPrice;
    if (ratio > c.peakRatio) c.peakRatio = ratio;
    const held = slot - c.entrySlot;
    const trailing = c.peakRatio >= PARAMS.trailArm && ratio <= c.peakRatio * (1 - PARAMS.trailGiveBack);
    if (ratio >= PARAMS.takeProfit || ratio <= PARAMS.stopLoss || trailing || held >= PARAMS.maxHoldSlots || c.complete) {
      orders.push({
        side: 'sell', client_id: `s${++orderSeq}`, mint,
        token_amount: pos.tokens.toString(), max_slippage_bps: PARAMS.slippageBps,
      });
      pendingSells.add(mint);
    }
  }

  // Entries: rank touched coins by momentum quality, fill free slots.
  const committed = new Set<string>([...positions.keys(), ...pendingBuys]);
  let free = PARAMS.maxPositions - committed.size;
  if (free <= 0) return orders;
  const candidates: Array<{ c: Coin; score: number; sizeSol: number }> = [];
  for (const mint of touched) {
    const c = coins.get(mint);
    if (!c || c.complete || c.entered || committed.has(mint)) continue;
    if (c.createdSlot === null) continue;
    const age = slot - c.createdSlot;
    if (age < PARAMS.minAgeSlots || age > PARAMS.maxAgeSlots) continue;
    if (c.trades < PARAMS.minTrades) continue;
    if (c.realSol < PARAMS.minRealSol || c.realSol > PARAMS.maxRealSol) continue;
    const mom = momentum(c, slot);
    if (mom === null || mom < PARAMS.minMomentum || mom > PARAMS.maxMomentum) continue;
    const { buyShare, buyers } = flowStats(c);
    if (buyShare < PARAMS.minBuyShare || buyers < PARAMS.minRecentBuyers) continue;
    const sizeSol = Math.min(PARAMS.sizeSol, c.realSol * PARAMS.reserveShare);
    if (sizeSol < PARAMS.minSizeSol) continue;
    const score = (0.05 - mom) * buyShare * Math.min(buyers, 16);
    candidates.push({ c, score, sizeSol });
  }
  candidates.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
  for (const { c, sizeSol } of candidates) {
    if (free <= 0 || orders.length >= 16) break;
    const lamports = BigInt(Math.floor(sizeSol * SOL));
    if (lamports > BigInt(Math.floor(cashLamports * 0.2))) continue;
    orders.push({
      side: 'buy', client_id: `b${++orderSeq}`, mint: c.mint,
      quote_lamports: lamports.toString(), max_slippage_bps: PARAMS.slippageBps,
    });
    pendingBuys.add(c.mint);
    c.entered = true;
    c.peakRatio = 1;
    c.entrySlot = slot;
    free -= 1;
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    cashLamports = Number(BigInt(msg.capital.lamports));
  } else if (msg.type === 'batch') {
    batches += 1;
    for (const f of msg.fills ?? []) {
      pendingBuys.delete(f.mint);
      pendingSells.delete(f.mint);
    }
    cashLamports = Number(BigInt(msg.account.cash_lamports));
    positions = new Map();
    for (const p of msg.account.positions ?? []) {
      const tokens = BigInt(p.token_amount);
      if (tokens > 0n) positions.set(p.mint, { tokens, cost: BigInt(p.cost_lamports) });
    }
    for (const m of msg.marks ?? []) {
      const c = coin(m.mint, msg.slot);
      c.price = priceOf(m.virtual_quote_reserves, m.virtual_token_reserves);
      c.realSol = Number(BigInt(m.real_quote_reserves)) / SOL;
    }
    const touched = new Set<string>();
    for (const e of msg.events ?? []) {
      applyEvent(e);
      if (e.event === 'TradeEvent') touched.add(e.mint);
    }
    const orders = decide(msg.slot, touched);
    ordersSent += orders.length;
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    const outDir = process.env.MAKEFUN_OUTPUT_DIR;
    if (outDir) {
      try {
        mkdirSync(outDir, { recursive: true });
        const file = join(outDir, 'summary.json');
        writeFileSync(file, JSON.stringify({ batches, ordersSent, coinsSeen: coins.size }) + '\n');
        chmodSync(file, 0o644);
      } catch { /* diagnostics only; never fail the run for it */ }
    }
    break;
  }
}
