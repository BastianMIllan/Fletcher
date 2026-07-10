"use client";

import type { Machine } from "@/lib/types";
import RipButton from "./RipButton";
import GiftButton from "./GiftButton";
import RecentPulls, { type Opening } from "./RecentPulls";
import UsdcLogo from "./UsdcLogo";
import { usd } from "@/lib/engine";

export type { Opening };
export type RarityStat = { rarity: string; color: string; pct: number; min: number; max: number; count: number };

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
  const machineImg = "/fletcher-machine.jpg";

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
          <b>{machine.buybackPct}% of value</b>
        </div>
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
