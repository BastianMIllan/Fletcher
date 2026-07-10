// Staged reveal — after the pack blast the card lands BACK to the viewer, dimmed,
// and teasers build the pull up before the flip: ISSUED <year> → CERTIFIED <grade>
// (with the grading company's logo) → TIER <rarity> → the card flips to its front
// and the reveal panel slides in.
//
// One timeline, three consumers (all on the same cinematic clock that starts when
// the boot terminal ends): PackOpen3D needs the flip second, the HTML badge layer
// needs each stage's start, and the provider needs the "revealed" phase moment.
// Stages with missing data (no parseable year / grade) are skipped — the flip
// simply happens sooner.

import type { Card, Rarity } from "./types";

export type RevealStage = {
  key: "year" | "grade" | "tier";
  label: string; // small kicker above the value ("Issued" / "Certified" / "Tier")
  value: string; // the big reveal text ("2019" / "PSA 9" / "RARE")
  logo?: string; // grading-company PNG (public/grading/*.png)
  color?: string; // value color override (rarity tint on the tier stage)
};

// matches the gacha page's rarity palette (dark+crimson theme; Epic is THE red)
const RARITY_COLORS: Record<Rarity, string> = {
  Common: "#9aa1ac",
  Uncommon: "#c9cdd6",
  Rare: "#f2f3f7",
  Epic: "#c6ff3a",
};

const GRADING_LOGOS: Record<string, string> = {
  PSA: "/grading/psa.png",
  CGC: "/grading/cgc.png",
  BGS: "/grading/bgs.png",
};

export function revealStages(
  card: Pick<Card, "name" | "year" | "grade" | "rarity">
): RevealStage[] {
  const out: RevealStage[] = [];

  // year: the card's own field when set, else the leading year in the CC name
  // ("2019 #44 Moltres & Zapdos…")
  const year =
    (card.year && /^(19|20)\d{2}/.exec(card.year)?.[0]) ||
    /\b(19|20)\d{2}\b/.exec(card.name)?.[0];
  if (year) out.push({ key: "year", label: "Issued", value: year });

  // grade: "PSA 9" / "CGC 10" / "BGS 9.5" from the grade field or the name
  const gm = /(PSA|CGC|BGS|Beckett)\s*(10|[1-9](?:\.5)?)\b/i.exec(`${card.grade ?? ""} ${card.name}`);
  if (gm) {
    const company = gm[1].toUpperCase() === "BECKETT" ? "BGS" : gm[1].toUpperCase();
    out.push({ key: "grade", label: "Certified", value: `${company} ${gm[2]}`, logo: GRADING_LOGOS[company] });
  }

  // tier always closes the build-up
  out.push({ key: "tier", label: "Tier", value: card.rarity.toUpperCase(), color: RARITY_COLORS[card.rarity] ?? "#9aa1ac" });
  return out;
}

// ---- timeline (seconds on the cinematic clock; the card lands at 2.3 + 0.45) ----
export const STAGES_START = 3.2; // first badge, just after the card settles
export const STAGE_DUR = 2.1; // per badge — slow enough to breathe (suspense)
export const STAGE_VALUE_DELAY = 0.35; // the kicker fades in first, THEN the value slams
export const FLIP_DUR = 0.7; // back -> front rotation

/** The second the 3D card starts its flip (right after the last badge). */
export function flipAtSec(stageCount: number): number {
  return STAGES_START + stageCount * STAGE_DUR + 0.05;
}

/** When the provider flips phase -> "revealed" (panel slides in after the flip lands). */
export function revealAtMs(stageCount: number): number {
  return Math.round((flipAtSec(stageCount) + FLIP_DUR + 0.35) * 1000);
}
