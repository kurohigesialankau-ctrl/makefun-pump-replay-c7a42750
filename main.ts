// RunnerHarvest Replay: a deterministic paper-trading bot for the
// agent-fun/replay/v2 hello/batch/orders protocol.
//
// Idea: on a pump.fun bonding curve the price multiple over the create
// price is readable from virtual reserves alone. The curve starts with
// 30 SOL of virtual quote and is constant-product, so
// multiple = (virtualQuoteSol / 30)^2, topping out near 14.7x when the
// curve completes. Almost every coin dies near 1x. The coins that grind
// to 6-12x have a real crowd behind them and often keep grinding; that
// fat right tail is where the ~1.25%-per-side curve fees and the
// 1%-of-real-reserve order cap stop mattering, because real reserves are
// deep enough to size a stake and one +40% leg pays for many small
// losses. So this bot only buys proven runners, never fresh launches.
//
// Three sleeves share one exit discipline (pre-committed stop, trailing
// stop, hard hold cap in slots -- the cap limits time at risk before the
// sudden bundle dump no stop can catch):
//   runner:  6-12x, up to 0.55 SOL, -25% stop, 35% trail armed at +10%,
//            150-slot hold cap, at most 3 at once.
//   breadth: 2-6x, 0.015 SOL, -15% stop, 20% trail, 100-slot cap.
//            A breadth coin crossing into runner territory is topped up
//            instead of sold.
//   probe:   tiny 0.012 SOL round trips on liquid coins, sold on the
//            next batch, purely so the 20-coin round-trip guardrail is
//            met even in a quiet final window. Probes get priority for
//            the last position slot and accelerate late in the window.
//
// Entry also needs live flow in the last 100 slots: net buying, several
// distinct buyers, and price near its recent high, so we join a crowd
// that is still arriving rather than catching a falling knife.
//
// Deterministic: decisions read only the hello, batch and fill stream
// (slot numbers included). No clock, no RNG, no network, no environment,
// so the two grading executions produce identical orders.

import { runBot } from "./vendor/makefun-bot.ts";
import type { Batch, BotState, OrderInput, Pubkey } from "./vendor/makefun-bot.ts";

const LAMPORTS = 1_000_000_000;
const KEEP_AFTER_FEES = 0.9875; // 1 - (95 + 30) bps fallback curve fees
const CREATE_VIRTUAL_SOL = 30;

const RUNNER = {
  minMultiple: 6,
  maxMultiple: 12,
  stakeSol: 0.55,
  stopRatio: 0.75,
  trailArm: 1.1,
  trailKeep: 0.65,
  holdCapSlots: 150,
  maxConcurrent: 3,
} as const;

const BREADTH = {
  minMultiple: 2,
  maxMultiple: 6,
  stakeSol: 0.015,
  stopRatio: 0.85,
  trailArm: 1.08,
  trailKeep: 0.8,
  holdCapSlots: 100,
} as const;

const FLOW = {
  windowSlots: 100,
  minNetSol: 0.5,
  minBuyers: 5,
  minNearHigh: 0.88,
  minAgeSlots: 200,
} as const;

const PROBE = { sol: 0.012, target: 32, gapSlots: 120, lateGapSlots: 30, minRealSol: 1.5 } as const;
const BRAKE_SOL = 8.5;
const BUY_SLIPPAGE_BPS = 1500;
const LATE_SLOT = 45_000;

type Tier = "runner" | "breadth" | "probe";

interface Tick {
  slot: number;
  signedSol: number;
  buyer: string | null;
  price: number;
}

interface CoinBook {
  ticks: Tick[];
  firstSeenSlot: number;
  entered: boolean;
  tier: Tier | null;
  entrySlot: number;
  peakRatio: number;
  toppedUp: boolean;
}

const books = new Map<Pubkey, CoinBook>();
let firstSlot = -1;
let lastProbeSlot = -10_000;
let coverCount = 0;

function book(mint: Pubkey, slot: number): CoinBook {
  let b = books.get(mint);
  if (b === undefined) {
    b = {
      ticks: [],
      firstSeenSlot: slot,
      entered: false,
      tier: null,
      entrySlot: -1,
      peakRatio: 0,
      toppedUp: false,
    };
    books.set(mint, b);
  }
  return b;
}

