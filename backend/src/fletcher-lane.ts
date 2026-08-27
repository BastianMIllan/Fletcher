// Pay-with-$FLETCHER discount lane — quotes, caps, and validation for rips paid in the
// $FLETCHER token instead of USDG.
//
// THE DEAL: a pack rip paid in $FLETCHER waives the FLETCHER pack margin (src/margin.ts) —
// the user pays only gachaCost-equivalent (CC base + bridge buffer) in tokens at live price.
// The tokens land in a SECOND Intake.sol instance (token-generic constructor) and sweep to
// the treasury, which fronts the USDG bridge leg from its own float. Refunds on this lane
// are ALWAYS in-kind: the exact token amount deposited, never USDG — so a failed rip can
// never be used as a free FLETCHER->USDG swap.
//
// VOLATILITY GUARDS ($FLETCHER trades on one thin V2 pool — price moves fast):
//   - server-issued single-use quotes with a hard TTL; an expired quote never re-prices
//   - a haircut: slightly more tokens than spot, rounded UP (treasury-favoring)
//   - a deposit tolerance vs the QUOTED amount only — never a live re-price at confirmation
//   - per-rip sticker cap + daily USD cap (worst-case treasury exposure is bounded)
//   - price staleness cutoff: a dead DexScreener feed CLOSES the lane (fail closed)
//   - treasury float floor: the lane refunds rather than drain the USDG that serves
//     concurrent USDG rips (the 2026-08-26 float rule, made mechanical)
//
// Everything is env-tunable; with FLETCHER_LANE unset the lane is fully dark.

import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { packMarginBase } from "./margin";

// ---------------------------------------------------------------------------
// Config (all optional; defaults are the launch parameters)

/** "off" (unset/anything else) | "quote" (quotes served, /rip still rejects) | "live". */
export function fletcherLaneMode(): "off" | "quote" | "live" {
  const v = process.env.FLETCHER_LANE;
  if (v === "1" || v === "live") return "live";
  if (v === "quote") return "quote";
  return "off";
}

const num = (k: string, dflt: number): number => {
  const v = Number(process.env[k]);
  return Number.isFinite(v) && v >= 0 ? v : dflt;
};

/** Margin discount for token payers. 10000 = the founder's call: the margin "shouldn't count". */
export const flDiscountBps = (): number => Math.min(10000, num("FL_DISCOUNT_BPS", 10000));
/** Extra tokens charged over spot — covers pool spread + minute-scale drift. */
export const flHaircutBps = (): number => num("FL_HAIRCUT_BPS", 150);
/** Quote lifetime: long enough for approve+deposit, short enough to bound price exposure. */
export const flQuoteTtlMs = (): number => num("FL_QUOTE_TTL_MS", 90_000);
/** Watcher/confirmation grace past the TTL before a deposit is refunded as expired. */
export const flQuoteGraceMs = (): number => num("FL_QUOTE_GRACE_MS", 60_000);
/** Accept deposits >= quoted*(1 - tol): absorbs 18-dec client rounding, nothing more. */
export const flToleranceBps = (): number => num("FL_TOLERANCE_BPS", 50);
/** USDG the treasury must retain AFTER fronting a token rip's bridge leg. */
export const flFloatFloorUsd = (): number => num("FL_FLOAT_FLOOR_USD", 500);
/** Max sticker price of an eligible machine (excludes the $250/$1000 tiers at launch). */
export const flMaxRipUsd = (): number => num("FL_MAX_RIP_USD", 100);
/** Max summed sticker USD of token rips per UTC day. */
export const flDailyCapUsd = (): number => num("FL_DAILY_CAP_USD", 1000);
/** Price reads older than this close the lane (DexScreener outage = fail closed). */
export const flPriceStaleMs = (): number => num("FL_PRICE_STALE_MS", 300_000);

export const FLETCHER_TOKEN_DEFAULT = "0x5f18b02b8320ef1c5b7d7a5a8bad482a767f4716";
export const fletcherTokenAddr = (): string => process.env.FLETCHER_TOKEN || FLETCHER_TOKEN_DEFAULT;

