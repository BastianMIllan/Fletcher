// ============================================================
// Machine catalog API — a server-side port of the frontend catalog
// (QUIVER/lib/engine.ts MACHINES + lib/collectorcrypt.ts listMachines()).
// Serves GET /machines: every FLETCHER machine with LIVE CC price/EV/
// odds/stock overlaid onto static fallbacks. This is the single source
// agents (and the ACP seller + offerings script) enumerate against.
//
// Contract (consumed verbatim by acp-service and the offerings script):
//   { machines: [{ slug, name, category, priceUsd, evUsd, buybackPct,
//                  noTurbo, noBuyback, odds: {common,uncommon,rare,epic},   // pct
//                  stock: {common,uncommon,rare,epic,total} }],
//     updatedAt, live }
// `live` is false when CC was unreachable and the static fallbacks are
// being served (per-tier stock unknown -> zeros, total = fallback total).
// ============================================================

import { packMarginUsd } from "./margin";

export type MachineCategory = "Pokemon" | "One Piece" | "Sports" | "Marvel" | "Anime" | "Watches";

export type CatalogMachine = {
  slug: string; // CC machine code
  name: string; // FLETCHER display name (ours, never CC's — CC's own names have typos)
  category: MachineCategory;
  priceUsd: number; // fallback RAW CC price; live overlays it, and the served row adds the FLETCHER margin (src/margin.ts)
  evUsd: number; // fallback; live EV overlays
  buybackPct: number; // fallback; live instantBuyback overlays (pinned 0 when noBuyback)
  stock: number; // fallback TOTAL stock (per-tier unknown offline)
  odds: { common: number; uncommon: number; rare: number; epic: number }; // pct
  noTurbo?: boolean;
  noBuyback?: boolean;
};

export type MachineRow = {
  slug: string;
  name: string;
  category: MachineCategory;
  priceUsd: number; // STICKER: CC's live price + the FLETCHER margin — what a buyer pays
  basePriceUsd: number; // CC's raw price — what actually bridges (gachaCost derives from this)
  feeUsd: number; // the FLETCHER margin (priceUsd - basePriceUsd), per src/margin.ts
  evUsd: number;
  buybackPct: number;
  noTurbo: boolean;
  noBuyback: boolean;
  odds: { common: number; uncommon: number; rare: number; epic: number };
  stock: { common: number; uncommon: number; rare: number; epic: number; total: number };
};

export type MachinesResponse = { machines: MachineRow[]; updatedAt: number; live: boolean };

// CC marks creator-owned machines public:false — hidden from CC's own storefront but still
// sold keylessly. They must be named here or the live overlay skips them and their fallback
// numbers freeze forever. Mirrors PRIVATE_MACHINES in QUIVER/lib/collectorcrypt.ts exactly.
export const PRIVATE_MACHINES = new Set(["espider_25", "espider_50", "pokemon_151", "ev90s_500", "echarizard_250", "football_50", "baseball_50", "basketball_50"]);

const O_80 = { common: 80, uncommon: 15, rare: 4, epic: 1 };
const O_75 = { common: 75, uncommon: 20, rare: 4, epic: 1 };

