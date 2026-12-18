// FLETCHER pack margin — the house fee charged ON TOP of CC's live pack price.
//
// One deterministic function of the machine slug, mirrored EXACTLY by the frontend
// (frontend lib/engine.ts packFeeUsd): $2 on the starter pack, $5 on everything else.
// The margin never bridges — gachaCostUsdc stays the raw CC price, so the difference
// (pricePaid - gachaCost) simply remains in the treasury after the deposit lands.
//
// Enforcement lives at the EXTERNAL doors only (POST /rip and /gift/create in server.ts,
// env-gated by RIP_MARGIN_ENFORCE) so internal flows — giveaway prizes, hyperpack and
// stake-raffle prize rips, X-bot rips, ACP fulfillment, battle resumes — are untouched.

export const packMarginUsd = (slug: string): number => (slug === "pokemon_25" ? 2 : 5);

/** The margin in 6-decimal USDG base units, the shape the rip inputs speak. */
export const packMarginBase = (slug: string): bigint => BigInt(packMarginUsd(slug) * 1_000_000);
