"use client";

import type { Machine } from "@/lib/types";
import RipButton from "./RipButton";
import GiftButton from "./GiftButton";
import ReferralButton from "./ReferralButton";
import RecentPulls, { type Opening } from "./RecentPulls";
import UsdcLogo from "./UsdcLogo";
import { usd } from "@/lib/engine";

export type { Opening };
export type RarityStat = { rarity: string; color: string; pct: number; min: number; max: number; count: number };

// Per-machine hero render (public/machine-*.jpg). Starter keeps the original green FLETCHER machine;
// Elite has its own; Sealed has no dedicated art yet, so it falls back to the green machine.
const MACHINE_ART: Record<string, string> = {
  pokemon_25: "/fletcher-machine.jpg", // Starter — unchanged (the green machine)
  pokemon_50: "/machine-elite.jpg",
  firegrass_100: "/machine-fire.jpg",
  water_100: "/machine-water.jpg",
  // 151 & Friends has no dedicated render yet — falls back to the green machine via the
  // ?? default below. Add /machine-151.jpg here when the art exists.
  pokemon_250: "/machine-legendary.jpg",
  pokemon_1000: "/machine-grail.jpg",
  pokemon_2500: "/machine-mythic.jpg",
  onepiece_50: "/machine-onepiece-ocean.jpg",
  onepiece_250: "/machine-onepiece.jpg",
  sports_100: "/machine-sports.jpg",
  // The 12 per-sport machines share the one sports render until dedicated art exists.
  football_50: "/machine-sports.jpg",
  football_100: "/machine-sports.jpg",
  football_250: "/machine-sports.jpg",
  soccer_50: "/machine-sports.jpg",
  soccer_100: "/machine-sports.jpg",
  soccer_250: "/machine-sports.jpg",
  baseball_50: "/machine-sports.jpg",
  baseball_100: "/machine-sports.jpg",
  baseball_250: "/machine-sports.jpg",
  basketball_50: "/machine-sports.jpg",
  basketball_100: "/machine-sports.jpg",
  basketball_250: "/machine-sports.jpg",
  // Both Marvel machines share the one Spider-Man render (no per-tier art yet).
  espider_25: "/machine-spiderman.jpg",
  espider_50: "/machine-spiderman.jpg",
};

export default function GachaPanel({
  machine,
  stats,
  recent,
}: {
  machine: Machine;
  stats: RarityStat[];
  recent: Opening[];
}) {
  const bigWin =
    (machine.odds.find((o) => o.rarity === "Epic")?.pct ?? 0) + (machine.odds.find((o) => o.rarity === "Rare")?.pct ?? 0);
  const machineImg = MACHINE_ART[machine.slug] ?? "/fletcher-machine.jpg";

  return (
    <aside className="gacha-panel">
      {/* machine animation goes here later */}
      <div className={`gacha-machine-vis${machineImg ? "" : " is-empty"}`}>
        {machineImg ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img className="gacha-machine-img" src={machineImg} alt={machine.name} />
        ) : (
          <span className="gacha-machine-tag">machine animation</span>
        )}
      </div>

      <div className="gacha-auth">
        <span className="cm-check">✓</span> Guaranteed Authenticity
      </div>

      <h3 className="gacha-title">{machine.name}</h3>

      <div className="gacha-riprow">
        <div className="gacha-rip">
          <RipButton machine={machine} />
          <GiftButton machine={machine} />
          <ReferralButton machine={machine} />
        </div>
      </div>

      <div className="gacha-stats">
        <div className="gacha-stat">
          <span>Expected value</span>
          <b>
            <UsdcLogo size={12} /> {usd(machine.evUsd)}
          </b>
        </div>
        <div className="gacha-stat">
          <span>Big win chance</span>
          <b>{Math.round(bigWin)}%</b>
        </div>
        <div className="gacha-stat">
          <span>Pack contains</span>
          <b>1 Card</b>
        </div>
        <div className="gacha-stat">
          <span>Instant buyback</span>
          {machine.noBuyback ? (
            <b style={{ color: "var(--sc-text-mute, #9aa3b2)" }}>None · sell by listing</b>
          ) : (
            <b>{machine.buybackPct}% of value</b>
          )}
        </div>
        {machine.noTurbo && (
          <div className="gacha-stat">
            <span>Turbo</span>
            <b style={{ color: "var(--sc-text-mute, #9aa3b2)" }}>Not available</b>
          </div>
        )}
      </div>

      <div className="gacha-rarity">
        {stats.map((s) => (
          <div className="gacha-rrow" key={s.rarity}>
            <span className="gacha-dot" style={{ background: s.color }} />
            <span className="gacha-rlbl">{s.rarity}</span>
            <span className="gacha-rrange">
              {usd(s.min)}–{usd(s.max)}
            </span>
            <span className="gacha-rpct">{s.pct}%</span>
          </div>
        ))}
        <div className="gacha-disc">Pricing data is from ALT, eBay and other platforms; subject to change.</div>
      </div>

      {/* On phones this block is hidden (collector.css) — the feed lives in the Pulls tab,
          so the pool sits right under the rip button instead of below a long feed. */}
      <div className="gacha-recent">
        <div className="gacha-recent-head">
          <span className="cc-reddot" />
          Recent Pulls
        </div>
        <RecentPulls recent={recent} />
      </div>
    </aside>
  );
}
