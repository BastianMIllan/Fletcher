"use client";

import { useEffect, useState } from "react";
import { useScalpers } from "./providers";
import { fetchRevealedArt, useOwnedPals } from "@/lib/pals";
import { PASS_TIERS } from "@/lib/pass";

// Ticket range comes from the tier table so this copy can never drift from lib/pass.ts.
const TICKETS_MIN = Math.min(...PASS_TIERS.map((t) => t.tickets));
const TICKETS_MAX = Math.max(...PASS_TIERS.map((t) => t.tickets));

/** Inventory shelf — the wallet's minted FLETCHPALS, sealed until sellout. Hidden when empty. */
export default function PalsShelf() {
  const { user, mounted, walletConnected } = useScalpers();
  const owner = mounted && walletConnected && user.address ? (user.address as `0x${string}`) : undefined;
  // useOwnedPals is [] whenever the wallet is off or NEXT_PUBLIC_PASS_ADDRESS is unset.
  const { ids } = useOwnedPals(owner);

  // DEV-ONLY preview (?palstest=1): mock ids, no wallet needed. NODE_ENV is statically
  // inlined by the bundler, so production builds eliminate this whole branch.
  const [testIds, setTestIds] = useState<number[] | null>(null);
  useEffect(() => {
    if (process.env.NODE_ENV !== "production") {
      if (new URLSearchParams(window.location.search).get("palstest") === "1") {
        setTestIds([7, 42, 1337]);
      }
    }
  }, []);

  const shown = testIds ?? ids;

  // Reveal-aware art: sealed tiles until the collection's metadata goes live, then each tile
  // upgrades to its token's true art automatically (fetchRevealedArt is empty pre-reveal).
  const [art, setArt] = useState<Map<number, string>>(new Map());
  const idsKey = shown.join(",");
  useEffect(() => {
    if (!idsKey) return;
    let stale = false;
    void fetchRevealedArt(idsKey.split(",").map(Number)).then((m) => {
      if (!stale && m.size > 0) setArt(m);
    });
    return () => {
      stale = true;
    };
  }, [idsKey]);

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
                src={art.get(id) ?? "/mint/pal-sealed.jpg"}
                alt={`FLETCHPALS #${id}${art.has(id) ? "" : " (unrevealed)"}`}
                loading="lazy"
                decoding="async"
                onError={(e) => {
                  (e.currentTarget as HTMLImageElement).src = "/mint/pal-sealed.jpg";
                }}
              />
              {!art.has(id) && <span className="pal-tag">Unrevealed</span>}
            </div>
            <div className="gcard-body">
              <div className="gcard-name" title={`FLETCHPALS #${id}`}>
                FLETCHPALS #{id}
              </div>
              <div className="pal-sub">
                {art.has(id)
                  ? `${TICKETS_MIN}–${TICKETS_MAX} giveaway tickets · revealed`
                  : `${TICKETS_MIN}–${TICKETS_MAX} giveaway tickets · reveals at sellout`}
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
        .pal-sub { margin-top: 6px; font-size: 11.5px; color: var(--sc-text-mute); }
        .pal-foot { margin-top: 10px; font-size: 11.5px; color: var(--sc-text-mute); }
      `}</style>
    </section>
  );
}
