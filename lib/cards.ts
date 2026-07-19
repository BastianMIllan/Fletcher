import type { Card, Rarity } from "./types";

/** Parse a Collector Crypt card name ("2023 #080 Slowbro PSA 10 Japanese …") into the graded
 *  fields. CC names lead with the year + card number and embed the grade, so these are the
 *  authoritative source for a live pull (the worker doesn't send structured grade attributes).
 *  Anything unparseable comes back empty so the UI shows "—" — NEVER a guessed value, and
 *  NEVER a random mock card's grade (which showed a PSA 10 as "PSA 8"). */
export function parseGradedName(name: string): {
  gradeCompany: Card["gradeCompany"] | undefined;
  gradeNum: number;
  grade: string;
  year: string;
  num?: string;
} {
  const safe = typeof name === "string" ? name : "";
  // grade: PSA/CGC/BGS + 1–10 (allow .5 half-grades, e.g. "BGS 9.5")
  const gm = /\b(PSA|CGC|BGS)\s*(10|[1-9](?:\.5)?)\b/i.exec(safe);
  // No company when the name has no grade token — NEVER guess (a CGC card was showing as "PSA").
  const company = gm ? (gm[1].toUpperCase() as Card["gradeCompany"]) : undefined;
  const year = (/\b(?:19|20)\d{2}\b/.exec(safe) ?? [])[0] ?? "";
  const num = (/#\s*([0-9A-Za-z]+)/.exec(safe) ?? [])[1];
  return {
    gradeCompany: company,
    gradeNum: gm ? parseFloat(gm[2]) : 0,
    grade: gm ? `${company} ${gm[2]}` : "",
    year,
    num: num || undefined,
  };
}

/** Grading fields for a live card: the worker's EXPLICIT metadata attributes win, the
 *  name-parse is the fallback. The on-chain Metaplex name is capped at 32 bytes and can
 *  truncate the grade clean off ("2020 Pokemon Japanese Sword & Sh"), so a card CAN carry
 *  a full grade the name no longer shows. Companies outside our logo set (SGC, TAG, …)
 *  still get their grade text; only the typed logo field stays undefined. */
export function gradedFields(
  name: string,
  explicit?: { gradeCompany?: string; grade?: string; gradeNum?: string }
): ReturnType<typeof parseGradedName> {
  const g = parseGradedName(name);
  const xcRaw = explicit?.gradeCompany?.trim().toUpperCase();
  if (!xcRaw) return g;
  const xc = xcRaw === "BECKETT" ? "BGS" : xcRaw;
  const known = xc === "PSA" || xc === "CGC" || xc === "BGS" ? (xc as Card["gradeCompany"]) : undefined;
  const num = parseFloat(explicit?.gradeNum ?? "");
  return {
    gradeCompany: known ?? g.gradeCompany,
    gradeNum: Number.isFinite(num) && num > 0 ? num : g.gradeNum,
    grade: `${xc} ${explicit?.gradeNum || explicit?.grade || ""}`.trim(),
    year: g.year,
    num: g.num,
  };
}

// Stylized art gradients (mock visuals; the live build pulls CC image URLs).
// Card values are aligned to CC's real tierRanges:
//   common $30–60 · uncommon $60–110 · rare $110–250 · epic $250–5000
const G = {
  fire: "linear-gradient(150deg,#ff7a3d,#ff3d6e 55%,#7a1d3a)",
  water: "linear-gradient(150deg,#36c9ff,#3b6bff 55%,#1a2a7a)",
  grass: "linear-gradient(150deg,#5fe39b,#2fae6a 55%,#155f3a)",
  electric: "linear-gradient(150deg,#ffe14b,#ffb13d 55%,#9a6a1d)",
  psychic: "linear-gradient(150deg,#c77bff,#7b3dff 55%,#3a1d7a)",
  dark: "linear-gradient(150deg,#5a6172,#2a2f3d 55%,#0f1118)",
  gold: "linear-gradient(150deg,#ffd76b,#ffae35 50%,#b5731d)",
  rainbow: "linear-gradient(150deg,#38e0ff,#9b6bff 40%,#ff5cc8 70%,#9aff00)",
};

export const CARD_POOL: Card[] = [
  // ---- Common ($30–60) ----
  c("Caterpie", "Base Set", "1999", "45", "PSA 9", 38, "Common", G.grass, "🐛"),
  c("Magikarp", "Base Set 2", "2000", "35", "PSA 9", 44, "Common", G.water, "🐟"),
  c("Voltorb", "Fossil", "1999", "67", "CGC 9", 33, "Common", G.electric, "⚡"),
  c("Bellsprout", "Jungle", "1999", "49", "PSA 9", 41, "Common", G.grass, "🌱"),
  c("Pidgey", "Base Set", "1999", "57", "PSA 8", 36, "Common", G.dark, "🐦"),
  c("Rattata", "Jungle", "1999", "61", "PSA 9", 31, "Common", G.dark, "🐀"),
  // ---- Uncommon ($60–110) ----
  c("Snubbull", "Unseen Forces", "2005", "74", "PSA 9", 72, "Uncommon", G.psychic, "🌸"),
  c("Eevee", "Jungle", "1999", "51", "PSA 9", 95, "Uncommon", G.dark, "🦊"),
  c("Jolteon", "Jungle", "1999", "4", "PSA 9", 88, "Uncommon", G.electric, "⚡"),
  c("Machoke", "Base Set", "1999", "34", "CGC 9.5", 66, "Uncommon", G.fire, "💪"),
  c("Wartortle", "Base Set", "1999", "42", "PSA 8", 78, "Uncommon", G.water, "🐢"),
  c("Gengar", "Fossil", "1999", "5", "PSA 8", 105, "Uncommon", G.psychic, "👻"),
  // ---- Rare ($110–250) ----
  c("Skarmory", "Neo Discovery", "2001", "13", "CGC 10", 170, "Rare", G.dark, "🦅"),
  c("Suicune", "Neo Revelation", "2001", "14", "PSA 9", 210, "Rare", G.water, "🌊"),
  c("Scizor", "Neo Discovery", "2001", "10", "PSA 9", 140, "Rare", G.fire, "✂️"),
  c("Houndoom", "Neo Discovery", "2001", "4", "PSA 9", 125, "Rare", G.fire, "🔥"),
  c("Dark Charizard", "Team Rocket", "2000", "4", "PSA 7", 240, "Rare", G.dark, "🐉"),
  c("Blastoise", "Base Set", "1999", "2", "CGC 8.5", 230, "Rare", G.water, "🐢"),
  // ---- Epic ($250–5000) — the chase ----
  c("Charizard", "Base Set Unlimited", "1999", "4", "PSA 8", 620, "Epic", G.fire, "🔥"),
  c("Umbreon", "Neo Discovery", "2001", "13", "PSA 9", 430, "Epic", G.psychic, "🌙"),
  c("Lugia", "Neo Genesis", "2000", "9", "PSA 7", 880, "Epic", G.water, "🕊️"),
  c("Umbreon Gold Star", "POP Series 5", "2007", "17", "PSA 9", 3900, "Epic", G.gold, "🌟"),
  c("Pikachu Illustrator", "Promo", "1998", "—", "CGC 5", 4500, "Epic", G.rainbow, "✨"),
  c("Charizard 1st Edition", "Base Set", "1999", "4", "PSA 8", 4800, "Epic", G.gold, "👑"),
];

function c(
  name: string,
  set: string,
  year: string,
  num: string,
  grade: string,
  valueUsd: number,
  rarity: Rarity,
  grad: string,
  glyph: string
): Card {
  const [gc, gn] = grade.split(" ");
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return {
    mint: `${slug}-${num}`.slice(0, 32),
    name,
    set,
    year,
    num,
    gradeCompany: gc as Card["gradeCompany"],
    gradeNum: parseFloat(gn),
    grade,
    valueUsd,
    rarity,
    category: "Pokemon",
    grad,
    glyph,
  };
}

export const POOL_BY_RARITY: Record<Rarity, Card[]> = CARD_POOL.reduce(
  (acc, card) => {
    (acc[card.rarity] ||= []).push(card);
    return acc;
  },
  {} as Record<Rarity, Card[]>
);
