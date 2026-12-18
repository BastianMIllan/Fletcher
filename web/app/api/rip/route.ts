import { NextResponse } from "next/server";
import { listMachines } from "@/lib/collectorcrypt";
import { ripPoints } from "@/lib/points";
import { getPoolForMachine, type PoolCard } from "@/lib/pool";
import type { Card, GradeCompany, PackResult, Rarity } from "@/lib/types";

// A rip = a real, weighted pull from THIS machine's live Collector Crypt pool.
// (CC is keyless.) This is the seam for the on-chain settlement: once the Solana
// treasury is funded we swap the pool-pick for CC generatePack→submit→openPack,
// and the rest of the flow — mirror mint on Robinhood Chain, instant-sell — wraps around it.
export const dynamic = "force-dynamic";

function randHex(n: number): string {
  const h = "0123456789abcdef";
  let s = "";
  for (let i = 0; i < n; i++) s += h[Math.floor(Math.random() * 16)];
  return s;
}

// roll a rarity by the machine's published odds (pcts sum ~100)
function rollRarity(odds: { rarity: Rarity; pct: number }[]): Rarity {
  const r = Math.random() * 100;
  let acc = 0;
  for (const o of odds) {
    acc += o.pct;
    if (r <= acc) return o.rarity;
  }
  return odds[odds.length - 1]?.rarity ?? "Common";
}

const RANK: Rarity[] = ["Epic", "Rare", "Uncommon", "Common"];

// pick a real card of the rolled rarity; step toward an available tier so a rip
// never comes up empty even if CC has no cards in that exact tier right now.
function pickFromPool(pool: PoolCard[], rarity: Rarity): PoolCard | null {
  let pick = pool.filter((c) => c.rarity === rarity);
  if (!pick.length) {
    const start = Math.max(0, RANK.indexOf(rarity));
    for (let i = start; i < RANK.length && !pick.length; i++) pick = pool.filter((c) => c.rarity === RANK[i]);
    for (let i = start; i >= 0 && !pick.length; i--) pick = pool.filter((c) => c.rarity === RANK[i]);
  }
  if (!pick.length) pick = pool;
  return pick.length ? pick[Math.floor(Math.random() * pick.length)] : null;
}

function toCard(p: PoolCard, category: string): Card {
  const parts = (p.grade ?? "").trim().split(/\s+/);
  const companyRaw = parts[0] ?? "";
  const gradeCompany = (["PSA", "CGC", "BGS"].includes(companyRaw) ? companyRaw : "CGC") as GradeCompany;
  const gradeNum = Number(parts[1]) || 0;
  return {
    mint: p.tokenId || randHex(44),
    name: p.name,
    set: p.attrs?.["Set"] || p.attrs?.["Series"] || p.year || p.attrs?.["Year"] || "",
    year: p.year || p.attrs?.["Year"] || "",
    num: p.attrs?.["Card Number"] || p.attrs?.["Number"] || undefined,
    gradeCompany,
    gradeNum,
    grade: p.grade || (gradeNum ? `${gradeCompany} ${gradeNum}` : ""),
    valueUsd: p.valueUsd,
    rarity: p.rarity,
    category,
    grad: "",
    glyph: "",
    image: p.image,
    back: p.back,
    cert: p.attrs?.["Grading ID"] || p.attrs?.["Grading Number"] || undefined,
  };
}

export async function GET(req: Request) {
  const code = new URL(req.url).searchParams.get("code") || "";
  const machine = (await listMachines()).find((m) => m.slug === code);
  if (!machine) return NextResponse.json({ error: "unknown machine" }, { status: 400 });

  const pool = await getPoolForMachine(code);
  const poolCard = pickFromPool(pool, rollRarity(machine.odds));
  if (!poolCard) return NextResponse.json({ error: "pool empty" }, { status: 502 });

  const card = toCard(poolCard, machine.category);
  const result: PackResult = {
    memo: randHex(24),
    card,
    rarity: card.rarity,
    roll: randHex(64),
    points: ripPoints(machine.priceUsd), // published rate (lib/points.ts), not a random roll
    ts: Date.now(),
  };
  return NextResponse.json(result);
}
