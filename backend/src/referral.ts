// USER-OWNED REFERRAL GACHAS.
//
// A creator registers a handle bound to a payout wallet — directly (connect wallet) OR via their
// linked X (the X-bot /link already maps an X handle -> a wallet). Anyone who opens a pack through
// fletcher.cards/gacha?...&ref=<handle> pays a hidden +1% surcharge that is wired to the creator's
// wallet on Robinhood, per rip. Self-referral is allowed (you just pay +1% and get it back).
//
// This module is ONLY the registry (handle <-> wallet). The fee math + payout live on the rip path.
// Persisted to DATA_DIR so bindings survive deploys. Handles are first-come; a handle can be re-saved
// only by the SAME wallet (so a creator can update their X link without losing the handle).

import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from "node:fs";
import { resolve, join, dirname } from "node:path";

export const REFERRAL_FEE_BPS = 100; // 1.00% of the pack price, added on top. The ONLY fee FLETCHER charges.

export type Referral = { handle: string; wallet: string; xHandle?: string; createdAt: number };

const FILE = join(resolve(process.env.DATA_DIR || join(__dirname, "..", ".saga-state")), "referrals.json");

// lowercase letters, digits, underscore; 3–20 chars. Matches an X-handle-ish shape so an X-based
// referral can reuse the same handle.
const HANDLE_RE = /^[a-z0-9_]{3,20}$/;
const WALLET_RE = /^0x[a-fA-F0-9]{40}$/;

/** Strip a leading @ and lowercase — the canonical key. */
export function normalizeHandle(h: string): string {
  return (h ?? "").trim().replace(/^@+/, "").toLowerCase();
}

function loadStore(): Record<string, Referral> {
  try {
    return existsSync(FILE) ? (JSON.parse(readFileSync(FILE, "utf8")) as Record<string, Referral>) : {};
  } catch {
    return {};
  }
}
let store = loadStore();

function persist(): void {
  try {
    mkdirSync(dirname(FILE), { recursive: true });
    const tmp = `${FILE}.tmp`;
    writeFileSync(tmp, JSON.stringify(store));
    renameSync(tmp, FILE);
  } catch {
    /* best-effort — a lost write just means a re-register, never lost money */
  }
}

/** Resolve a referral handle -> its payout wallet (used at attribution + payout time). */
export function resolveReferral(handle: string): Referral | undefined {
  return store[normalizeHandle(handle)];
}

/** Find an existing referral for a wallet (so the create flow can show "you already have a link"). */
export function referralByWallet(wallet: string): Referral | undefined {
  const w = (wallet ?? "").toLowerCase();
  return Object.values(store).find((r) => r.wallet.toLowerCase() === w);
}

export type CreateResult = { ok: true; referral: Referral } | { ok: false; error: string };

/** Register (or re-save) a handle -> wallet binding. First-come: a taken handle can only be re-saved
 *  by the SAME wallet. Returns the durable Referral or a user-facing error. */
export function createReferral(input: { handle: string; wallet: string; xHandle?: string }): CreateResult {
  const handle = normalizeHandle(input.handle);
  const wallet = (input.wallet ?? "").trim();
  if (!HANDLE_RE.test(handle)) return { ok: false, error: "Handle must be 3–20 characters: a–z, 0–9, or underscore." };
  if (!WALLET_RE.test(wallet)) return { ok: false, error: "Invalid wallet address." };
  const existing = store[handle];
  if (existing && existing.wallet.toLowerCase() !== wallet.toLowerCase()) {
    return { ok: false, error: "That handle is already taken." };
  }
  const referral: Referral = {
    handle,
    wallet,
    xHandle: input.xHandle ? normalizeHandle(input.xHandle) : existing?.xHandle,
    createdAt: existing?.createdAt ?? Date.now(),
  };
  store[handle] = referral;
  persist();
  return { ok: true, referral };
}

/** Test seam only — reset the in-memory store. */
export function _resetReferralsForTest(): void {
  store = {};
}

// ---- payout idempotency: which rip sagaIds have already had their 1% wired to the creator ----
const PAID_FILE = join(resolve(process.env.DATA_DIR || join(__dirname, "..", ".saga-state")), "referral-paid.json");
function loadPaid(): Set<string> {
  try {
    return new Set(existsSync(PAID_FILE) ? (JSON.parse(readFileSync(PAID_FILE, "utf8")) as string[]) : []);
  } catch {
    return new Set();
  }
}
const paidSet = loadPaid();

export function isReferralPaid(sagaId: string): boolean {
  return paidSet.has(sagaId);
}
export function markReferralPaid(sagaId: string): void {
  paidSet.add(sagaId);
  try {
    mkdirSync(dirname(PAID_FILE), { recursive: true });
    const tmp = `${PAID_FILE}.tmp`;
    writeFileSync(tmp, JSON.stringify([...paidSet].slice(-20000)));
    renameSync(tmp, PAID_FILE);
  } catch {
    /* best-effort — the payout's own idemKey is the real double-pay guard */
  }
}
