import type { Card, Machine, MachineOdds, PackResult, Rarity, WinnerEntry } from "./types";
import { POOL_BY_RARITY, CARD_POOL } from "./cards";
import { ripPoints } from "./points";

// ============================================================
// FLETCHER (Solana) — resell Collector Crypt's real Pokémon gacha
// machines (source: gacha.collectorcrypt.com/api/machines) at CC's
// base price, with NO added markup: user pays exactly the CC base.
//   $25->$25 · $50->$50 · $100->$100 · $250->$250 · $1000->$1000
// ============================================================
/** FLETCHER margin per pack, in USD ON TOP of CC's live price. The margin never bridges —
 *  gachaCostUsdc stays the raw CC price and the difference stays in the treasury.
 *  Starter runs cheaper on purpose; everything else carries the standard margin. */
export const packFeeUsd = (slug: string): number => (slug === "pokemon_25" ? 2 : 5);
/** @deprecated flat fee replaced by per-pack packFeeUsd — kept so old imports fail loudly in review, not silently */
export const SCALPERS_FEE_USD = 0;

// ---- CC instant-buyback window (see CC-FINDINGS.md) ----
// CC's buyback only honours cards won from a pack, and only within 72h of the rip.
// Capital model (A): we mirror this honestly — no house float to cover aged cards.
export const BUYBACK_WINDOW_MS = 72 * 60 * 60 * 1000; // 72 hours
export const BUYBACK_CAP_USD = 40_000; // CC caps a single buyback at 40k USDC

// payout for an instant buyback: pct% of insured value, capped at 40k USDC
export function buybackPayout(valueUsd: number, pct = 85): number {
  return Math.min(BUYBACK_CAP_USD, Math.round((valueUsd * pct) / 100));
}
export function buybackCapped(valueUsd: number, pct = 85): boolean {
  return (valueUsd * pct) / 100 > BUYBACK_CAP_USD;
}

export interface BuybackStatus {
  eligible: boolean; // can be instant-sold to CC right now
  everEligible: boolean; // was a pack pull at all (marketplace buys never are)
  msLeft: number; // time remaining in the 72h window (0 if expired/ineligible)
}

export function buybackStatus(
  card: { viaRip?: boolean; acquiredAt?: number },
  now: number = Date.now()
): BuybackStatus {
  // acquiredAt must be a plausible ms-epoch (> ~2001) — guards against 0/undefined/garbage.
  const validTs = typeof card.acquiredAt === "number" && card.acquiredAt > 1_000_000_000_000;
  const everEligible = Boolean(card.viaRip && validTs);
  if (!everEligible) return { eligible: false, everEligible: false, msLeft: 0 };
  const msLeft = Math.max(0, (card.acquiredAt as number) + BUYBACK_WINDOW_MS - now);
  return { eligible: msLeft > 0, everEligible: true, msLeft };
}

