// Two durable Sets that make physical redemption safe. Both are the referral-paid.json
// pattern (src/referral.ts:91-115): a JSON array on the data disk, loaded once, appended
// atomically. Kept out of worker.ts's redemption store on purpose — a status field that
// round-trips through JSON is not an idempotency key, and the recycle check needs to be
// callable from mirror.live.ts without reaching into the Worker.

import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from "node:fs";
import { resolve, join, dirname } from "node:path";

const DIR = resolve(process.env.DATA_DIR || join(__dirname, "..", ".saga-state"));

function loadSet(file: string): Set<string> {
  try {
    return new Set(existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as string[]) : []);
  } catch {
    return new Set();
  }
}

function saveSet(file: string, s: Set<string>): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify([...s].slice(-20000)));
    renameSync(tmp, file);
  } catch {
    /* best-effort; the in-memory Set still guards this process */
  }
}

// ---- 1. payment → escrow, exactly once -------------------------------------------------
// The Intake watcher can re-deliver a confirmed deposit (restart, catch-up scan, a retry).
// Without this, a redelivery escrows the mirror twice or re-runs the paid transition.
const PAID_FILE = join(DIR, "redeem-paid.json");
const paidSet = loadSet(PAID_FILE);

export function isRedeemPaid(sagaId: string): boolean {
  return paidSet.has(sagaId);
}
export function markRedeemPaid(sagaId: string): void {
  paidSet.add(sagaId);
  saveSet(PAID_FILE, paidSet);
}

// ---- 2. never recycle a shipped card's mirror ------------------------------------------
// adapters/mirror.live.ts treats a treasury-held mirror as reusable stock: if CC re-deals
// the same card, the parked mirror is handed to the NEW ripper instead of minting one.
// That's right for an instant-SELL (the card went back to CC and can genuinely be re-dealt)
// and catastrophically wrong for a redemption: that slab is in a user's mailbox and is
// never coming back to the vault. Re-issuing its mirror would hand a second person a claim
// on a card that physically belongs to someone else.
//
// Written at escrow (before anything ships) so the exclusion is live from the moment the
// card is spoken for, not from the moment it's posted.
const REDEEMED_FILE = join(DIR, "redeemed-mints.json");
const redeemedMints = loadSet(REDEEMED_FILE);

export function isMintRedeemed(cardMint: string): boolean {
  return redeemedMints.has(cardMint);
}
export function markMintRedeemed(cardMint: string): void {
  redeemedMints.add(cardMint);
  saveSet(REDEEMED_FILE, redeemedMints);
}

/** Test seam only — reset both Sets in memory. */
export function _resetRedeemGuardsForTest(): void {
  paidSet.clear();
  redeemedMints.clear();
}