// ---------------------------------------------------------------------------
// Price feed — the giveaway/stake-raffle DexScreener pattern (most-liquid pair where
// $FLETCHER is base, pinned-pair fallback), with a short in-process cache. The known
// pair rides the same env defaults those features use.

const DEX_PAIR_DEFAULT = "0x3859304dB902E3cc529e4418FE200A22B8De027B";
let priceCache: { px: number; at: number } | null = null;

async function fetchPrice(): Promise<number | null> {
  const token = fletcherTokenAddr();
  const pickFrom = (pairs: unknown): number | null => {
    if (!Array.isArray(pairs)) return null;
    const mine = (pairs as { baseToken?: { address?: string }; priceUsd?: unknown; liquidity?: { usd?: unknown } }[])
      .filter((p) => String(p?.baseToken?.address ?? "").toLowerCase() === token.toLowerCase() && Number(p?.priceUsd) > 0)
      .sort((a, b) => Number(b?.liquidity?.usd ?? 0) - Number(a?.liquidity?.usd ?? 0));
    const px = Number(mine[0]?.priceUsd);
    return Number.isFinite(px) && px > 0 ? px : null;
  };
  try {
    const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${token}`, { headers: { accept: "application/json" } });
    if (r.ok) {
      const px = pickFrom(((await r.json()) as { pairs?: unknown }).pairs);
      if (px) return px;
    }
  } catch {
    /* fall through to the pinned pair */
  }
  const chain = process.env.GIVEAWAY_DEX_CHAIN || "robinhood";
  const pair = process.env.GIVEAWAY_DEX_PAIR || DEX_PAIR_DEFAULT;
  try {
    const r = await fetch(`https://api.dexscreener.com/latest/dex/pairs/${chain}/${pair}`, { headers: { accept: "application/json" } });
    if (r.ok) return pickFrom(((await r.json()) as { pairs?: unknown }).pairs);
  } catch {
    /* both routes down this pass */
  }
  return null;
}

/** Live $FLETCHER price in USD, cached 30s. Returns null when no FRESH-ENOUGH read exists —
 *  callers must treat null as "lane closed", never substitute a guess. */
export async function fletcherPriceUsd(): Promise<{ px: number; at: number } | null> {
  const now = Date.now();
  if (priceCache && now - priceCache.at < 30_000) return priceCache;
  const px = await fetchPrice();
  if (px) {
    priceCache = { px, at: now };
    return priceCache;
  }
  // Feed down: serve the last good read only while it's within the staleness cutoff.
  if (priceCache && now - priceCache.at < flPriceStaleMs()) return priceCache;
  return null;
}

/** Test hook — never call from production code. */
export function __setPriceCacheForTest(v: { px: number; at: number } | null): void {
  priceCache = v;
}

// ---------------------------------------------------------------------------
// Quote math — bigint end to end. 6dp USD in, 18dp token wei out, rounded UP.

export type FletcherQuote = {
  id: string;
  machineSlug: string;
  turbo: boolean;
  /** CC's raw pack price, 6dp base units (string — JSON has no bigint). */
  ccBase: string;
  /** ccBase + bridge buffer — what bridges; the saga's gachaCostUsdc. */
  gachaCostUsdc: string;
  /** gachaCost + the DISCOUNTED margin — the saga's pricePaidUsdc (USD-denominated). */
  usdTotal: string;
  /** Token wei the user must deposit (haircut applied, ceil-rounded). */
  fletcherBase: string;
  /** Spot price the quote was computed at (display/audit only — never re-used for money). */
  priceUsd: number;
  issuedAt: number;
  boundSagaId?: string;
};

/** wei = usdBase(6dp) -> USD/px -> 1e18, with haircut, ceil-rounded (treasury-favoring).
 *  Price carried at 12dp fixed-point: micro-cap prices (~3e-4) keep ~9 significant digits. */