function multipleOf(virtualQuoteLamports: bigint): number {
  const vq = Number(virtualQuoteLamports) / LAMPORTS;
  const r = vq / CREATE_VIRTUAL_SOL;
  return r * r;
}

function flowOk(b: CoinBook, slot: number): boolean {
  if (slot - b.firstSeenSlot < FLOW.minAgeSlots) return false;
  let net = 0;
  let high = 0;
  let lastPrice = 0;
  const buyers = new Set<string>();
  for (const t of b.ticks) {
    if (t.slot < slot - FLOW.windowSlots) continue;
    net += t.signedSol;
    if (t.buyer !== null) buyers.add(t.buyer);
    if (t.price > high) high = t.price;
    lastPrice = t.price;
  }
  if (net < FLOW.minNetSol) return false;
  if (buyers.size < FLOW.minBuyers) return false;
  if (high <= 0 || lastPrice < high * FLOW.minNearHigh) return false;
  return true;
}

function positionRatio(state: BotState, mint: Pubkey): number {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (holding === undefined || curve === undefined) return 0;
  const tokens = Number(holding.token_amount);
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  if (vt + tokens <= 0) return 0;
  const gross = (vq * tokens) / (vt + tokens);
  const value = gross * KEEP_AFTER_FEES - Number(state.txFeeLamports());
  const cost = Number(holding.cost_lamports);
  return cost > 0 ? value / cost : 0;
}

