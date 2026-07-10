"use client";

import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import type { PoolCard } from "@/lib/pool";
import UsdcLogo from "./UsdcLogo";

const Card3D = dynamic(() => import("./Card3D"), {
  ssr: false,
  loading: () => (
    <div className="cm-loading">
      <span className="cm-spinner" />
    </div>
  ),
});

function money(n: number): string {
  return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function shortId(s: string | undefined, n = 5): string {
  if (!s) return "—";
  return s.length > n * 2 ? `${s.slice(0, n)}…${s.slice(-n)}` : s;
}
function cleanLocation(loc?: string): string | undefined {
  if (!loc) return undefined;
  return loc
    .replace(/:?\s*collector crypt\s*#?\d*/gi, "")
    .replace(/\s{2,}/g, " ")
    .replace(/^[\s,:]+|[\s,:]+$/g, "")
    .trim();
}

type Row = [string, string];

function Section({ title, rows, open = false }: { title: string; rows: Row[]; open?: boolean }) {
  const [o, setO] = useState(open);
  if (!rows.length) return null;
  return (
    <div className="cm-sec">
      <button className="cm-sec-head" onClick={() => setO(!o)}>
        <span>{title}</span>
        <span className="cm-sec-tog">{o ? "−" : "+"}</span>
      </button>
      {o && (
        <div className="cm-sec-body">
          {rows.map(([k, v]) => (
            <div className="cm-row" key={k}>
              <span className="cm-k">{k}</span>
              <span className="cm-v">{v}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default function CardModal({ card, onClose }: { card: PoolCard; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
    };
  }, [onClose]);

  const a = card.attrs ?? {};

  const grading: Row[] = (
    [
      ["Grading Company", a["Grading Company"]],
      ["Grading ID", a["Grading ID"]],
      ["Grade", a["The Grade"]],
      ["Generic Grade", a["GradeNum"]],
      ["Authenticated", a["Authenticated"] === "true" ? "Yes" : a["Authenticated"]],
    ] as [string, string | undefined][]
  ).filter((r): r is Row => Boolean(r[1]));

  const vault: Row[] = (
    [
      ["Vault", a["Vault"]],
      ["Vault ID", a["Vault ID"] ? shortId(a["Vault ID"], 6) : undefined],
      ["Location", cleanLocation(a["Location"])],
    ] as [string, string | undefined][]
  ).filter((r): r is Row => Boolean(r[1]));

  const details: Row[] = (
    [
      ["Type", a["Type"]],
      ["Category", a["Category"]],
      ["Year", a["Year"]],
      ["Token ID", card.tokenId ? shortId(card.tokenId, 5) : undefined],
      ["Blockchain", "Solana"],
    ] as [string, string | undefined][]
  ).filter((r): r is Row => Boolean(r[1]));

  return (
    <div className="cm-overlay" onClick={onClose}>
      <div className="cm" onClick={(e) => e.stopPropagation()}>
        <div className="cm-head">
          <span>Card Details</span>
          <button className="cm-x" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>

        <div className="cm-body">
          <div className="cm-stage">
            <Card3D front={card.image} back={card.back} />
            <span className="hud-frame" />
            <span className="cm-hint">drag to rotate</span>
          </div>

          <div className="cm-info">
            <div className="cm-auth">
              <span className="cm-check">✓</span> Guaranteed Authenticity
            </div>
            <h3 className="cm-name">{card.name}</h3>

            <div className="cm-value">
              <div>
                <div className="cm-value-lbl">Insured Value</div>
                <div className="cm-value-num">
                  <UsdcLogo size={20} />
                  {money(card.valueUsd)}
                </div>
                {card.tokenId && <div className="cm-token">Token: {shortId(card.tokenId, 5)}</div>}
              </div>
              {card.tokenId && (
                <a
                  className="cm-view"
                  href={`https://solscan.io/token/${card.tokenId}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  View on-chain ↗
                </a>
              )}
            </div>

            <Section title="Grading" rows={grading} open />
            <Section title="Vault" rows={vault} />
            <Section title="Details" rows={details} />

            {card.description && <p className="cm-desc">{card.description}</p>}
          </div>
        </div>
      </div>
    </div>
  );
}