export function fletcherWeiForUsd(usdBase: bigint, priceUsd: number, haircutBps: number): bigint {
  if (!(priceUsd > 0)) throw new Error("fletcherWeiForUsd: non-positive price");
  const pxPico = BigInt(Math.round(priceUsd * 1e12));
  if (pxPico <= 0n) throw new Error("fletcherWeiForUsd: price underflows 12dp");
  const num_ = usdBase * 10n ** 24n * BigInt(10000 + haircutBps);
  const den = pxPico * 10000n;
  return (num_ + den - 1n) / den; // ceil
}

export function buildQuote(machineSlug: string, turbo: boolean, basePriceUsd: number, priceUsd: number): FletcherQuote {
  const ccBase = BigInt(Math.round(basePriceUsd * 1e6));
  const gachaCost = ccBase + 250_000n + ccBase / 1000n; // the buildRip bridge buffer, verbatim
  const marginKept = (packMarginBase(machineSlug) * BigInt(10000 - flDiscountBps())) / 10000n;
  const usdTotal = gachaCost + marginKept;
  const fletcherBase = fletcherWeiForUsd(usdTotal, priceUsd, flHaircutBps());
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const id = `flq_${(require("node:crypto") as typeof import("node:crypto")).randomBytes(16).toString("hex")}`;
  return {
    id,
    machineSlug,
    turbo,
    ccBase: ccBase.toString(),
    gachaCostUsdc: gachaCost.toString(),
    usdTotal: usdTotal.toString(),
    fletcherBase: fletcherBase.toString(),
    priceUsd,
    issuedAt: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Quote store + daily counter — file-backed (atomic tmp+rename, the paid-with.ts
// pattern) so a worker restart between deposit and confirmation never orphans money.

const DATA_DIR = resolve(process.env.DATA_DIR || join(__dirname, "..", ".saga-state"));
const QUOTES_FILE = join(DATA_DIR, "fletcher-quotes.json");
const DAY_FILE = join(DATA_DIR, "fletcher-lane-day.json");

let quotes: Record<string, FletcherQuote> | null = null;
function loadQuotes(): Record<string, FletcherQuote> {
  if (quotes) return quotes;
  try {
    quotes = existsSync(QUOTES_FILE) ? (JSON.parse(readFileSync(QUOTES_FILE, "utf8")) as Record<string, FletcherQuote>) : {};
  } catch {
    quotes = {}; // an unreadable quote file only forces fresh quotes — deposits validate off saga ctx
  }
  return quotes;
}
function flushQuotes(): void {
  try {
    mkdirSync(dirname(QUOTES_FILE), { recursive: true });
    const tmp = `${QUOTES_FILE}.tmp`;
    writeFileSync(tmp, JSON.stringify(loadQuotes()));
    renameSync(tmp, QUOTES_FILE);
  } catch {
    /* a failed flush costs a re-quote after restart, never money */
  }
}

export function saveQuote(q: FletcherQuote): void {
  const m = loadQuotes();
  // Prune: unbound quotes past TTL+grace; bound quotes after 7 days (kept a while for saga
  // forensics, but never forever — the file is rewritten on every save).
  const now = Date.now();
  const unboundCutoff = now - (flQuoteTtlMs() + flQuoteGraceMs());
  const boundCutoff = now - 7 * 24 * 3600_000;
  for (const [k, v] of Object.entries(m)) {
    if (v.issuedAt < (v.boundSagaId ? boundCutoff : unboundCutoff)) delete m[k];
  }
  m[q.id] = q;
  flushQuotes();
}
export function getQuote(id: string): FletcherQuote | undefined {
  return loadQuotes()[id];
}
export function bindQuote(id: string, sagaId: string): void {
  const m = loadQuotes();
  const q = m[id];
  if (q) {
    q.boundSagaId = sagaId;
    flushQuotes();
  }
}

function utcDay(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}
export function dailySpentUsd(now = Date.now()): number {
  try {
    if (existsSync(DAY_FILE)) {
      const j = JSON.parse(readFileSync(DAY_FILE, "utf8")) as { date?: string; usd?: number };
      if (j.date === utcDay(now) && typeof j.usd === "number" && j.usd >= 0) return j.usd;
    }
  } catch {
    /* unreadable counter -> treat the day as fresh (cap resets, conservative enough) */
  }
  return 0;
}
/** Count a token rip against today's cap. Incremented at DEPOSIT CONFIRMATION (worker.
 *  onFletcherDeposit — where money actually arrives; counting at /rip acceptance would let
 *  unfunded posts burn the cap for free), never decremented — a refunded rip still consumed
 *  a quote-and-front cycle, so counting it is the safe direction. */
export function countDailyUsd(usd: number, now = Date.now()): void {
  const next = { date: utcDay(now), usd: dailySpentUsd(now) + usd };
  try {
    mkdirSync(dirname(DAY_FILE), { recursive: true });
    const tmp = `${DAY_FILE}.tmp`;
    writeFileSync(tmp, JSON.stringify(next));
    renameSync(tmp, DAY_FILE);
  } catch {
    /* counter write failure must never block a rip that already passed the cap check */
  }
}

// ---------------------------------------------------------------------------
// Validation — pure, so the harness can hammer it.

export type FletcherRipCheck =
  | { ok: true; quote: FletcherQuote }
  | { ok: false; error: string };

/** Validate a POST /rip carrying payFletcher against its stored quote. The quote-equality
 *  check REPLACES enforcePackMargin for this lane (the discounted margin would fail the
 *  full-margin check by design). Client amounts must equal the server-issued quote exactly —
 *  nothing about the deposit is client-priced. */
export function checkFletcherRip(
  input: {
    id: string;
    machineSlug?: string;
    pricePaidUsdc?: bigint | string;
    gachaCostUsdc?: bigint | string;
    listing?: unknown;
    gift?: boolean;
    referrer?: string;
    turbo?: boolean;
  },
  quoteId: unknown,
  now = Date.now()
): FletcherRipCheck {
  if (fletcherLaneMode() !== "live") return { ok: false, error: "the $FLETCHER lane is not live" };
  if (typeof quoteId !== "string" || !quoteId) return { ok: false, error: "payFletcher.quoteId required" };
  const q = getQuote(quoteId);
  if (!q) return { ok: false, error: "unknown $FLETCHER quote — request a fresh one" };
  if (q.boundSagaId && q.boundSagaId !== input.id) return { ok: false, error: "quote already used" };
  if (now - q.issuedAt > flQuoteTtlMs()) return { ok: false, error: "quote expired — request a fresh one" };
  if (input.listing) return { ok: false, error: "$FLETCHER pays for gacha packs only, not marketplace listings" };
  if (input.gift) return { ok: false, error: "gifts are USDG-only for now" };
  if (input.referrer) return { ok: false, error: "referral rips are USDG-only for now" };
  if (!input.machineSlug || input.machineSlug !== q.machineSlug) return { ok: false, error: "quote is for a different machine" };
  if (Boolean(input.turbo) !== q.turbo) return { ok: false, error: "quote is for a different turbo setting" };
  let paid: bigint, cost: bigint;
  try {
    paid = BigInt(String(input.pricePaidUsdc));
    cost = BigInt(String(input.gachaCostUsdc));
  } catch {
    return { ok: false, error: "pricePaidUsdc/gachaCostUsdc must be integer USDG base units" };
  }
  if (paid !== BigInt(q.usdTotal) || cost !== BigInt(q.gachaCostUsdc)) {
    return { ok: false, error: "amounts do not match the quote — request a fresh one" };
  }
  return { ok: true, quote: q };
}

/** Verdict for a $FLETCHER deposit seen on the FletcherIntake, judged ONLY against the
 *  amount frozen in the saga (never a live re-price) and the saga's age. */
export function fletcherDepositVerdict(
  declaredWei: bigint,
  seenWei: bigint,
  sagaStartedAt: number,
  now = Date.now()
): "confirm" | "underpaid" | "expired" {
  const minAccept = (declaredWei * BigInt(10000 - flToleranceBps())) / 10000n;
  if (seenWei < minAccept) return "underpaid";
  if (now - sagaStartedAt > flQuoteTtlMs() + flQuoteGraceMs()) return "expired";
  return "confirm";
}