function equitySol(state: BotState): number {
  let total = Number(state.cash);
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined) continue;
    const tokens = Number(holding.token_amount);
    const vq = Number(curve.virtual_quote_reserves);
    const vt = Number(curve.virtual_token_reserves);
    if (vt + tokens > 0) total += ((vq * tokens) / (vt + tokens)) * KEEP_AFTER_FEES;
  }
  return total / LAMPORTS;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const elapsed = slot - firstSlot;
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;

  // Record this batch's tape before deciding: every trade event is a
  // tick with its signed SOL flow and post-trade price multiple.
  for (const e of batch.events) {
    if (e.event !== "TradeEvent") continue;
    const b = book(e.mint, slot);
    const sol = Number(BigInt(e.sol_amount)) / LAMPORTS;
    b.ticks.push({
      slot: e.slot,
      signedSol: e.is_buy ? sol : -sol,
      buyer: e.is_buy ? e.user : null,
      price: multipleOf(BigInt(e.virtual_quote_reserves)),
    });
    if (b.ticks.length > 400) b.ticks.splice(0, b.ticks.length - 400);
  }
  for (const f of batch.fills) {
    if (f.status !== "filled") continue;
    const b = book(f.mint, slot);
    if (f.side === "buy" && b.entrySlot < 0) b.entrySlot = slot;
  }

  const pendingMints = new Set<Pubkey>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);

  // Exits first: probes round-trip immediately, the rest follow their
  // stop / trail / hold-cap discipline for this slot.
  const selling = new Set<Pubkey>();
  for (const [mint, holding] of state.positions) {
    if (pendingMints.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const b = book(mint, slot);
    const ratio = positionRatio(state, mint);
    if (ratio > b.peakRatio) b.peakRatio = ratio;
    const held = b.entrySlot >= 0 ? slot - b.entrySlot : 0;
    let exit = false;
    if (b.tier === "probe") exit = true;
    else if (b.tier === "runner") {
      if (ratio <= RUNNER.stopRatio) exit = true;
      else if (b.peakRatio >= RUNNER.trailArm && ratio <= b.peakRatio * RUNNER.trailKeep) exit = true;
      else if (held >= RUNNER.holdCapSlots) exit = true;
    } else {
      if (ratio <= BREADTH.stopRatio) exit = true;
      else if (b.peakRatio >= BREADTH.trailArm && ratio <= b.peakRatio * BREADTH.trailKeep) exit = true;
      else if (held >= BREADTH.holdCapSlots && multipleOf(curve.virtual_quote_reserves) < RUNNER.minMultiple) exit = true;
    }
    if (exit && orders.length < maxOrders) {
      orders.push({ side: "sell", mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
      selling.add(mint);
    }
  }

  const committed = state.committedPositionCount() - selling.size;
  const maxPositions = state.hello.caps.max_open_positions;
  const cashSol = Number(state.freeCashLamports()) / LAMPORTS;
  const braked = equitySol(state) < BRAKE_SOL;

  const tryBuy = (mint: Pubkey, stakeSol: number, tier: Tier): boolean => {
    if (orders.length >= maxOrders) return false;
    const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    const stake = Math.min(stakeSol, cap * 0.98, cashSol * 0.9);
    if (stake < 0.0105) return false;
    orders.push({
      side: "buy",
      mint,
      quote_lamports: BigInt(Math.floor(stake * LAMPORTS)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    const b = book(mint, slot);
    if (!b.entered) coverCount += 1;
    b.entered = true;
    b.tier = tier;
    b.entrySlot = slot;
    b.peakRatio = 0;
    return true;
  };

  // Top up a breadth coin that has become a runner.
  if (!braked) {
    for (const [mint] of state.positions) {
      if (pendingMints.has(mint) || selling.has(mint)) continue;
      const b = book(mint, slot);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (b.tier !== "breadth" || b.toppedUp) continue;
      if (multipleOf(curve.virtual_quote_reserves) >= RUNNER.minMultiple && positionRatio(state, mint) >= 1) {
        if (tryBuy(mint, 0.3, "runner")) {
          b.toppedUp = true;
          b.entrySlot = slot;
          b.peakRatio = 0;
        }
      }
    }
  }

  // Fresh entries, best multiple first. One position slot stays free
  // for probes until the guardrail cover target is reached.
  const reserveForProbe = coverCount < PROBE.target ? 1 : 0;
  let openSlots = maxPositions - committed - reserveForProbe;
  // Concurrent runners only: counting every runner ever entered would
  // permanently close the runner sleeve after three trades.
  let runnerCount = 0;
  for (const [mint] of state.positions) {
    if (!selling.has(mint) && book(mint, slot).tier === "runner") runnerCount += 1;
  }
  for (const p of state.pending.values()) {
    if (p.order.side === "buy" && book(p.order.mint, slot).tier === "runner") runnerCount += 1;
  }

  if (openSlots > 0) {
    const candidates: { mint: Pubkey; multiple: number }[] = [];
    for (const [mint, curve] of state.curves) {
      if (curve.complete || pendingMints.has(mint)) continue;
      if (state.positions.has(mint)) continue;
      const b = book(mint, slot);
      if (b.entered) continue;
      const m = multipleOf(curve.virtual_quote_reserves);
      if (m < BREADTH.minMultiple || m > RUNNER.maxMultiple) continue;
      candidates.push({ mint, multiple: m });
    }
    candidates.sort((a, z) => z.multiple - a.multiple || (a.mint < z.mint ? -1 : 1));
    for (const c of candidates) {
      if (openSlots <= 0) break;
      const b = book(c.mint, slot);
      if (!flowOk(b, slot)) continue;
      if (c.multiple >= RUNNER.minMultiple) {
        if (braked || runnerCount >= RUNNER.maxConcurrent) continue;
        if (tryBuy(c.mint, RUNNER.stakeSol, "runner")) {
          openSlots -= 1;
          runnerCount += 1;
        }
      } else if (tryBuy(c.mint, BREADTH.stakeSol, "breadth")) {
        openSlots -= 1;
      }
    }
  }

  // Guardrail probes: spaced tiny round trips on liquid coins.
  const gap = elapsed > LATE_SLOT ? PROBE.lateGapSlots : PROBE.gapSlots;
  if (coverCount < PROBE.target && slot - lastProbeSlot >= gap) {
    if (committed + (orders.filter((o) => o.side === "buy").length) < maxPositions) {
      let best: Pubkey | null = null;
      let bestReal = 0;
      for (const [mint, curve] of state.curves) {
        if (curve.complete || pendingMints.has(mint) || state.positions.has(mint)) continue;
        const b = book(mint, slot);
        if (b.entered) continue;
        const real = Number(curve.real_quote_reserves) / LAMPORTS;
        const m = multipleOf(curve.virtual_quote_reserves);
        if (real < PROBE.minRealSol || m < 1.1 || m > 10) continue;
        if (real > bestReal) {
          bestReal = real;
          best = mint;
        }
      }
      if (best !== null && tryBuy(best, PROBE.sol, "probe")) lastProbeSlot = slot;
    }
  }

  return orders;
}

await runBot({ onBatch });
