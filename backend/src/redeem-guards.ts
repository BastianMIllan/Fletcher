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
//
// A MISSING file used to be the one fail-OPEN hole left: "no file" was read as "nothing has ever
// been redeemed", so a wiped DATA_DIR (fresh disk, a bad mount, DATA_DIR pointed at the wrong
// path) would silently re-enable re-mirroring of every card already in the post. The init marker
// below closes it — see the `boot` snapshot.

import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { resolve, join, dirname, basename } from "node:path";

const DIR = resolve(process.env.DATA_DIR || join(__dirname, "..", ".saga-state"));

// ---- is an absent guard file "nothing yet" or "we lost it"? ----------------------------
// Answered from the state of the whole data disk, snapshotted ONCE here — before anything
// below writes to it, so our own first write can't change the verdict.
//
//   fresh disk (nothing at all in DIR)      -> genuinely first boot. Proceed, then write the
//                                              marker AND both (empty) guard files, so the very
//                                              next boot is the normal case rather than a fault.
//   marker + guard file                     -> the normal case.
//   no marker, guard file present           -> a deploy that predates the marker. Adopt it.
//   marker present, guard file GONE         -> the file was lost under a live deploy. FAULT.
//   no marker, no guard file, DIR NOT empty -> this disk has been in service and the guards are
//                                              unaccounted for. FAULT.
//
// The last case is the only one that can cry wolf: a pre-marker deploy that has genuinely never
// redeemed anything has other saga state on disk but no guard files. That's a refused rip, not a
// double-claim, and the hatch below clears it in one boot.
const MARKER_NAME = "redeem-guards.init";
const MARKER = join(DIR, MARKER_NAME);

/** OPERATOR ESCAPE HATCH: set REDEEM_GUARDS_BOOTSTRAP=1 for ONE boot to assert "this disk really
 *  is fresh — nothing has ever been redeemed from it". It drops the marker on the way through, so
 *  unset it again immediately: left on, it re-arms exactly the fail-open hole this closes. */
const BOOTSTRAP = process.env.REDEEM_GUARDS_BOOTSTRAP === "1";

const boot = ((): { marked: boolean; used: boolean } => {
  let entries: string[] = [];
  try {
    entries = readdirSync(DIR);
  } catch {
    /* DIR itself absent — a genuinely empty disk, which `used: false` says below */
  }
  return { marked: entries.includes(MARKER_NAME), used: entries.some((f) => f !== MARKER_NAME) };
})();

/** A durable Set plus the reason it is unusable, if it is. `fault` is sticky for the process:
 *  once we have lost confidence in a guard file, nothing in this run gets it back. */
type Guard = { file: string; set: Set<string>; fault?: string };

function reason(e: unknown): string {
  return String(e instanceof Error ? e.message : e).slice(0, 200);
}

function loadGuard(file: string): Guard {
  const g: Guard = { file, set: new Set() };
  if (!existsSync(file)) {
    if (BOOTSTRAP || (!boot.marked && !boot.used)) return g; // genuinely empty, not lost
    g.fault =
      `${basename(file)} is MISSING but this data disk has been in service ` +
      `(${boot.marked ? `${MARKER_NAME} present` : `${MARKER_NAME} absent, DIR not empty`}) — ` +
      `a wiped or wrongly-mounted DATA_DIR reads as "nothing was ever redeemed", which would ` +
      `re-open every shipped card for re-mirroring`;
    return g;
  }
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
      `Restore it from the moved-aside copy or a backup (check DATA_DIR=${DIR} is the disk you think ` +
      `it is), then restart. If — and only if — you have confirmed nothing has ever been redeemed ` +
      `from this disk, boot ONCE with REDEEM_GUARDS_BOOTSTRAP=1 and unset it again.`
  );
}

function saveGuard(g: Guard): void {
  assertUsable(g);
  try {
    mkdirSync(dirname(g.file), { recursive: true });
    const tmp = `${g.file}.tmp`;
    // WHOLE set, never a window. This used to keep the newest 20000 — a fail-closed guard that
    // quietly forgets is a fail-open guard on a long enough timeline: the 20001st redemption
    // would have silently un-excluded the oldest shipped card's mirror. There is no size problem
    // to trade against: an entry is a ~44-char base58 mint, so even 1M redemptions is ~46MB of
    // JSON. If a bound is ever genuinely needed it must REFUSE and alert, never drop records.
    writeFileSync(tmp, JSON.stringify([...g.set]));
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

// ---- 3. bless the disk ------------------------------------------------------------------
// Both guards are established, so record that this DATA_DIR is under guard: the marker, plus the
// guard files themselves (as empty arrays if this is a first boot). From here on the files are
// ALWAYS on disk, so an absent one means LOST — which is the whole point.
//
// Writing the empty files is what keeps a genuinely fresh deploy out of a deadlock: without them,
// the marker alone would make the very next restart — long before anyone has redeemed anything —
// look like a disk that lost its guards. Only ever runs when neither guard faulted; a disk we
// don't trust doesn't get blessed, and nothing here ever writes over a file that already exists
// with content (saveGuard writes the set we just loaded FROM that file).
if (!boot.marked && !paid.fault && !redeemed.fault) {
  try {
    mkdirSync(DIR, { recursive: true });
    saveGuard(paid);
    saveGuard(redeemed);
    writeFileSync(
      MARKER,
      JSON.stringify(
        {
          initialisedAt: new Date().toISOString(),
          note: "redeem-guards.ts wrote this. Its presence means redeem-paid.json / redeemed-mints.json are expected on this disk; if one is missing the worker refuses to redeem. Do not delete it — restore the guard files instead.",
        },
        null,
        2
      )
    );
  } catch {
    // Best effort, and NOT a boot failure: a disk we cannot write to has already faulted the
    // guard it failed on (saveGuard sets it), so the refusal lands on the first redemption
    // attempt with a message for a human — rather than taking the whole worker down at import.
  }
}

/** Test seam only — reset both Sets in memory (and clear any fault). */
export function _resetRedeemGuardsForTest(): void {
  paid.set.clear();
  paid.fault = undefined;
  redeemed.set.clear();
  redeemed.fault = undefined;
}
