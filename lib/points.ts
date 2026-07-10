// FLETCHER POINTS — the airdrop scoreboard. Every gacha buy, every HYPER PACK play and
// every Grail Break hit earns points. The worker's GET /leaderboard is the ranking's
// source of truth (the airdrop pays off that exact list); this module only mirrors the
// rates for display and for the connected user's own tally between leaderboard refreshes.
//
// Rates MUST match wrapper/src/worker.ts — otherwise the page would display different
// numbers than the leaderboard pays on. Why these rates (full reasoning in worker.ts):
//   - Gacha is the no-markup baseline: 10 pts/$1, so spend scales the score by itself
//     ($25 Starter = 250 pts ... $1,000 Grail pack = 10,000 pts).
//   - HYPER runs against posted odds (house edge) -> 1.5x premium: 15 pts/$1, earned at
//     ticket purchase whatever the outcome ($300 play = 4,500 pts).
//   - SLABZ is the same posted-odds shape -> same 15 pts/$1 ($10 ticket = 150 pts).
//   - Grail hits burn $SCALPERS (no USD price pre-launch) -> flat 250 pts/hit.

import type { RipStatus } from "./rip-live";

export const POINTS_PER_USD_RIPPED = 10; // gacha: 10 pts per $1 paid
export const POINTS_PER_USD_HYPER = 15; // hyper: 15 pts per $1 paid (house-edge premium)
export const POINTS_PER_GRAIL_HIT = 250; // grail: flat per hit (token-priced, not USD)
export const POINTS_PER_USD_SLABZ = 15; // slabz: posted-odds game, same premium as hyper

export function ripPoints(paidUsd: number): number {
  return Math.round(paidUsd * POINTS_PER_USD_RIPPED);
}

export function hyperPoints(paidUsd: number): number {
  return Math.round(paidUsd * POINTS_PER_USD_HYPER);
}

export function slabzPoints(paidUsd: number): number {
  return Math.round(paidUsd * POINTS_PER_USD_SLABZ);
}

/** Points from a user's durable rip history — gacha rips only (a marketplace buy has no
 *  machineSlug and earns nothing). Same math as the worker's pointsLeaderboard(), so the
 *  local tally agrees with the board once it refreshes. Hyper prize-fulfillment rips are
 *  NOT excluded here (the saga-id set lives on the worker) — the board entry, which is
 *  preferred whenever the wallet is on it, has the exact number. */
export function pointsFromRips(rips: RipStatus[]): number {
  return rips
    .filter((r) => r.machineSlug && (r.state === "completed" || r.state === "auto_sold"))
    .reduce((s, r) => s + ripPoints(r.paidUsd ?? 0), 0);
}

export type LeaderboardEntry = {
  user: string; // Robinhood Chain address, lowercased by the worker
  handle?: string; // linked X @handle (omitted when the user hid their tag)
  points: number; // ripPoints + hyperPoints + grailPoints — the airdrop ranks on this
  ripPoints: number;
  hyperPoints: number;
  grailPoints: number;
  slabzPoints?: number; //  optional: workers predating SLABZ omit them
  rips: number;
  hyperPacks: number;
  grailHits: number;
  slabzTickets?: number;
  lastAt?: number;
};

/** Top point holders from the worker (sorted, max 100). Best-effort: an unreachable worker
 *  returns [] so the page renders its honest empty state instead of breaking. */
export async function fetchLeaderboard(workerUrl: string): Promise<LeaderboardEntry[]> {
  try {
    const r = await fetch(`${workerUrl}/leaderboard`, { cache: "no-store" });
    if (!r.ok) return [];
    const j = (await r.json()) as { leaderboard?: LeaderboardEntry[] };
    return j.leaderboard ?? [];
  } catch {
    return [];
  }
}

export function fmtPoints(n: number): string {
  return n.toLocaleString("en-US");
}
