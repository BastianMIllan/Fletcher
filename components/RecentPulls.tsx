"use client";

import { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import type { Rarity } from "@/lib/types";
import { RARITIES } from "@/lib/types";
import type { PoolCard } from "@/lib/pool";
import CardModal from "./CardModal";
import UsdcLogo from "./UsdcLogo";
import StockCoin from "./StockCoin";

/* The live "Recent Openings" feed — rows + the pool's card modal on tap. Used by
   the gacha panel (desktop sidebar) and the /pulls page (the mobile Pulls tab). */

export type Opening = {
  mint?: string;
  name: string;
  image?: string;
  back?: string;
  rarity?: string;
  valueUsd: number;
  who: string;
  at?: number;
  packUsd?: number;
  turbo?: boolean;
  via?: string;
  // Stock this pull was funded with (or cashed out into) — shown as "$25 AAPL" with the logo.
  paidWith?: { symbol: string; usd: number; side?: "pay" | "cashout" };
};

/** A recent opening rendered through the SAME card modal the gacha pool uses. */
function toPoolCard(o: Opening): PoolCard {
  const r = RARITIES.find((x) => x.toLowerCase() === (o.rarity ?? "").toLowerCase());
  return {
    name: o.name,
    rarity: (r ?? "Common") as Rarity,
    image: o.image ?? "",
    back: o.back,
    valueUsd: o.valueUsd,
    tokenId: o.mint,
  };
}

/** The X (Twitter) wordmark glyph — marks openings ripped through the bot. */
function XGlyph({ size = 11 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
    </svg>
  );
}

function ago(at: number, now: number): string {
  const s = Math.max(0, Math.floor((now - at) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}
function shortAddr(a: string): string {
  return `${a.slice(0, 4)}…${a.slice(-3)}`;
}

export default function RecentPulls({ recent }: { recent: Opening[] }) {
  const router = useRouter();
  // A clicked recent opening — shows the card in the same modal the pool grid uses.
  const [picked, setPicked] = useState<Opening | null>(null);

  // Live "ago" clock — null on the server / first paint to avoid hydration drift, then ticks.
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, []);

  return (
    <div>
      {recent.length === 0 ? (
        <div className="gacha-open-empty">No pulls yet — rip a pack to be the first.</div>
      ) : (
        recent.map((o, i) => (
          <button type="button" className="gacha-open" key={i} onClick={() => setPicked(o)}>
            <div className="gacha-open-thumb">
              {o.image ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={o.image} alt="" loading="lazy" />
              ) : (
                <svg viewBox="0 0 24 32" width="18" height="24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                  {/* graded-slab placeholder — shown until the card art resolves */}
                  <rect x="2" y="2" width="20" height="28" rx="3" />
                  <path d="M6 6.5h9" strokeLinecap="round" />
                  <rect x="6" y="10" width="12" height="14" rx="1.5" />
                </svg>
              )}
            </div>
            <div className="gacha-open-body">
              <div className="gacha-open-name">{o.name}</div>
              <div className="gacha-open-who">
                Pulled by{" "}
                {/* the puller's FLETCHER profile — a link-span, because the whole row is
                    already a button (opens the card modal); stopPropagation keeps them apart */}
                {/^0x[0-9a-fA-F]{40}$/.test(o.who ?? "") ? (
                  <span
                    className="gacha-open-profile"
                    role="link"
                    tabIndex={0}
                    title="View FLETCHER profile"
                    onClick={(e) => {
                      e.stopPropagation();
                      router.push(`/profile/${o.who}`);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.stopPropagation();
                        router.push(`/profile/${o.who}`);
                      }
                    }}
                  >
                    {shortAddr(o.who)}
                  </span>
                ) : (
                  shortAddr(o.who)
                )}
                {o.paidWith ? (
                  // Paid with a tokenized stock — show "$25 AAPL" with the stock logo, never the
                  // raw fractional token amount. Replaces the plain "$25 pack" pill for stock rips.
                  <span
                    className="gacha-open-pack"
                    style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
                    title={`${o.paidWith.side === "cashout" ? "Cashed out to" : "Paid with"} ${o.paidWith.symbol}`}
                  >
                    <StockCoin symbol={o.paidWith.symbol} size={12} />${Math.round(o.paidWith.usd)} {o.paidWith.symbol}
                  </span>
                ) : (
                  o.packUsd != null && <span className="gacha-open-pack">${Math.round(o.packUsd)} pack</span>
                )}
                {o.turbo && (
                  <span className="gacha-open-turbo" title="Turbo rip — bought back instantly at the locked quote">
                    turbo
                  </span>
                )}
                {o.via === "x" && (
                  <span className="gacha-open-via" title="Pulled via the FLETCHER X bot">
                    via <XGlyph size={9} />
                  </span>
                )}
              </div>
            </div>
            <div className="gacha-open-meta">
              <div className="gacha-open-time">{now && o.at ? ago(o.at, now) : ""}</div>
              <div className="gacha-open-val">
                <UsdcLogo size={11} /> {Math.round(o.valueUsd)}
              </div>
            </div>
          </button>
        ))
      )}
      {picked && <CardModal card={toPoolCard(picked)} onClose={() => setPicked(null)} />}
    </div>
  );
}
