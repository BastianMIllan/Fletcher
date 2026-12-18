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
  Epic: "#9aff00",
};

const GRADING_LOGOS: Record<string, string> = {
  PSA: "/grading/psa.png",
  CGC: "/grading/cgc.png",
  BGS: "/grading/bgs.png",
};

export function revealStages(
  card: Pick<Card, "name" | "year" | "grade" | "rarity"> & { gradeCompany?: string; gradeNum?: string | number },
  /** Battles: the build-up is ALWAYS issued → graded → tier — unparseable data shows a
   *  suspense fallback instead of silently dropping the stage. */
  forceAll = false
): RevealStage[] {
  const out: RevealStage[] = [];

  // year: the card's own field when set, else the leading year in the CC name
  // ("2019 #44 Moltres & Zapdos…")
  const year =
    (card.year && /^(19|20)\d{2}/.exec(card.year)?.[0]) ||
    /\b(19|20)\d{2}\b/.exec(card.name)?.[0];
  if (year) out.push({ key: "year", label: "Issued", value: year });
  else if (forceAll) out.push({ key: "year", label: "Issued", value: "???" });

  // grade — EXPLICIT metadata first: the worker ships gradeCompany/gradeNum straight from
  // the asset's attributes ("Grading Company" / "GradeNum"). The on-chain name is capped
  // at 32 bytes and can truncate the grade clean off, so name-parsing is only a fallback.
  const xc = card.gradeCompany?.trim().toUpperCase();
  const xnRaw = typeof card.gradeNum === "number" ? (card.gradeNum > 0 ? String(card.gradeNum) : "") : (card.gradeNum ?? "").trim();
  const xn = xnRaw || undefined;
  if (xc) {
    const company = xc === "BECKETT" ? "BGS" : xc;
    out.push({ key: "grade", label: "Certified", value: xn ? `${company} ${xn}` : company, logo: GRADING_LOGOS[company] });
  } else {
    // "PSA 9" / "CGC 10" / "BGS 9.5" — CC names usually wedge the QUALIFIER between
    // company and number ("PSA NM-MT 8", "PSA GEM MT 10"), so the pattern must eat it.
    const hay = `${card.grade ?? ""} ${card.name}`;
    const gm = /(PSA|CGC|BGS|Beckett)[\s\-]*(?:(?:GEM|MINT|MT|NM|EX|VG|GD|PR|OC)[\s\-]*)*(10|[1-9](?:\.5)?)\b/i.exec(hay);
    const cm = /(PSA|CGC|BGS|Beckett)\b/i.exec(hay);
    if (gm) {
      const company = gm[1].toUpperCase() === "BECKETT" ? "BGS" : gm[1].toUpperCase();
      out.push({ key: "grade", label: "Certified", value: `${company} ${gm[2]}`, logo: GRADING_LOGOS[company] });
    } else if (cm) {
      // company without a parseable number — still show WHO graded it, with the logo
      const company = cm[1].toUpperCase() === "BECKETT" ? "BGS" : cm[1].toUpperCase();
      out.push({ key: "grade", label: "Certified", value: company, logo: GRADING_LOGOS[company] });
    } else if (forceAll) {
      out.push({ key: "grade", label: "Certified", value: "AUTHENTIC" });
    }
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