// Port of QUIVER/lib/engine.ts MACHINES (fallback numbers as of 2026-07; live overlay
// refreshes price/ev/buyback/odds/stock every 30s). Order preserved.
export const CATALOG: CatalogMachine[] = [
  // ---- Pokemon ----
  { slug: "pokemon_25", name: "Starter Pokémon Pack", category: "Pokemon", priceUsd: 25, evUsd: 28, buybackPct: 85, stock: 2210, odds: O_75 },
  { slug: "pokemon_50", name: "Elite Pokémon Pack", category: "Pokemon", priceUsd: 50, evUsd: 55, buybackPct: 85, stock: 1943, odds: O_80 },
  { slug: "sealed_80", name: "Sealed Pokémon Pack", category: "Pokemon", priceUsd: 80, evUsd: 85, buybackPct: 90, stock: 256, odds: O_80 },
  // firegrass_100 and water_100 were RETIRED by CC (gone from /api/machines entirely, verified
  // 2026-09-03). They were still listed here, and because overlayLive falls back to the static
  // row for anything the live feed omits, the site advertised them with frozen stock — a buyer
  // would have paid and the rip would have died at the CC leg. Removed rather than left to rot.
  { slug: "pokemon_100", name: "Bronze Pokémon Pack", category: "Pokemon", priceUsd: 100, evUsd: 105, buybackPct: 90, stock: 3726, odds: O_80 },
  { slug: "pokemon_151", name: "151 & Friends Pack", category: "Pokemon", priceUsd: 151, evUsd: 160, buybackPct: 90, stock: 1282, odds: O_75 },
  { slug: "pokemon_250", name: "Legendary Pokémon Pack", category: "Pokemon", priceUsd: 250, evUsd: 262, buybackPct: 90, stock: 326, odds: O_75 },
  // Charizard-themed $250 (CC code echarizard_250, public:false -> listed in PRIVATE_MACHINES). Live
  // overlay refreshes stock/ev; static fallbacks from CC as of 2026-07 (ev 262, stock 5234).
  { slug: "echarizard_250", name: "Charizard Pack", category: "Pokemon", priceUsd: 250, evUsd: 262, buybackPct: 90, stock: 5234, odds: O_75 },
  // Vintage 90s: NO turbo, NO instant buyback (sell = marketplace listing only). buybackPct 0
  // is intentional — CC's metadata claims instantBuyback:90 but vintage cards are ineligible.
  { slug: "ev90s_500", name: "Vintage 90s Pack", category: "Pokemon", priceUsd: 500, evUsd: 528, buybackPct: 0, stock: 442, odds: O_75, noTurbo: true, noBuyback: true },
  { slug: "pokemon_500", name: "Hyper Pokémon Pack", category: "Pokemon", priceUsd: 500, evUsd: 525, buybackPct: 90, stock: 1034, odds: O_75 },
  { slug: "pokemon_1000", name: "Grail Pokémon Pack", category: "Pokemon", priceUsd: 1000, evUsd: 1015, buybackPct: 93, stock: 41, odds: O_75 },
  { slug: "pokemon_2500", name: "Mythic Pokémon Pack", category: "Pokemon", priceUsd: 2500, evUsd: 2550, buybackPct: 93, stock: 594, odds: O_75 },
  // Celestial $5000 — CC's new flagship (pokemon_5000, public). Commons $2.5k-5k, epics to $280k
  // (Skyridge/Legendary Collection Charizards, Shining Gyarados). Live overlay refreshes stock/ev.
  { slug: "pokemon_5000", name: "Celestial Pokémon Pack", category: "Pokemon", priceUsd: 5000, evUsd: 5095, buybackPct: 93, stock: 613, odds: O_75 },
  // ---- One Piece ----
  { slug: "onepiece_50", name: "One Piece Ocean Blue Pack", category: "One Piece", priceUsd: 50, evUsd: 55, buybackPct: 85, stock: 604, odds: O_80 },
  { slug: "onepiece_250", name: "One Piece Gacha Pack", category: "One Piece", priceUsd: 250, evUsd: 261, buybackPct: 90, stock: 326, odds: O_75 },
  { slug: "onepiece_1000", name: "One Piece Emperor Pack", category: "One Piece", priceUsd: 1000, evUsd: 1020, buybackPct: 93, stock: 1114, odds: O_75 },
  // ---- Sports ----
  { slug: "sports_100", name: "Sports Pack", category: "Sports", priceUsd: 100, evUsd: 106, buybackPct: 90, stock: 833, odds: O_75 },
  { slug: "football_50", name: "Football Pack", category: "Sports", priceUsd: 50, evUsd: 55, buybackPct: 85, stock: 591, odds: O_80 },
  { slug: "football_100", name: "Football Elite Pack", category: "Sports", priceUsd: 100, evUsd: 105, buybackPct: 90, stock: 600, odds: O_75 },
  { slug: "football_250", name: "Football Legendary Pack", category: "Sports", priceUsd: 250, evUsd: 262, buybackPct: 90, stock: 411, odds: O_75 },
  { slug: "soccer_50", name: "Soccer Pack", category: "Sports", priceUsd: 50, evUsd: 52, buybackPct: 90, stock: 259, odds: O_80 },
  { slug: "soccer_100", name: "Soccer Elite Pack", category: "Sports", priceUsd: 100, evUsd: 104, buybackPct: 90, stock: 239, odds: O_75 },
  { slug: "soccer_250", name: "Soccer Legendary Pack", category: "Sports", priceUsd: 250, evUsd: 263, buybackPct: 90, stock: 177, odds: O_75 },
  { slug: "baseball_50", name: "Baseball Pack", category: "Sports", priceUsd: 50, evUsd: 55, buybackPct: 85, stock: 723, odds: O_80 },
  { slug: "baseball_100", name: "Baseball Elite Pack", category: "Sports", priceUsd: 100, evUsd: 105, buybackPct: 90, stock: 684, odds: O_75 },
  { slug: "baseball_250", name: "Baseball Legendary Pack", category: "Sports", priceUsd: 250, evUsd: 261, buybackPct: 90, stock: 383, odds: O_75 },
  { slug: "basketball_50", name: "Basketball Pack", category: "Sports", priceUsd: 50, evUsd: 56, buybackPct: 85, stock: 472, odds: O_80 },
  { slug: "basketball_100", name: "Basketball Elite Pack", category: "Sports", priceUsd: 100, evUsd: 105, buybackPct: 90, stock: 527, odds: O_75 },
  { slug: "basketball_250", name: "Basketball Legendary Pack", category: "Sports", priceUsd: 250, evUsd: 262, buybackPct: 90, stock: 301, odds: O_75 },
  { slug: "sports_500", name: "All-Star Sports Pack", category: "Sports", priceUsd: 500, evUsd: 510, buybackPct: 93, stock: 782, odds: O_75 },
  // ---- Marvel ---- (espider_50's CC name field is wrong upstream — names are always ours)
  { slug: "espider_25", name: "Spider-Man Pack", category: "Marvel", priceUsd: 25, evUsd: 25, buybackPct: 85, stock: 421, odds: O_80 },
  { slug: "espider_50", name: "Spider-Man Elite Pack", category: "Marvel", priceUsd: 50, evUsd: 52, buybackPct: 85, stock: 304, odds: O_75 },

  // ---- Anime ---- (CC groups this under "Others"; it's its own tab for us)
  { slug: "anime_75", name: "Anime Pop Culture Pack", category: "Anime", priceUsd: 75, evUsd: 83, buybackPct: 85, stock: 4015, odds: O_80 },

  // ---- Watches ---- (not cards at all: graded/authenticated timepieces, same rip + mirror rails)
  { slug: "ewatch_250", name: "Watch Pack", category: "Watches", priceUsd: 250, evUsd: 263, buybackPct: 90, stock: 3155, odds: O_75 },
  { slug: "ewatch_500", name: "Watch Elite Pack", category: "Watches", priceUsd: 500, evUsd: 518, buybackPct: 93, stock: 2304, odds: O_75 },
];

