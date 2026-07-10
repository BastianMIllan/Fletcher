"use client";

import type { Machine, Rarity } from "@/lib/types";
import { useScalpers } from "./providers";
import { usd } from "@/lib/engine";
import UsdcLogo from "./UsdcLogo";

const RC: Record<Rarity, string> = {
  Common: "var(--r-common)",
  Uncommon: "var(--r-uncommon)",
  Rare: "var(--r-rare)",
  Epic: "var(--r-epic)",
};

export default function GachaMachine({ m }: { m: Machine }) {
  const { rip, user, phase, mounted, launched, walletConnected } = useScalpers();
  const broke = mounted && walletConnected && user.balanceUsdc < m.priceUsd;
  const disabled = !launched || phase !== "idle" || !walletConnected || broke;
  const epic = m.odds.find((o) => o.rarity === "Epic")?.pct ?? 0;
  const evBeatsPrice = m.evUsd >= m.priceUsd;

  return (
    <div className="sc-machine" style={{ "--machine-accent": `${m.accent}33` } as React.CSSProperties}>
      <div className="sc-machine-head">
        <div>
          <div className="sc-machine-name">{m.name}</div>
          <div className="dim" style={{ fontSize: 13 }}>
            Authentic graded · Pokémon
          </div>
        </div>
        <div className="sc-machine-price">
          <div className="n mono">{usd(m.priceUsd)}</div>
        </div>
      </div>

      <div className="sc-machine-art" style={{ "--machine-grad": m.grad } as React.CSSProperties}>
        <span className="glyph">{m.glyph}</span>
      </div>

      <div className="sc-odds">
        {m.odds.map((o) => (
          <span key={o.rarity} style={{ width: `${o.pct}%`, background: RC[o.rarity] }} title={`${o.rarity} · ${o.pct}%`} />
        ))}
      </div>

      <div className="sc-machine-meta">
        <span>
          <b>{m.stock.toLocaleString()}</b> in vault · EV{" "}
          <b style={{ color: evBeatsPrice ? "var(--sc-green)" : "var(--sc-text-dim)" }}>{usd(m.evUsd)}</b>
        </span>
        <span>
          Epic <b style={{ color: "var(--r-epic)" }}>{epic}%</b>
        </span>
      </div>

      <button className="sc-btn-primary" style={{ width: "100%" }} disabled={disabled} onClick={() => rip(m)}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          Open Pack <UsdcLogo size={16} /> {usd(m.priceUsd, 0)}
        </span>
      </button>
    </div>
  );
}
