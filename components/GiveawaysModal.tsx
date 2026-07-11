"use client";

// Holder-flywheel giveaway history. Fetches the worker's /giveaways feed and lists every card
// airdropped to a $FLETCHER holder — winner, amount held, market value, and the Robinhood tx.

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

const ACCENT = "#9aff00";
const TX_BASE = "https://robinhoodchain.blockscout.com/tx/";

type Giveaway = {
  at: number;
  winner: string;
  handle?: string;
  tokens: string; // display string, e.g. "28,107"
  card?: { name?: string; image?: string; rarity?: string; insuredUsd?: number };
  mirrorTokenId?: string;
  txHash?: string;
  state: string;
};

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export default function GiveawaysModal({ onClose }: { onClose: () => void }) {
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [rows, setRows] = useState<Giveaway[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => setHost(document.body), []);

  useEffect(() => {
    const worker = process.env.NEXT_PUBLIC_WORKER_URL;
    if (!worker) {
      setErr("Giveaways feed unavailable right now.");
      return;
    }
    let alive = true;
    fetch(`${worker}/giveaways`, { cache: "no-store" })
      .then((r) => r.json())
      .then((j: { giveaways?: Giveaway[] }) => {
        if (!alive) return;
        // Only completed wins (a card was actually delivered).
        setRows((j.giveaways ?? []).filter((g) => g.card?.name));
      })
      .catch(() => alive && setErr("Couldn't load the giveaways feed."));
    return () => {
      alive = false;
    };
  }, []);

  if (!host) return null;
  return createPortal(
    <div
      className="sc-sheet"
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1000,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "rgba(2,3,8,0.74)",
        backdropFilter: "blur(6px)",
        WebkitBackdropFilter: "blur(6px)",
        padding: 20,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "100%",
          maxWidth: 560,
          maxHeight: "82vh",
          display: "flex",
          flexDirection: "column",
          background: "var(--sc-surface-solid, #0b0d14)",
          border: "1px solid var(--sc-border, #1b2030)",
          borderRadius: 18,
          padding: "22px 22px 18px",
          boxShadow: "0 26px 90px rgba(0,0,0,0.62)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
          <span
            style={{
              fontSize: 10,
              fontWeight: 800,
              letterSpacing: 1.4,
              textTransform: "uppercase",
              color: ACCENT,
              border: `1px solid rgba(154,255,0,0.38)`,
              borderRadius: 999,
              padding: "3px 10px",
            }}
          >
            Holder Giveaways
          </span>
          <button onClick={onClose} aria-label="Close" style={{ color: "var(--sc-text-dim, #8b93a7)", fontSize: 16 }}>
            ✕
          </button>
        </div>

        <p style={{ color: "var(--sc-text-dim, #8b93a7)", fontSize: 13, margin: "0 0 16px", lineHeight: 1.5 }}>
          Every hour we pick a $FLETCHER holder and airdrop them a free rip. Every card given away, on-chain and verifiable.
        </p>

        <div style={{ overflowY: "auto", display: "flex", flexDirection: "column", gap: 10 }}>
          {err && <div style={{ color: "#ff6b6b", fontSize: 13 }}>{err}</div>}
          {!err && rows === null && <div style={{ color: "var(--sc-text-dim, #8b93a7)", fontSize: 13 }}>Loading…</div>}
          {!err && rows?.length === 0 && (
            <div style={{ color: "var(--sc-text-dim, #8b93a7)", fontSize: 13 }}>No giveaways yet — the first drop is coming. Hold $FLETCHER to be eligible.</div>
          )}
          {rows?.map((g) => (
            <div
              key={g.txHash ?? g.at}
              style={{
                display: "flex",
                gap: 14,
                alignItems: "center",
                background: "rgba(154,255,0,0.03)",
                border: "1px solid var(--sc-border, #1b2030)",
                borderRadius: 12,
                padding: 12,
              }}
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              {g.card?.image ? (
                <img src={g.card.image} alt="" width={54} height={76} style={{ borderRadius: 6, objectFit: "contain", flexShrink: 0, background: "#0d1206" }} />
              ) : (
                <div style={{ width: 54, height: 76, borderRadius: 6, background: "#0d1206", flexShrink: 0 }} />
              )}
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ color: "#fff", fontSize: 14, fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{g.card?.name}</div>
                <div style={{ color: "var(--sc-text-dim, #8b93a7)", fontSize: 12, marginTop: 3 }}>
                  Won by {g.handle ? <span style={{ color: ACCENT }}>@{g.handle}</span> : short(g.winner)} · held <b style={{ color: "#cbd2e0" }}>{g.tokens}</b> $FLETCHER
                </div>
                <div style={{ display: "flex", gap: 12, marginTop: 4, fontSize: 12 }}>
                  {g.card?.insuredUsd ? <span style={{ color: ACCENT, fontWeight: 600 }}>~${Math.round(g.card.insuredUsd).toLocaleString()}</span> : null}
                  {g.txHash ? (
                    <a href={`${TX_BASE}${g.txHash}`} target="_blank" rel="noopener noreferrer" style={{ color: "var(--sc-text-dim, #8b93a7)", textDecoration: "underline" }}>
                      Robinhood tx ↗
                    </a>
                  ) : null}
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>,
    host
  );
}
