import { NextResponse } from "next/server";
import type { Card, GradeCompany, Rarity, WinnerEntry } from "@/lib/types";

// Real live "winners" feed straight from Collector Crypt's gacha host (keyless,
// verified live 2026-06-04). Replaces the old mock ticker so Live Drops shows
// actual recent pulls. Mapped server-side to dodge CORS + cache briefly.
const CC_GACHA = process.env.NEXT_PUBLIC_CC_GACHA || "https://gacha.collectorcrypt.com";
export const dynamic = "force-dynamic";

const TIER_RARITY: Record<number, Rarity> = { 1: "Common", 2: "Uncommon", 3: "Rare", 4: "Epic" };

type Attr = { value?: string; trait_type?: string };
const pick = (attrs: Attr[] | undefined, t: string): string | undefined =>
  attrs?.find((a) => a.trait_type === t)?.value;

export async function GET(req: Request) {
  const n = Number(new URL(req.url).searchParams.get("count")) || 24;
  const count = Math.min(60, Math.max(1, n));
  try {
    const r = await fetch(`${CC_GACHA}/api/getAllWinners?count=${count}`, { next: { revalidate: 15 } });
    if (!r.ok) return NextResponse.json({ winners: [] });
    const j = await r.json();
    const data: unknown[] = Array.isArray(j?.data) ? j.data : [];

    const winners: WinnerEntry[] = data.map((row) => {
      const w = row as Record<string, any>;
      const content = w?.nft?.content ?? {};
      const meta = content?.metadata ?? {};
      const files: any[] = Array.isArray(content?.files) ? content.files : [];
      const image =
        files[0]?.cc_cdn || files[0]?.uri || content?.links?.image || "";
      const value = Number(w?.insuredValue ?? meta?.insuredValue ?? 0) || 0;
      const tier = Number(w?.prize_tier);
      const rarity: Rarity = TIER_RARITY[tier] ?? (tier >= 4 ? "Epic" : "Common");

      const gcRaw = (pick(meta?.attributes, "Grading Company") || "").toUpperCase();
      const gradeCompany = (["PSA", "CGC", "BGS"].includes(gcRaw) ? gcRaw : "PSA") as GradeCompany;
      const gradeStr = pick(meta?.attributes, "Grade") || "";

      const card: Card = {
        mint: w?.nft_address || "",
        name: meta?.name || "Collector Crypt card",
        set: pick(meta?.attributes, "Set") || pick(meta?.attributes, "Series") || "",
        year: pick(meta?.attributes, "Year") || "",
        gradeCompany,
        gradeNum: Number((gradeStr.match(/[\d.]+/) || [])[0]) || 0,
        grade: gradeStr,
        valueUsd: value,
        rarity,
        category: pick(meta?.attributes, "Category") || "Pokemon",
        grad: "",
        glyph: "",
        image,
      };

      return {
        winner: w?.winner || "",
        rarity,
        ts: w?.created_at ? Date.parse(w.created_at) : Date.now(),
        card,
      };
    });

    return NextResponse.json({ winners });
  } catch {
    return NextResponse.json({ winners: [] });
  }
}
