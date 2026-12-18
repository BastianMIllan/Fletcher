"use client";

import { useScalpers } from "./providers";
import { shortAddr, usd } from "@/lib/engine";

export default function WinnersTicker() {
  const { winners } = useScalpers();
  const items = [...winners, ...winners]; // duplicate for seamless loop
  return (
    <div className="sc-ticker">
      <div className="sc-ticker-track">
        {items.map((w, i) => (
          <span className="sc-ticker-item" key={i}>
            <span style={{ fontSize: 15 }}>{w.card.glyph}</span>
            <b className="mono">{shortAddr(w.winner)}</b>
            <span>pulled</span>
            <b>{w.card.name}</b>
            <span className={`rarity-tag rarity-${w.rarity}`}>{w.rarity}</span>
            <span className="mono" style={{ color: "var(--sc-gold)" }}>
              {usd(w.card.valueUsd)}
            </span>
          </span>
        ))}
      </div>
    </div>
  );
}
