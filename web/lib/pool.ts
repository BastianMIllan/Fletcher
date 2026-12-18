import type { Rarity } from "./types";
import { CARD_POOL } from "./cards";

// ============================================================
// Live pool data from Collector Crypt's gacha API.
//   GET /api/getNfts → the actual cards you can win (name, image, rarity, value)
//   GET /api/stock   → remaining count per rarity, per machine
// Server-side fetch (ISR cached). Mock fallback uses our local pool.
// ============================================================
const CC_GACHA = process.env.NEXT_PUBLIC_CC_GACHA ?? "https://gacha.collectorcrypt.com";

export interface PoolCard {
  name: string;
  rarity: Rarity;
  image: string; // front
  back?: string; // back
  valueUsd: number;
  grade?: string;
  year?: string;
  description?: string;
  tokenId?: string;
  attrs?: Record<string, string>;
}

const RMAP: Record<string, Rarity> = {
  common: "Common",
  uncommon: "Uncommon",
  rare: "Rare",
  epic: "Epic",
};

function imgOf(f: any): string {
  return f?.cc_cdn || f?.cdn_uri || f?.uri || "";
}

function normalize(n: any): PoolCard | null {
  const rarity = RMAP[String(n?.rarity ?? "").toLowerCase()];
  if (!rarity) return null;
  const files = n?.content?.files ?? [];
  const attrs: Record<string, string> = {};
  for (const at of n?.attributes ?? []) {
    if (at?.trait_type != null) attrs[String(at.trait_type)] = String(at.value);
  }
  const company = attrs["Grading Company"];
  const gradeNum = attrs["GradeNum"];
  return {
    name: String(n?.name ?? "Graded Card"),
    rarity,
    image: n?.image || imgOf(files[0]),
    back: imgOf(files[1]) || undefined,
    valueUsd: Number(n?.insured_value) || 0,
    grade: company && gradeNum ? `${company} ${gradeNum}` : attrs["The Grade"],
    year: attrs["Year"],
    description: n?.description ? String(n.description) : undefined,
    tokenId: String(n?.nft_address ?? n?.id ?? ""),
    attrs,
  };
}

export async function getPool(): Promise<PoolCard[]> {
  try {
    // CC's default getNfts returns only the top (epic) cards, so fetch each
    // rarity explicitly and combine — every tier gets real cards + images.
    const rarities = ["common", "uncommon", "rare", "epic"];
    const results = await Promise.all(
      rarities.map(async (r) => {
        const res = await fetch(`${CC_GACHA}/api/getNfts?rarity=${r}`, { next: { revalidate: 300 } });
        if (!res.ok) return [] as PoolCard[];
        const data = await res.json();
        const nfts: any[] = data?.nfts ?? [];
        return nfts.map(normalize).filter((c): c is PoolCard => !!c);
      })
    );
    const all = results.flat();
    return all.length ? all : mockPool();
  } catch {
    return mockPool();
  }
}

// The live pull pool for ONE machine (cards differ per machine — higher tiers
// hold the grails). Fetches each rarity for that machine code and combines.
export async function getPoolForMachine(code: string): Promise<PoolCard[]> {
  try {
    const rarities = ["epic", "rare", "uncommon", "common"];
    const results = await Promise.all(
      rarities.map(async (r) => {
        const res = await fetch(`${CC_GACHA}/api/getNfts?code=${code}&rarity=${r}`, { next: { revalidate: 300 } });
        if (!res.ok) return [] as PoolCard[];
        const data = await res.json();
        const nfts: any[] = data?.nfts ?? [];
        return nfts.map(normalize).filter((c): c is PoolCard => !!c);
      })
    );
    const all = results.flat();
    return all.length ? all : mockPool();
  } catch {
    return mockPool();
  }
}

export async function getStock(code = "pokemon_50"): Promise<Record<Rarity, number>> {
  try {
    const res = await fetch(`${CC_GACHA}/api/stock`, { next: { revalidate: 120 } });
    if (!res.ok) throw new Error(`stock ${res.status}`);
    const data = await res.json();
    const s = data?.[code] ?? {};
    return {
      Common: Number(s.common) || 0,
      Uncommon: Number(s.uncommon) || 0,
      Rare: Number(s.rare) || 0,
      Epic: Number(s.epic) || 0,
    };
  } catch {
    return { Common: 46, Uncommon: 235, Rare: 192, Epic: 1467 };
  }
}

function mockPool(): PoolCard[] {
  return CARD_POOL.map((c) => ({
    name: c.name,
    rarity: c.rarity,
    image: "",
    valueUsd: c.valueUsd,
    grade: c.grade,
    year: c.year,
  }));
}

// Featured-pool tier display config. Drop % = the Elite (pokemon_50) machine odds.
export const POOL_TIERS: { rarity: Rarity; label: string; color: string; pct: number }[] = [
  { rarity: "Epic", label: "EPIC", color: "#9aff00", pct: 1 },
  { rarity: "Rare", label: "RARE", color: "#e7e9ef", pct: 4 },
  { rarity: "Uncommon", label: "UNCOMMON", color: "#b3b8c2", pct: 15 },
  { rarity: "Common", label: "COMMON", color: "#868c97", pct: 80 },
];