const CC_GACHA = process.env.CC_GACHA_URL ?? "https://gacha.collectorcrypt.com";
const CACHE_MS = 30_000;
const FETCH_TIMEOUT_MS = 8_000;

function pct(n: unknown): number {
  return +(((Number(n) || 0) * 100).toFixed(1));
}

/** Static fallback row (contract shape; per-tier stock unknown offline -> zeros). */
function fallbackRow(m: CatalogMachine): MachineRow {
  return {
    slug: m.slug,
    name: m.name,
    category: m.category,
    // the advertised price = CC's price + the FLETCHER margin (what a buyer actually pays);
    // catalog fallbacks stay raw so they keep documenting CC's own numbers
    priceUsd: m.priceUsd + packMarginUsd(m.slug),
    basePriceUsd: m.priceUsd,
    feeUsd: packMarginUsd(m.slug),
    evUsd: m.evUsd,
    buybackPct: m.noBuyback ? 0 : m.buybackPct,
    noTurbo: Boolean(m.noTurbo),
    noBuyback: Boolean(m.noBuyback),
    odds: { ...m.odds },
    stock: { common: 0, uncommon: 0, rare: 0, epic: 0, total: m.stock },
  };
}

// CC machine fields: code, name, price, ev, public, instantBuyback,
//   odds {common,uncommon,rare,epic} (fractions), stock {common,uncommon,rare,epic}
function overlayLive(m: CatalogMachine, r: Record<string, unknown> | undefined): MachineRow {
  const base = fallbackRow(m);
  if (!r) return base;
  const o = (r.odds ?? {}) as Record<string, unknown>;
  const odds = { common: pct(o.common), uncommon: pct(o.uncommon), rare: pct(o.rare), epic: pct(o.epic) };
  const s = (r.stock ?? {}) as Record<string, unknown>;
  const stock = {
    common: Number(s.common) || 0,
    uncommon: Number(s.uncommon) || 0,
    rare: Number(s.rare) || 0,
    epic: Number(s.epic) || 0,
    total: 0,
  };
  stock.total = stock.common + stock.uncommon + stock.rare + stock.epic;
  return {
    ...base,
    priceUsd: (Number(r.price) || m.priceUsd) + packMarginUsd(m.slug),
    basePriceUsd: Number(r.price) || m.priceUsd,
    evUsd: Math.round(Number(r.ev)) || m.evUsd,
    // A noBuyback machine stays 0% no matter what CC's metadata claims (ev90s_500 reports
    // instantBuyback:90 but its cards aren't buyback-eligible — advertising it would promise
    // a payout the sell flow can't deliver).
    buybackPct: m.noBuyback ? 0 : Number(r.instantBuyback) || m.buybackPct,
    odds: odds.common + odds.uncommon + odds.rare + odds.epic > 0 ? odds : base.odds,
    stock: stock.total > 0 ? stock : base.stock,
  };
}