export function fmtCountdown(ms: number): string {
  if (ms <= 0) return "0m";
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

// odds as CC returns them (fractions) → our MachineOdds[] in %
function odds(common: number, uncommon: number, rare: number, epic: number): MachineOdds[] {
  return [
    { rarity: "Common", pct: +(common * 100).toFixed(1) },
    { rarity: "Uncommon", pct: +(uncommon * 100).toFixed(1) },
    { rarity: "Rare", pct: +(rare * 100).toFixed(1) },
    { rarity: "Epic", pct: +(epic * 100).toFixed(1) },
  ];
}

function machine(
  slug: string,
  name: string,
  basePriceUsd: number,
  evUsd: number,
  glyph: string,
  grad: string,
  accent: string,
  stock: number,
  o: MachineOdds[]
): Machine {
  return {
    id: `m_${slug}`,
    slug,
    name,
    category: "Pokemon",
    basePriceUsd,
    feeUsd: packFeeUsd(slug),
    priceUsd: basePriceUsd + packFeeUsd(slug),
    evUsd,
    buybackPct: 85,
    stock,
    glyph,
    grad,
    accent,
    odds: o,
  };
}

// The REAL public Pokémon lineup on Collector Crypt (verified live), each +$5.
// These are the OFFLINE FALLBACKS — lib/collectorcrypt.ts listMachines() overlays CC's
// live price/odds/ev/buyback/stock on every gacha-page render (30s cache). Buyback %
// differs per machine on CC: 85 (25/50), 90 (100s/250), 93 (1000).
export const MACHINES: Machine[] = [
  machine("pokemon_25", "Starter Pokémon Pack", 25, 28, "🎴", "linear-gradient(150deg,#14f195,#4f8bff)", "#14f195", 2210, odds(0.75, 0.2, 0.04, 0.01)),
  machine("pokemon_50", "Elite Pokémon Pack", 50, 55, "⚡", "linear-gradient(150deg,#9945ff,#4f8bff)", "#9945ff", 1943, odds(0.8, 0.15, 0.04, 0.01)),
  // Sealed Pokémon product (booster boxes, complete sets) — a real CC machine; numbers
  // (price/odds/ev/buyback/stock) refresh live via listMachines(). 90% buyback like the $100s.
  { ...machine("sealed_80", "Sealed Pokémon Pack", 80, 85, "", "linear-gradient(150deg,#d8c9a8,#8a7a4a 55%,#3a3320)", "#d8c9a8", 256, odds(0.8, 0.15, 0.04, 0.01)), buybackPct: 90 },
  // Bronze $100 (CC pokemon_100) replaces the retired Fire & Grass / Water $100s — CC dropped
  // both from /api/machines entirely (verified 2026-09-03), and because the live overlay falls
  // back to these static rows for anything it can't find, they were still being advertised with
  // frozen stock on a machine that no longer exists.
  { ...machine("pokemon_100", "Bronze Pokémon Pack", 100, 105, "🥉", "linear-gradient(150deg,#cd7f32,#7a4a1d 55%,#ffd7a1)", "#cd7f32", 3726, odds(0.8, 0.15, 0.04, 0.01)), buybackPct: 90 },
  // 151 & Friends — CC's $151 Kanto/Mew-era machine (commons ~$82-144 insured, epics to $14k).
  // CC marks it public:false (creator-owned) like the Spider-Man pair, so it's also named in
  // PRIVATE_MACHINES (lib/collectorcrypt.ts) or the live overlay would freeze these fallbacks.
  { ...machine("pokemon_151", "151 & Friends Pack", 151, 160, "", "linear-gradient(150deg,#ff8ad4,#9b6bff 55%,#38e0ff)", "#ff8ad4", 1282, odds(0.75, 0.2, 0.04, 0.01)), buybackPct: 90 },
  { ...machine("pokemon_250", "Legendary Pokémon Pack", 250, 262, "👑", "linear-gradient(150deg,#9aff00,#ff7a3d 55%,#ff5cc8)", "#9aff00", 326, odds(0.75, 0.2, 0.04, 0.01)), buybackPct: 90 },
  // Charizard-themed $250 (CC echarizard_250). Commons $125-250 insured, epics to $25k. public:false
  // on CC, so it's also named in PRIVATE_MACHINES or the live overlay would freeze these fallbacks.
  // No dedicated foil art yet -> packArt maps it to the "fire" foil (Charizard is fire-type).
  { ...machine("echarizard_250", "Charizard Pack", 250, 262, "", "linear-gradient(150deg,#ff9d3d,#ff3d2e 55%,#ffd23d)", "#ff6a2e", 5234, odds(0.75, 0.2, 0.04, 0.01)), buybackPct: 90 },
  // Vintage 90s (CC ev90s_500, their name has a typo: "exclusive vintange 90's 500") — all
  // 1996-1999 slabs: commons $286-495 insured, epics to $20k incl. 1st Ed Base Charizard.
  // NO turbo and NO instant buyback on this machine (sell = marketplace listing only); both
  // flags render in the panel + gate the turbo toggle and instant-sell CTAs. public:false on
  // CC, so it's also in PRIVATE_MACHINES. buybackPct 0 is intentional (overlay preserves it).
  { ...machine("ev90s_500", "Vintage 90s Pack", 500, 528, "", "linear-gradient(150deg,#e8c872,#a06a2c 55%,#4a3312)", "#e8c872", 442, odds(0.75, 0.2, 0.04, 0.01)), buybackPct: 0, noTurbo: true, noBuyback: true },
  // Hyper $500 (CC pokemon_500) — closes the gap between Legendary $250 and Grail $1000.
  { ...machine("pokemon_500", "Hyper Pokémon Pack", 500, 525, "🔆", "linear-gradient(150deg,#ffd23d,#ff7a3d 55%,#9b6bff)", "#ffd23d", 1034, odds(0.75, 0.2, 0.04, 0.01)), buybackPct: 90 },
  { ...machine("pokemon_1000", "Grail Pokémon Pack", 1000, 1015, "💎", "linear-gradient(150deg,#38e0ff,#9b6bff 50%,#9aff00)", "#38e0ff", 41, odds(0.75, 0.2, 0.04, 0.01)), buybackPct: 93 },
  // Mythic — CC's top Pokémon pack ($2,500): grail-tier epics (Base Set Charizard, PSA 10
  // Lugia, CGC 10 Gengar). Public + stocked; numbers refresh live via listMachines().
  { ...machine("pokemon_2500", "Mythic Pokémon Pack", 2500, 2550, "", "linear-gradient(150deg,#ff5cc8,#9b6bff 50%,#38e0ff)", "#ff5cc8", 594, odds(0.75, 0.2, 0.04, 0.01)), buybackPct: 93 },
  // Celestial $5000 — CC's new flagship (pokemon_5000, public). Commons $2.5k-5k, epics to $280k
  // (Skyridge/Legendary Collection Charizards, Shining Gyarados). Top of the ladder -> grail foil art.
  { ...machine("pokemon_5000", "Celestial Pokémon Pack", 5000, 5095, "", "linear-gradient(150deg,#ffe08a,#a066ff 50%,#38e0ff)", "#ffe08a", 613, odds(0.75, 0.2, 0.04, 0.01)), buybackPct: 93 },
  // One Piece — CC runs two One Piece gachas (verified live): the $50 Ocean Blue and the
  // $250 Gacha. Prices/odds/ev refresh from lib/collectorcrypt.ts; these are the fallbacks.
  {
    ...machine("onepiece_50", "One Piece Ocean Blue Pack", 50, 55, "🌊", "linear-gradient(150deg,#38a3ff,#0a2a6e)", "#38a3ff", 604, odds(0.8, 0.15, 0.04, 0.01)),
    category: "One Piece",
  },
  {
    ...machine("onepiece_250", "One Piece Gacha Pack", 250, 261, "🏴‍☠️", "linear-gradient(150deg,#e23b3b,#1a3a6e)", "#e23b3b", 326, odds(0.75, 0.2, 0.04, 0.01)),
    category: "One Piece",
    buybackPct: 90,
  },
  // Emperor — CC's $1,000 One Piece machine (public, verified rippable via the worker
  // /machine-stock probe 2026-07-22): PSA 10 Nami, serialized Zoro, Luffy Leader cards.
  // 93% buyback like the Pokémon grails; numbers refresh live via listMachines().
  {
    ...machine("onepiece_1000", "One Piece Emperor Pack", 1000, 1020, "⚓", "linear-gradient(150deg,#ffd23d,#e23b3b 55%,#1a3a6e)", "#ffd23d", 1114, odds(0.75, 0.2, 0.04, 0.01)),
    category: "One Piece",
    buybackPct: 93,
  },
  // Sports — CC's Sports gacha: real graded sports cards (Mahomes, Ohtani, Brady…) plus the
  // newly added World Cup tickets. Public + well stocked; numbers refresh live via listMachines().
  {
    ...machine("sports_100", "Sports Pack", 100, 106, "", "linear-gradient(150deg,#3b82f6,#22c55e 55%,#14532d)", "#3b82f6", 833, odds(0.75, 0.2, 0.04, 0.01)),
    category: "Sports",
    buybackPct: 90,
  },
  // CC's 12 per-sport machines (launched 2026-07-22): Football / Soccer / Baseball / Basketball,
  // each in $50 / $100 / $250. Numbers refresh live via listMachines(); these are fallbacks from
  // the live rows at add time. The three $50s marked public:false on CC (football/baseball/
  // basketball) are in PRIVATE_MACHINES; soccer_50 is public and runs a 90% buyback (CC's data).
  { ...machine("football_50", "Football Pack", 50, 55, "", "linear-gradient(150deg,#b5651d,#5c2e0d)", "#b5651d", 591, odds(0.8, 0.15, 0.04, 0.01)), category: "Sports" },
  { ...machine("football_100", "Football Elite Pack", 100, 105, "", "linear-gradient(150deg,#b5651d,#5c2e0d)", "#b5651d", 600, odds(0.75, 0.2, 0.04, 0.01)), category: "Sports", buybackPct: 90 },
  { ...machine("football_250", "Football Legendary Pack", 250, 262, "", "linear-gradient(150deg,#b5651d,#5c2e0d)", "#b5651d", 411, odds(0.75, 0.2, 0.04, 0.01)), category: "Sports", buybackPct: 90 },
  { ...machine("soccer_50", "Soccer Pack", 50, 52, "", "linear-gradient(150deg,#22c55e,#0a5c2e)", "#22c55e", 259, odds(0.8, 0.15, 0.04, 0.01)), category: "Sports", buybackPct: 90 },
  { ...machine("soccer_100", "Soccer Elite Pack", 100, 104, "", "linear-gradient(150deg,#22c55e,#0a5c2e)", "#22c55e", 239, odds(0.75, 0.2, 0.04, 0.01)), category: "Sports", buybackPct: 90 },
  { ...machine("soccer_250", "Soccer Legendary Pack", 250, 263, "", "linear-gradient(150deg,#22c55e,#0a5c2e)", "#22c55e", 177, odds(0.75, 0.2, 0.04, 0.01)), category: "Sports", buybackPct: 90 },
  { ...machine("baseball_50", "Baseball Pack", 50, 55, "", "linear-gradient(150deg,#e23b3b,#7a1f1f)", "#e23b3b", 723, odds(0.8, 0.15, 0.04, 0.01)), category: "Sports" },
  { ...machine("baseball_100", "Baseball Elite Pack", 100, 105, "", "linear-gradient(150deg,#e23b3b,#7a1f1f)", "#e23b3b", 684, odds(0.75, 0.2, 0.04, 0.01)), category: "Sports", buybackPct: 90 },
  { ...machine("baseball_250", "Baseball Legendary Pack", 250, 261, "", "linear-gradient(150deg,#e23b3b,#7a1f1f)", "#e23b3b", 383, odds(0.75, 0.2, 0.04, 0.01)), category: "Sports", buybackPct: 90 },
  { ...machine("basketball_50", "Basketball Pack", 50, 56, "", "linear-gradient(150deg,#ff7a3d,#8a3d12)", "#ff7a3d", 472, odds(0.8, 0.15, 0.04, 0.01)), category: "Sports" },
  { ...machine("basketball_100", "Basketball Elite Pack", 100, 105, "", "linear-gradient(150deg,#ff7a3d,#8a3d12)", "#ff7a3d", 527, odds(0.75, 0.2, 0.04, 0.01)), category: "Sports", buybackPct: 90 },
  { ...machine("basketball_250", "Basketball Legendary Pack", 250, 262, "", "linear-gradient(150deg,#ff7a3d,#8a3d12)", "#ff7a3d", 301, odds(0.75, 0.2, 0.04, 0.01)), category: "Sports", buybackPct: 90 },
  { ...machine("sports_500", "All-Star Sports Pack", 500, 510, "🏆", "linear-gradient(150deg,#ffd23d,#3b82f6 55%,#14532d)", "#ffd23d", 782, odds(0.75, 0.2, 0.04, 0.01)), category: "Sports", buybackPct: 93 },

  // Anime pop culture (CC anime_75) and WATCHES (ewatch_250 / ewatch_500). CC files both under
  // its catch-all "Others" menu; we give them their own tabs. Watches are the first non-card
  // vertical on FLETCHER — graded/authenticated timepieces, ripped and mirrored on the same rails.
  { ...machine("anime_75", "Anime Pop Culture Pack", 75, 83, "🌸", "linear-gradient(150deg,#ff5cc8,#9b6bff 55%,#38e0ff)", "#ff5cc8", 4015, odds(0.8, 0.15, 0.04, 0.01)), category: "Anime" },
  { ...machine("ewatch_250", "Watch Pack", 250, 263, "⌚", "linear-gradient(150deg,#c0c6d0,#5a6270 55%,#e8edf5)", "#c0c6d0", 3155, odds(0.75, 0.2, 0.04, 0.01)), category: "Watches", buybackPct: 90 },
  { ...machine("ewatch_500", "Watch Elite Pack", 500, 518, "⌚", "linear-gradient(150deg,#ffd7a1,#b08d57 55%,#3a2f1d)", "#d4a86a", 2304, odds(0.75, 0.2, 0.04, 0.01)), category: "Watches", buybackPct: 93 },
  // Marvel — CC's two comic gachas (espider_25 / espider_50): graded slabs and comics
  // (1973 Amazing Spider-Man, Spider-Man 2099 CGC 9.8…). CC marks both `public:false` and
  // creator-owned, so they're absent from CC's storefront but sell keylessly like any other
  // machine — see PRIVATE_MACHINES in lib/collectorcrypt.ts, which is what keeps these two
  // refreshing live instead of freezing on the numbers below.
  // CC's own name field is wrong for espider_50 (it repeats "CB Spider-Man 25"), which is
  // harmless only because overlayLive never copies CC's name — don't "fix" it to pull one.
  {
    ...machine("espider_25", "Spider-Man Pack", 25, 25, "🕷️", "linear-gradient(150deg,#e23b3b,#3b6bff)", "#e23b3b", 421, odds(0.8, 0.15, 0.04, 0.01)),
    category: "Marvel",
  },
  {
    ...machine("espider_50", "Spider-Man Elite Pack", 50, 52, "🕸️", "linear-gradient(150deg,#1a1a2e,#e23b3b 55%,#3b6bff)", "#3b6bff", 304, odds(0.75, 0.2, 0.04, 0.01)),
    category: "Marvel",
  },
];

export const CATEGORIES: { key: string; label: string; logo: string }[] = [
  { key: "Pokemon", label: "Pokémon", logo: "/logo-pokemon.png" },
  { key: "One Piece", label: "One Piece", logo: "/logo-onepiece.png" },
  { key: "Sports", label: "Sports", logo: "/logo-sports.png" },
  // "Marvel", not "Spider-Man": the espider pools also hold Hulk, Punisher and Green Goblin
  // slabs. logo-marvel.png is the source art trimmed to its alpha bounds — the raw file had a
  // 1280x720 canvas around a 1212x487 wordmark, which .cat-tab img (height:32px) would have
  // scaled to ~22px tall next to Sports' 32px.
  { key: "Marvel", label: "Marvel", logo: "/logo-marvel.png" },
  // No brand art for these two — .cat-tab renders a styled wordmark when logo is empty.
  { key: "Anime", label: "Anime", logo: "" },
  { key: "Watches", label: "Watches", logo: "" },
];

export function getMachine(slug: string): Machine | undefined {
  return MACHINES.find((m) => m.slug === slug);
}

// Which foil pack art each machine rips. Only the PNG differs — same 3D animation.
// One Piece has no dedicated art yet, so it falls back to the Grail pack.
const PACK_BY_SLUG: Record<string, string> = {
  pokemon_25: "starter",
  pokemon_50: "elite",
  pokemon_100: "elite", // no dedicated foil art — Bronze sits next to Elite in the ladder
  pokemon_500: "grail",
  pokemon_151: "legendary", // no dedicated foil art yet — the $250 art is the closest tier
  pokemon_250: "legendary",
  echarizard_250: "fire", // Charizard is fire-type — the fire foil art is the on-theme match
  ev90s_500: "grail", // vintage — no dedicated foil art yet; grail is the closest tier
  pokemon_1000: "grail",
  pokemon_5000: "grail", // Celestial flagship — grail is the top foil art

  onepiece_250: "grail",
  onepiece_1000: "grail",
  espider_25: "marvel",
  espider_50: "marvel",
};
export function packArt(slug: string): { front: string; back: string } {
  const key = PACK_BY_SLUG[slug] ?? "grail";
  return { front: `/pack-${key}-front.png`, back: `/pack-${key}-back.png` };
}

// ---- seeded PRNG (deterministic SSR) ----
export function mulberry32(seed: number) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pickRarity(m: Machine, rnd: () => number): Rarity {
  const roll = rnd() * 100;
  let acc = 0;
  for (const o of m.odds) {
    acc += o.pct;
    if (roll <= acc) return o.rarity;
  }
  return m.odds[0].rarity;
}

function pickCard(rarity: Rarity, rnd: () => number): Card {
  const pool = POOL_BY_RARITY[rarity] ?? POOL_BY_RARITY.Common;
  return pool[Math.floor(rnd() * pool.length)];
}

function hexRoll(rnd: () => number, len = 16): string {
  let s = "";
  const hex = "0123456789abcdef";
  for (let i = 0; i < len; i++) s += hex[Math.floor(rnd() * 16)];
  return s;
}

// openPack — mirrors CC POST /api/openPack { rarity, roll, nftWon, points }
export function openPack(m: Machine, rnd: () => number = Math.random): PackResult {
  const rarity = pickRarity(m, rnd);
  const card = pickCard(rarity, rnd);
  return {
    memo: hexRoll(rnd, 24),
    card,
    rarity,
    roll: hexRoll(rnd, 64),
    points: ripPoints(m.priceUsd), // published rate (lib/points.ts), not a random roll
    ts: Date.now(),
  };
}

function seededAddr(rnd: () => number): string {
  const b58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let s = "";
  for (let i = 0; i < 44; i++) s += b58[Math.floor(rnd() * b58.length)];
  return s;
}

export function seededWinners(count = 16, seed = 7331): WinnerEntry[] {
  const rnd = mulberry32(seed);
  const out: WinnerEntry[] = [];
  const showy = CARD_POOL.filter((card) => card.rarity !== "Common");
  for (let i = 0; i < count; i++) {
    const card = showy[Math.floor(rnd() * showy.length)];
    out.push({
      winner: seededAddr(rnd),
      card,
      rarity: card.rarity,
      ts: 1780440000000 - i * 1000 * 60 * (2 + Math.floor(rnd() * 9)),
    });
  }
  return out;
}

export function randomWinner(): WinnerEntry {
  const showy = CARD_POOL.filter((card) => card.rarity !== "Common");
  const card = showy[Math.floor(Math.random() * showy.length)];
  return { winner: seededAddr(Math.random), card, rarity: card.rarity, ts: Date.now() };
}

export function usd(n: number, max = 0): string {
  return n.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 0,
    maximumFractionDigits: n < 100 && max === 0 ? 2 : max,
  });
}

export function shortAddr(a: string, n = 4): string {
  if (!a) return "—";
  return `${a.slice(0, n)}…${a.slice(-n)}`;
}

export const RARITY_COLOR: Record<Rarity, string> = {
  Common: "var(--r-common)",
  Uncommon: "var(--r-uncommon)",
  Rare: "var(--r-rare)",
  Epic: "var(--r-epic)",
};
