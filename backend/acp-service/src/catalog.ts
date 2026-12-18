// FLETCHER machine catalog client — consumes the worker's GET /machines contract.
//
// This module owns two things:
//   1. offeringName(m) — THE deterministic bridge between a catalog machine and its
//      registry offering name. The offerings-registration script uses the SAME pure
//      function; if the format changes, change it in both places in lockstep.
//   2. fetchMachines(workerUrl) — defensive fetch + parse of the /machines payload.
//      The worker is trusted, but parse defensively anyway so a partial deploy or
//      a bad row can never crash the seller loop.

export type Machine = {
  slug: string; // CC machine code, e.g. "pokemon_50"
  name: string; // FLETCHER display name, e.g. "Elite Pokemon Pack"
  category: string; // Pokemon | One Piece | Sports | Marvel
  priceUsd: number; // STICKER: live CC price + the FLETCHER margin — what offerings quote
  basePriceUsd: number; // live CC RAW price — the actual cost-to-serve (deposit derives from this)
  evUsd: number; // live EV
  buybackPct: number; // 0 when noBuyback
  noTurbo: boolean;
  noBuyback: boolean;
  odds: Record<string, number>; // pct by rarity
  stock: Record<string, number>; // counts by rarity + total
};

export type MachinesResponse = {
  machines: Machine[];
  updatedAt: number;
};

// The deterministic name<->slug bridge. Registry offering names must be unique;
// this format is unique across the FLETCHER catalog. The name is CANONICALIZED here
// (NFC + trim) so the registration script and the runtime seller derive the same bytes
// even if the /machines feed ever carries stray whitespace or a decomposed accent —
// generate-offerings.ts consumes RAW rows while the seller consumes parseMachine-trimmed
// ones, and an offering registered under one byte string but looked up under another is
// permanently unmapped (every funded job on it becomes a manual refund).
export function offeringName(m: Pick<Machine, "name" | "priceUsd">): string {
  return "Rip: " + m.name.normalize("NFC").trim() + " ($" + m.priceUsd + ")";
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function numberMap(v: unknown): Record<string, number> {
  const rec = asRecord(v);
  const out: Record<string, number> = {};
  if (!rec) return out;
  for (const [k, val] of Object.entries(rec)) {
    if (typeof val === "number" && Number.isFinite(val)) out[k] = val;
  }
  return out;
}

// Parse one machine row; returns undefined (row skipped) when the load-bearing
// fields (slug, name, priceUsd) are missing or malformed.
export function parseMachine(v: unknown): Machine | undefined {
  const r = asRecord(v);
  if (!r) return undefined;
  const slug = typeof r.slug === "string" ? r.slug.trim() : "";
  const name = typeof r.name === "string" ? r.name.trim() : "";
  const priceUsd = typeof r.priceUsd === "number" && Number.isFinite(r.priceUsd) ? r.priceUsd : NaN;
  if (!slug || !name || !(priceUsd > 0)) return undefined;
  // basePriceUsd = CC's raw price (what the rip actually costs to serve); priceUsd is the
  // STICKER incl. the FLETCHER margin. Old /machines payloads lack the field — fall back to
  // priceUsd so a mixed-version window degrades to the old (margin-free-cost) behavior.
  const basePriceUsd =
    typeof r.basePriceUsd === "number" && Number.isFinite(r.basePriceUsd) && r.basePriceUsd > 0 ? r.basePriceUsd : priceUsd;
  return {
    slug,
    name,
    category: typeof r.category === "string" ? r.category : "",
    priceUsd,
    basePriceUsd,
    evUsd: typeof r.evUsd === "number" && Number.isFinite(r.evUsd) ? r.evUsd : 0,
    buybackPct: typeof r.buybackPct === "number" && Number.isFinite(r.buybackPct) ? r.buybackPct : 0,
    noTurbo: r.noTurbo === true,
    noBuyback: r.noBuyback === true,
    odds: numberMap(r.odds),
    stock: numberMap(r.stock),
  };
}

export function parseMachines(json: unknown): Machine[] {
  const r = asRecord(json);
  const raw = r && Array.isArray(r.machines) ? r.machines : [];
  const out: Machine[] = [];
  for (const row of raw) {
    const m = parseMachine(row);
    if (m) out.push(m);
  }
  return out;
}

export async function fetchMachines(workerUrl: string): Promise<Machine[]> {
  const r = await fetch(`${workerUrl}/machines`, { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`GET /machines -> HTTP ${r.status}`);
  const json = (await r.json()) as unknown;
  return parseMachines(json);
}
