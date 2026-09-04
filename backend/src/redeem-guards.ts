// Two durable Sets that make physical redemption safe. Both are the referral-paid.json
// pattern (src/referral.ts:91-115): a JSON array on the data disk, loaded once, appended
// atomically. Kept out of worker.ts's redemption store on purpose — a status field that
// round-trips through JSON is not an idempotency key, and the recycle check needs to be
// callable from mirror.live.ts without reaching into the Worker.
//
// Unlike referral-paid.json these FAIL CLOSED. That file's worst case is a missed 1% payout;
// this one's is a second person handed a tradeable claim on a slab already in someone's
// mailbox. So an unreadable or corrupt file is NOT read as "no records": the bad bytes are
// moved aside under a timestamped name — never overwritten, that would destroy the only
// surviving record of which mints are already spoken for — and every read and write on that
// guard throws until a human puts it back. Callers turn the throw into a refused rip
// (mirror.live.ts mint) or a manual_review redemption (worker.ts onRedemptionPaid); both are
// recoverable, a double-claim is not.

import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from "node:fs";
import { resolve, join, dirname, basename } from "node:path";

const DIR = resolve(process.env.DATA_DIR || join(__dirname, "..", ".saga-state"));

/** A durable Set plus the reason it is unusable, if it is. `fault` is sticky for the process:
 *  once we have lost confidence in a guard file, nothing in this run gets it back. */
type Guard = { file: string; set: Set<string>; fault?: string };

function reason(e: unknown): string {
  return String(e instanceof Error ? e.message : e).slice(0, 200);
}

function loadGuard(file: string): Guard {
  const g: Guard = { file, set: new Set() };
  if (!existsSync(file)) return g; // first boot — genuinely empty, not lost
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    // Shape matters as much as parseability: a truncated write can still be valid JSON.
    if (!Array.isArray(parsed) || parsed.some((x) => typeof x !== "string")) {
      throw new Error("not a JSON array of strings");
    }
    g.set = new Set(parsed as string[]);
    return g;
  } catch (e) {
    g.fault = reason(e);
  }
  // Park the bad bytes where a human can recover them. If even the rename fails the file is
  // still left exactly as it is — `fault` blocks every save from here on, so nothing this
  // process does can write over it either way.
  try {
    const aside = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    renameSync(file, aside);
    g.fault = `${g.fault} (moved aside to ${basename(aside)})`;
  } catch (e) {
    g.fault = `${g.fault} (could NOT move it aside: ${reason(e)} — left in place, untouched)`;
  }
  return g;
}

function assertUsable(g: Guard): void {
  if (!g.fault) return;
  throw new Error(
    `redeem guard ${basename(g.file)} is unusable: ${g.fault} — refusing to proceed (fail closed). ` +
      `Restore it from the moved-aside copy or a backup, then restart.`
  );
}

function saveGuard(g: Guard): void {
  assertUsable(g);
  try {
    mkdirSync(dirname(g.file), { recursive: true });
    const tmp = `${g.file}.tmp`;
    writeFileSync(tmp, JSON.stringify([...g.set].slice(-20000)));
    renameSync(tmp, g.file);
  } catch (e) {
    // A write we cannot land is the same hazard as a file we cannot read: this process would
    // go on guarding from memory while the NEXT boot silently would not. Fault and throw.
    g.fault = `write failed: ${reason(e)}`;
    assertUsable(g);
  }
}

// ---- 1. payment → escrow, exactly once -------------------------------------------------
// The Intake watcher can re-deliver a confirmed deposit (restart, catch-up scan, a retry).
// Without this, a redelivery escrows the mirror twice or re-runs the paid transition.
const paid = loadGuard(join(DIR, "redeem-paid.json"));

export function isRedeemPaid(sagaId: string): boolean {
  assertUsable(paid);
  return paid.set.has(sagaId);
}
export function markRedeemPaid(sagaId: string): void {
  paid.set.add(sagaId);
  saveGuard(paid);
}

// ---- 2. never recycle a shipped card's mirror ------------------------------------------
// adapters/mirror.live.ts treats a treasury-held mirror as reusable stock: if CC re-deals
// the same card, the parked mirror is handed to the NEW ripper instead of minting one.
// That's right for an instant-SELL (the card went back to CC and can genuinely be re-dealt)
// and catastrophically wrong for a redemption: that slab is in a user's mailbox and is
// never coming back to the vault. Re-issuing its mirror would hand a second person a claim
// on a card that physically belongs to someone else.
//
// Written BEFORE the escrow (see worker.ts onRedemptionPaid) so the exclusion is on disk
// from the moment the card is spoken for — never a crash window where the mirror moved but
// the record of why did not.
const redeemed = loadGuard(join(DIR, "redeemed-mints.json"));

export function isMintRedeemed(cardMint: string): boolean {
  assertUsable(redeemed);
  return redeemed.set.has(cardMint);
}
/** Idempotent: re-marking an already-recorded mint is a no-op re-write, so the caller can sit
 *  in front of a retried on-chain leg without needing its own "did I already?" bookkeeping. */
export function markMintRedeemed(cardMint: string): void {
  redeemed.set.add(cardMint);
  saveGuard(redeemed);
}

/** Test seam only — reset both Sets in memory (and clear any fault). */
export function _resetRedeemGuardsForTest(): void {
  paid.set.clear();
  paid.fault = undefined;
  redeemed.set.clear();
  redeemed.fault = undefined;
}
