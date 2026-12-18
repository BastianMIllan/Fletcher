"use client";

import { useEffect, useState } from "react";
import { useScalpers } from "./providers";
import { fetchMintedArt, fetchRevealedArt, useOwnedPals } from "@/lib/pals";
import { PASS_TIERS } from "@/lib/pass";

// Ticket range comes from the tier table so this copy can never drift from lib/pass.ts.
const TICKETS_MIN = Math.min(...PASS_TIERS.map((t) => t.tickets));
const TICKETS_MAX = Math.max(...PASS_TIERS.map((t) => t.tickets));

/** Inventory shelf — the wallet's minted FLETCHPALS with their true art. Hidden when empty. */
export default function PalsShelf() {
  const { user, mounted, walletConnected } = useScalpers();
  const owner = mounted && walletConnected && user.address ? (user.address as `0x${string}`) : undefined;
  // useOwnedPals is [] whenever the wallet is off or NEXT_PUBLIC_PASS_ADDRESS is unset.
  const { ids } = useOwnedPals(owner);

  // DEV-ONLY preview (?palstest=1): mock ids + mock art rows, no wallet, no worker. NODE_ENV
  // is statically inlined by the bundler, so production builds eliminate this whole branch.
  const [testIds, setTestIds] = useState<number[] | null>(null);
  const [testArt, setTestArt] = useState<Map<number, { image: string; rarity?: string; tickets?: number; type?: string }> | null>(null);
  useEffect(() => {
    if (process.env.NODE_ENV !== "production") {
      if (new URLSearchParams(window.location.search).get("palstest") === "1") {
        const ids = [7, 42, 613, 1337, 2049];
        const rows: [string, number, string, string][] = [
          ["Common", 1, "Fire", "p01"],
          ["Uncommon", 2, "Shadow", "p04"],
          ["Common", 1, "Water", "p02"],
          ["Mythic", 3, "Cosmic", "p08"],
          ["Common", 1, "Clockwork", "p10"],
        ];
        setTestIds(ids);
        setTestArt(
          new Map(ids.map((id, i) => [id, { image: `/mint/preview/${rows[i]![3]}.jpg`, rarity: rows[i]![0], tickets: rows[i]![1], type: rows[i]![2] }])),
        );
      }
    }
  }, []);

  const shown = testIds ?? ids;

  // TRUE ART, from two sources merged: the worker's reveal-on-mint gate (live from the first
  // mint — image + rarity + tickets) and, post-sellout, the on-chain metadata (image only,
  // keeps working even if the worker is down). Sealed asset only when both come up empty.
  type ArtRow = { image: string; rarity?: string; tickets?: number; type?: string };
  const [art, setArt] = useState<Map<number, ArtRow>>(new Map());
  const idsKey = shown.join(",");
  useEffect(() => {
    if (!idsKey) return;
    if (testArt) {
      setArt(testArt);
      return;
    }
    let stale = false;
    const ids = idsKey.split(",").map(Number);
    void Promise.all([fetchMintedArt(ids), fetchRevealedArt(ids)]).then(([minted, revealed]) => {
      if (stale) return;
      const m = new Map<number, ArtRow>();
      // revealed carries the on-chain traits too; the worker's row wins only because it is
      // authoritative for ids the chain has minted but a gateway has not caught up on yet.
      for (const [id, row] of revealed) m.set(id, row);
      for (const [id, row] of minted) m.set(id, { image: row.image, rarity: row.rarity, tickets: row.tickets, type: row.type });
      if (m.size > 0) setArt(m);
    });
    return () => {
      stale = true;
    };
  }, [idsKey, testArt]);

  if (shown.length === 0) return null;

  return (
    <section className="pal-shelf">
      <div className="pal-head">
        FLETCHPALS — {shown.length} Pal{shown.length === 1 ? "" : "s"}
      </div>
      <div className="pool-grid pal-grid">
        {shown.map((id) => (
          <div className="gcard mkt-card inv-card pal-card" key={id}>
            <div className="gcard-img">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={art.get(id)?.image ?? "/mint/pal-sealed.jpg"}
                alt={`FLETCHPALS #${id}${art.has(id) ? "" : " (unsealing)"}`}
                loading="lazy"
                decoding="async"
                onError={(e) => {
                  (e.currentTarget as HTMLImageElement).src = "/mint/pal-sealed.jpg";
                }}
              />
              {art.get(id)?.rarity ? (
                <span className="pal-tag pal-tag-live">{art.get(id)!.rarity}</span>
              ) : art.has(id) ? null : (
                <span className="pal-tag">Unsealing…</span>
              )}
            </div>
            <div className="gcard-body">
              <div className="gcard-name" title={`FLETCHPALS #${id}`}>
                FLETCHPALS #{id}
              </div>
              <div className="pal-sub">
                {(() => {
                  const a = art.get(id);
                  return a?.rarity
                    ? `${a.type} · ${a.tickets} giveaway ticket${a.tickets === 1 ? "" : "s"}, every draw`
                    : `${TICKETS_MIN}–${TICKETS_MAX} giveaway tickets · art unsealing`;
                })()}
              </div>
            </div>
          </div>
        ))}
      </div>
      <div className="pal-foot">Every Pal is a standing ticket in every hourly giveaway.</div>
      <style>{`
        .pal-shelf { margin-bottom: 22px; }
        .pal-head { font-size: 11px; font-weight: 800; letter-spacing: 0.08em; text-transform: uppercase; color: var(--sc-gold); margin-bottom: 12px; }
        /* keeps .inv-card's hover lift but no pointer — there is no detail view yet */
        .pal-card { cursor: default; }
        .pal-tag { position: absolute; top: 9px; left: 9px; z-index: 3; font-size: 10px; font-weight: 800; letter-spacing: 0.05em; text-transform: uppercase; color: #fff; background: rgba(0, 0, 0, 0.6); border: 1px solid rgba(255, 255, 255, 0.18); border-radius: 6px; padding: 3px 8px; }
        .pal-tag-live { color: var(--sc-gold); border-color: rgba(154, 255, 0, 0.4); }
        .pal-sub { margin-top: 6px; font-size: 11.5px; color: var(--sc-text-mute); }
        .pal-foot { margin-top: 10px; font-size: 11.5px; color: var(--sc-text-mute); }
      `}</style>
    </section>
  );
}
