// Treasury float policy — PURE functions, no I/O. The background treasury job uses
// these to decide when/how much USDC to bridge between the Base and Solana floats to
// keep both above their working minimums, and to raise low-float alerts. Kept pure so
// the money-safety rules (never bridge more than the surplus, never drain a chain below
// its own minimum, never bridge dust) are unit-testable without RPCs.
//
// This is strictly OFF the user's path: rips/sells are always fronted from whichever
// float already holds the funds; rebalancing just refills them on the manager's own
// schedule (see ../orchestrator/types.ts `TreasuryCommand`).

import type { Chain, Usdc } from "../orchestrator/types";

export type ChainBalances = { base: Usdc; solana: Usdc };

export type FloatTargets = {
  /** Working minimum each chain's float should stay at or above. */
  baseMin: Usdc;
  solanaMin: Usdc;
  /** Don't emit a bridge below this (avoid dust / fee-dominated transfers). */
  minBridge: Usdc;
};

export type RebalancePlan = { from: Chain; to: Chain; amount: Usdc } | null;

/**
 * Decide a single rebalancing transfer (or none). If exactly one chain is below its
 * minimum, move funds from the other — but only its *surplus* (balance above ITS own
 * minimum), and only enough to restore the deficit. Never drains the donor below its
 * minimum; never moves dust. Returns null if both are healthy or no safe transfer exists.
 */
export function planRebalance(b: ChainBalances, t: FloatTargets): RebalancePlan {
  const baseDeficit = t.baseMin > b.base ? t.baseMin - b.base : 0n;
  const solDeficit = t.solanaMin > b.solana ? t.solanaMin - b.solana : 0n;

  // If both are short we can't fix it by moving between them — that's an alert, not a
  // bridge (top up externally). Only act when exactly one side is below its minimum.
  if (baseDeficit > 0n && solDeficit > 0n) return null;
  if (baseDeficit === 0n && solDeficit === 0n) return null;

  if (baseDeficit > 0n) {
    const surplus = b.solana > t.solanaMin ? b.solana - t.solanaMin : 0n;
    const amount = min(baseDeficit, surplus);
    return amount >= t.minBridge ? { from: "solana", to: "base", amount } : null;
  }
  // solDeficit > 0n
  const surplus = b.base > t.baseMin ? b.base - t.baseMin : 0n;
  const amount = min(solDeficit, surplus);
  return amount >= t.minBridge ? { from: "base", to: "solana", amount } : null;
}

/** Human-readable low-float warnings (for ops alerting). Empty = both healthy. */
export function floatAlerts(b: ChainBalances, t: FloatTargets): string[] {
  const out: string[] = [];
  if (b.base < t.baseMin) out.push(`Base float low: ${b.base} < ${t.baseMin}`);
  if (b.solana < t.solanaMin) out.push(`Solana float low: ${b.solana} < ${t.solanaMin}`);
  return out;
}

function min(a: Usdc, b: Usdc): Usdc {
  return a < b ? a : b;
}
