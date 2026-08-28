// PAID-WITH tags for pulls — a small, file-backed, cosmetic side-store.
//
// Why this exists: paying for a rip with a tokenized stock swaps stock -> USDG
// in the USER's wallet and then deposits byte-identical USDG, so the Intake / rip
// saga never learns a stock was involved (that's the whole "swaps at the edge"
// design). This store lets the client REPORT what it paid with at rip time so the
// Recent Openings feed can render "$25 AAPL" next to the pull. It is decorative:
// the record is client-asserted and never gates money or state. Keyed by card mint.
//
// Self-initializing singleton: reads DATA_DIR exactly like serve.ts, so it lands on
// the same persistent disk as rip.json without threading a store through every route.

import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve, dirname } from "node:path";

export type PaidWith = { symbol: string; usd: number; side: "pay" | "cashout"; at: number };

// Match serve.ts: resolve(process.env.DATA_DIR || join(__dirname, "..", ".saga-state")).
const FILE = resolve(process.env.DATA_DIR || join(__dirname, "..", ".saga-state"), "paid-with.json");

// The whitelisted symbols (mirror of frontend/lib/stocks.ts, plus the $FLETCHER pay lane) —
// anything else is rejected so a spoofed POST can't inject arbitrary labels into the feed.
const SYMS = new Set(["AAPL", "NVDA", "TSLA", "MSFT", "SPY", "SPCX", "AMZN", "AI", "PONS", "FLETCHER"]);
// Solana mint: base58, 32-44 chars (same shape recentOpenings already filters on).
const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

let cache: Record<string, PaidWith> | null = null;
function load(): Record<string, PaidWith> {
  if (cache) return cache;
  try {
    cache = existsSync(FILE) ? (JSON.parse(readFileSync(FILE, "utf8")) as Record<string, PaidWith>) : {};
  } catch {
    cache = {};
  }
  return cache;
}
function flush(): void {
  try {
    mkdirSync(dirname(FILE), { recursive: true });
    const tmp = `${FILE}.tmp`;
    writeFileSync(tmp, JSON.stringify(load()));
    renameSync(tmp, FILE); // atomic on the same filesystem
  } catch {
    /* cosmetic store — a write failure must never break a rip */
  }
}

/** Record the stock a pull was funded with (or cashed out into). Validates the ticker,
 *  USD bound, and mint shape; returns false (and stores nothing) on any bad input. */
export function setPaidWith(mint: string, symbol: unknown, usd: unknown, side: "pay" | "cashout" = "pay"): boolean {
  const s = String(symbol ?? "").toUpperCase();
  const u = typeof usd === "number" ? usd : Number(usd);
  if (!SYMS.has(s)) return false;
  if (!(u > 0 && u <= 5000)) return false; // above any real ticket — rejects garbage/overflow
  if (!MINT_RE.test(mint)) return false;
  const m = load();
  m[mint] = { symbol: s, usd: Math.round(u * 100) / 100, side: side === "cashout" ? "cashout" : "pay", at: Date.now() };
  flush();
  return true;
}

export function getPaidWith(mint: string): PaidWith | undefined {
  return load()[mint];
}
