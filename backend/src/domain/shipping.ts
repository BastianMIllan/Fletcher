// ============================================================
// CC physical-redemption pricing.
//
// What the user pays to get the real slab shipped = CC's OWN bill, passed
// straight through (FLETCHER adds nothing, same as the gacha price):
//   2% vault withdrawal fee (on insured value)
//   + region shipping  + signature (US, >= $500)  + insurance (> $5,000)
//
// ---- WHY THESE NUMBERS ARE HARDCODED (and the risk that creates) ----------
// CC's quote endpoint (POST /redeem/estimate) is Bearer-only. Its SIWS nonce
// (POST api.collectorcrypt.com/auth/wallet/nonce) rejects EVERY domain with
// `Domain "..." is not allowed for this partner` — it's a per-partner allowlist
// we are not on. So unlike price/odds/ev (which listMachines() refreshes live)
// these rates CANNOT be fetched. They are transcribed from CC's published table
// at docs.collectorcrypt.com/vault/shipping-api, read 2026-07-16.
//
// That makes this file the same hazard as a hardcoded machine price: if CC
// changes a rate, we are silently wrong and eat (or over-charge) the delta with
// no error. The real fix is getting fletcher.cards allowlisted for SIWS, then
// calling /redeem/estimate and deleting the table below. Until then: re-check
// the doc when a redemption's real CC cost doesn't match what we charged.
//
// ---- UNVERIFIED: the 2% ---------------------------------------------------
// WITHDRAW_FEE_PCT is corroborated by CC-FINDINGS.md and 3rd parties, but is
// NOT in CC's own docs, and the Shipping API's own example response shows
// `feesPrice: 0`. If it does not actually apply we over-charge every redemption.
// Confirm against one real CC redemption before trusting it.
// ============================================================

export type ShipRegion = "USA" | "Canada" | "Europe" | "AustraliaNZ" | "RestOfWorld";

export type RedemptionQuote = {
  region: ShipRegion;
  insuredUsd: number;
  withdrawFeeUsd: number; // 2% of insured value (CC vault withdrawal)
  shippingUsd: number; // region base, first card
  signatureUsd: number; // US only, value >= $500
  insuranceUsd: number; // 0.5% of declared value, only above $5,000
  totalUsd: number; // what we charge = the sum, no markup
};

/** CC vault withdrawal fee, as a fraction of insured value. See UNVERIFIED note above. */
export const WITHDRAW_FEE_PCT = 0.02;

/** Insurance kicks in only ABOVE this declared value, at INSURANCE_PCT of it. */
export const INSURANCE_THRESHOLD_USD = 5_000;
export const INSURANCE_PCT = 0.005;

/** US packages worth this or more need a signature, at SIGNATURE_USD. Other regions include it. */
export const SIGNATURE_THRESHOLD_USD = 500;
export const SIGNATURE_USD = 3.0;

/** Region base rate for the FIRST card. `additional` applies to each card after the
 *  first in one shipment — unused today (we redeem one card at a time) but kept so a
 *  future multi-card shipment doesn't have to re-derive it from the doc. */
export const RATES: Record<ShipRegion, { base: number; additional: number }> = {
  USA: { base: 5.99, additional: 3.0 },
  Canada: { base: 20.99, additional: 3.0 },
  Europe: { base: 29.99, additional: 3.0 },
  AustraliaNZ: { base: 34.99, additional: 3.0 },
  RestOfWorld: { base: 34.99, additional: 3.0 },
};

// Country -> region. Keys are lowercased country names as CC's /shipping-address/create
// expects them ("full country name"), plus the aliases users actually type.
const REGION_BY_COUNTRY: Record<string, ShipRegion> = {
  "united states": "USA",
  "united states of america": "USA",
  usa: "USA",
  us: "USA",
  canada: "Canada",
  australia: "AustraliaNZ",
  "new zealand": "AustraliaNZ",
  // Europe — EU + EEA + UK/CH. CC bills these as one region.
  austria: "Europe",
  belgium: "Europe",
  bulgaria: "Europe",
  croatia: "Europe",
  cyprus: "Europe",
  czechia: "Europe",
  "czech republic": "Europe",
  denmark: "Europe",
  estonia: "Europe",
  finland: "Europe",
  france: "Europe",
  germany: "Europe",
  greece: "Europe",
  hungary: "Europe",
  iceland: "Europe",
  ireland: "Europe",
  italy: "Europe",
  latvia: "Europe",
  liechtenstein: "Europe",
  lithuania: "Europe",
  luxembourg: "Europe",
  malta: "Europe",
  netherlands: "Europe",
  norway: "Europe",
  poland: "Europe",
  portugal: "Europe",
  romania: "Europe",
  slovakia: "Europe",
  slovenia: "Europe",
  spain: "Europe",
  sweden: "Europe",
  switzerland: "Europe",
  "united kingdom": "Europe",
  uk: "Europe",
  "great britain": "Europe",
};

/** The countries we offer in the form's dropdown — the ones we can price by name.
 *  Anything else still quotes (as RestOfWorld) rather than failing. */
export const KNOWN_COUNTRIES: string[] = Object.keys(REGION_BY_COUNTRY);

/** Country -> region. Unknown/blank falls back to RestOfWorld — the MOST expensive
 *  tier on purpose: an unrecognised country must never under-charge and leave us
 *  covering CC's bill out of pocket. */
export function regionFor(country: string): ShipRegion {
  return REGION_BY_COUNTRY[String(country ?? "").trim().toLowerCase()] ?? "RestOfWorld";
}

/** Round to cents. Money is dollars-as-number here (the quote is display + a single
 *  deposit amount); domain/money.ts usdc() converts to 6dp atomic units at the edge. */
function cents(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * What CC will bill us to ship ONE card, and therefore what we charge the user.
 * `insuredUsd` is the card's CC insured value (Card.valueUsd) — the base for both
 * the 2% withdrawal fee and the insurance test.
 */
export function quoteRedemption(insuredUsd: number, country: string): RedemptionQuote {
  const insured = Math.max(0, Number(insuredUsd) || 0);
  const region = regionFor(country);

  const withdrawFeeUsd = cents(insured * WITHDRAW_FEE_PCT);
  const shippingUsd = cents(RATES[region].base);
  // Signature is a US-only line: every other region has it bundled into the base.
  const signatureUsd = region === "USA" && insured >= SIGNATURE_THRESHOLD_USD ? SIGNATURE_USD : 0;
  // Strictly ABOVE the threshold — CC's wording is "exceeds $5,000", so $5,000 itself is free.
  const insuranceUsd = insured > INSURANCE_THRESHOLD_USD ? cents(insured * INSURANCE_PCT) : 0;

  return {
    region,
    insuredUsd: insured,
    withdrawFeeUsd,
    shippingUsd,
    signatureUsd,
    insuranceUsd,
    totalUsd: cents(withdrawFeeUsd + shippingUsd + signatureUsd + insuranceUsd),
  };
}
