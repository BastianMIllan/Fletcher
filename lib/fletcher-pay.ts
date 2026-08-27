// Pay-with-$FLETCHER lane (frontend half) — lane discovery, server quotes, and the RipInput
// builder. The deal: pay a pack rip in $FLETCHER and the FLETCHER pack fee is waived — you
// pay only the pack's raw cost (+ bridge buffer) in tokens at live price.
//
// EVERY number is server-quoted: the worker computes the token amount from CC's live price
// and the DexScreener feed, the quote is single-use with a hard TTL, and POST /rip accepts
// only amounts that equal the quote exactly. The client never prices anything — it fetches,
// displays, and deposits the quoted wei verbatim. $FLETCHER is volatile: an expired quote is
// re-fetched, never extrapolated, and a deposit that lands too late is auto-refunded in-kind
// by the worker (you get your exact tokens back, not USDG).

export const FLETCHER_PAY_DECIMALS = 18;

export type FletcherLane = {
  enabled: boolean;
  quoteOnly?: boolean;
  discountBps: number;
  haircutBps: number;
  maxRipUsd: number;
  dailyRemainingUsd: number;
  quoteTtlMs: number;
  priceUsd: number | null;
  fletcherToken: `0x${string}` | null;
  fletcherIntake: `0x${string}` | null;
};

export type FletcherQuoteResp = {
  quoteId: string;
  fletcherBase: string; // 18-dec wei, decimal string — deposit EXACTLY this
  usdTotal: string; // 6-dec — the saga's pricePaidUsdc
  gachaCostUsdc: string; // 6-dec — the saga's gachaCostUsdc
  priceUsd: number;
  expiresAt: number; // SERVER clock — display only
  ttlMs?: number;
  /** LOCAL deadline, computed from receipt time + ttlMs (client clocks can be minutes off the
   *  server's — comparing Date.now() to expiresAt would brick or over-extend the lane). */
  localDeadline: number;
};

/** Lane status. Null on any failure — callers treat null as "lane hidden", USDG untouched. */
export async function fetchFletcherLane(workerUrl: string): Promise<FletcherLane | null> {
  try {
    const r = await fetch(`${workerUrl}/fletcher-lane`, { cache: "no-store" });
    if (!r.ok) return null;
    const lane = (await r.json()) as FletcherLane;
    return typeof lane?.enabled === "boolean" ? lane : null;
  } catch {
    return null;
  }
}

/** Server quote for one rip. Throws with the worker's own message (it already says what to do —
 *  "lane hit today's cap", "pay USDG", etc.) so the UI can surface it verbatim. */
export async function fetchFletcherQuote(workerUrl: string, machineSlug: string, turbo: boolean): Promise<FletcherQuoteResp> {
  const r = await fetch(`${workerUrl}/fletcher-quote`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ machineSlug, turbo }),
    cache: "no-store",
  });
  const receivedAt = Date.now();
  const body = (await r.json().catch(() => ({}))) as FletcherQuoteResp & { error?: string };
  if (!r.ok) throw new Error(body.error || "the $FLETCHER lane can’t quote right now — pay USDG instead");
  if (!body.quoteId || !body.fletcherBase || !body.usdTotal || !body.gachaCostUsdc) {
    throw new Error("bad $FLETCHER quote from the worker — pay USDG instead");
  }
  // 5s safety margin so a deposit sent at the local deadline still lands inside the server TTL.
  return { ...body, localDeadline: receivedAt + Math.max(15_000, (body.ttlMs ?? 90_000) - 5_000) };
}

/** "64135.31…e18 wei" -> "64,135 FLETCHER" (whole tokens — sub-token dust never matters at this price). */
export function fmtFletcher(wei: bigint): string {
  const whole = wei / 10n ** 18n;
  return `${Number(whole).toLocaleString("en-US")} FLETCHER`;
}

/** Rough preview of the token cost for the picker row, BEFORE a real quote exists. Display
 *  only — the deposit always uses the server quote fetched at click time. */
export function previewFletcherTokens(priceUsd: number, feeUsd: number, lane: FletcherLane): number | null {
  if (!lane.priceUsd || lane.priceUsd <= 0) return null;
  const base = priceUsd - feeUsd; // CC's raw price (sticker minus our fee)
  const keptFee = (feeUsd * (10000 - lane.discountBps)) / 10000;
  const usdTotal = base + 0.25 + base / 1000 + keptFee; // mirrors the worker's quote math
  return (usdTotal * (10000 + lane.haircutBps)) / 10000 / lane.priceUsd;
}
