import type { Metadata } from "next";
import Link from "next/link";
import { CATEGORIES } from "@/lib/engine";
import { listMachines } from "@/lib/collectorcrypt";
import { RARITIES } from "@/lib/types";
import { getPoolForMachine } from "@/lib/pool";
import { fetchRecentOpenings } from "@/lib/rip-live";
import PoolGrid from "@/components/PoolGrid";
import GachaPanel, { type RarityStat, type Opening } from "@/components/GachaPanel";
import DevRevealTest from "@/components/DevRevealTest";

export const metadata: Metadata = { title: "Gacha · SCALPERS" };

const COLORS: Record<string, string> = {
  Common: "#868c97",
  Uncommon: "#b3b8c2",
  Rare: "#e7e9ef",
  Epic: "#ee1c2e",
};

export default async function GachaPage({
  searchParams,
}: {
  searchParams: Promise<{ cat?: string; machine?: string }>;
}) {
  const sp = await searchParams;
  // LIVE catalog: CC's current odds/EV/price/buyback overlaid on our curated lineup
  // (30s cache; static values are the offline fallback). The machine object flows into
  // the rip button, so the deposit amount and the buyback % stamped on the pulled card
  // track CC in real time too.
  const machines = await listMachines();
  const cat = typeof sp.cat === "string" && CATEGORIES.some((c) => c.key === sp.cat) ? sp.cat : "Pokemon";
  const catMachines = machines.filter((m) => m.category === cat);
  const param = typeof sp.machine === "string" ? sp.machine : undefined;
  const active = param && catMachines.find((m) => m.slug === param) ? param : catMachines[0].slug;
  const machine = catMachines.find((m) => m.slug === active)!;

  const all = await getPoolForMachine(active);
  const sorted = [...all].sort((a, b) => b.valueUsd - a.valueUsd);
  const gridCards = sorted.slice(0, 90);

  const stats: RarityStat[] = RARITIES.map((r) => {
    const inR = all.filter((c) => c.rarity === r);
    const vals = inR.map((c) => c.valueUsd).filter((v) => v > 0).sort((a, b) => a - b);
    return {
      rarity: r,
      color: COLORS[r] ?? "#868c97",
      pct: machine.odds.find((o) => o.rarity === r)?.pct ?? 0,
      min: vals[0] ?? 0,
      max: vals[vals.length - 1] ?? 0,
      count: inR.length,
    };
  });

  // REAL recent openings — packs ripped on SCALPERS across all users (ours only, never CC's
  // global feed). Empty until the first rip; the panel shows a friendly empty state.
  const recent: Opening[] = await fetchRecentOpenings(process.env.NEXT_PUBLIC_WORKER_URL ?? "");

  return (
    <div className="sc-container">
      <div className="cat-tabs">
        {CATEGORIES.map((c) => (
          <Link
            key={c.key}
            href={`/gacha?cat=${encodeURIComponent(c.key)}`}
            className={`cat-tab${c.key === cat ? " active" : ""}`}
            aria-label={c.label}
          >
            {c.logo ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={c.logo} alt={c.label} />
            ) : (
              // categories without a brand logo (e.g. Sports) render a styled wordmark tab
              <span className="cat-tab-text">{c.label}</span>
            )}
          </Link>
        ))}
      </div>

      <div className="pool-tabs">
        {catMachines.map((m) => (
          <Link
            key={m.slug}
            href={`/gacha?cat=${encodeURIComponent(cat)}&machine=${m.slug}`}
            className={`pool-tab${m.slug === active ? " active" : ""}`}
          >
            {m.name.replace(/\s*Pok[eé]mon\s*Pack$/i, "").replace(/\s*Pack$/i, "")}
          </Link>
        ))}
      </div>

      <div className="gacha-layout">
        <div className="gacha-cards">
          <PoolGrid cards={gridCards} />
        </div>
        <GachaPanel machine={machine} stats={stats} recent={recent} />
      </div>
      <DevRevealTest />
    </div>
  );
}