async function fetchCcMachines(): Promise<Map<string, Record<string, unknown>>> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${CC_GACHA}/api/machines`, { headers: { accept: "application/json" }, signal: ctl.signal });
    if (!res.ok) throw new Error(`CC /api/machines ${res.status}`);
    const rows = ((await res.json()) as { machines?: Record<string, unknown>[] })?.machines;
    if (!Array.isArray(rows)) throw new Error("CC /api/machines: no machines array");
    return new Map(rows.filter((r) => r.public || PRIVATE_MACHINES.has(String(r.code))).map((r) => [String(r.code), r]));
  } finally {
    clearTimeout(timer);
  }
}

let cache: { at: number; res: MachinesResponse } | undefined;
let inflight: Promise<MachinesResponse> | undefined;

/** The GET /machines payload: catalog + live CC overlay, 30s in-memory cache
 *  (concurrent callers share one CC fetch). CC down -> static fallbacks, live:false. */
export async function listMachinesLive(): Promise<MachinesResponse> {
  const now = Date.now();
  if (cache && now - cache.at < CACHE_MS) return cache.res;
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const live = await fetchCcMachines();
      const res: MachinesResponse = { machines: CATALOG.map((m) => overlayLive(m, live.get(m.slug))), updatedAt: Date.now(), live: true };
      cache = { at: Date.now(), res };
      return res;
    } catch {
      // CC down/slow: serve fallbacks (short-cache them too so we retry CC every 30s, not per request)
      const res: MachinesResponse = { machines: CATALOG.map((m) => fallbackRow(m)), updatedAt: Date.now(), live: false };
      cache = { at: Date.now(), res };
      return res;
    } finally {
      inflight = undefined;
    }
  })();
  return inflight;
}
