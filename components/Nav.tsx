"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useScalpers } from "./providers";
import { usd } from "@/lib/engine";
import { ripLiveConfig, fetchHolders, type HolderRow } from "@/lib/rip-live";
import ConnectButton from "./ConnectButton";
import SupportModal from "./SupportModal";
import FlywheelModal from "./FlywheelModal";
import XLinkModal, { XLogo } from "./XLinkModal";
import UsdcLogo from "./UsdcLogo";
import GiftBell from "./GiftBell";
import NotificationBell from "./NotificationBell";
import BalanceDropdown from "./BalanceDropdown";

/** Small cog — "bot settings" affordance on the linked chip. */
function GearIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

/** Magnifier — the profile-search toggle. */
function SearchIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
      <circle cx="11" cy="11" r="7" />
      <path d="M21 21l-4.35-4.35" />
    </svg>
  );
}

const shortAddr = (a: string) => (a.length > 9 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
const walletHue = (w: string) => {
  let h = 0;
  for (let i = 2; i < w.length; i++) h = (h * 31 + w.charCodeAt(i)) % 360;
  return h;
};

/** The SOCIAL SEARCH — drops in as an overlay UNDER the sticky nav (never pushes the
 *  app-frame pages around). Live suggestions from the real holders list: type a @handle
 *  or 0x wallet, click a row (or Enter) to open that profile. Esc / outside-click closes. */
function NavSearch({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const [q, setQ] = useState("");
  const [holders, setHolders] = useState<HolderRow[]>([]);
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    const cfg = ripLiveConfig();
    if (cfg) void fetchHolders(cfg.workerUrl).then(setHolders);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) onClose();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown);
    };
  }, [onClose]);

  const needle = q.trim().replace(/^@/, "").toLowerCase();
  // NOTHING until the user types. Then: an 0x prefix matches wallets; any other text matches
  // X-linked @handles only — raw wallets never appear unsearched (this is a SOCIAL search).
  const walletQuery = /^0x[0-9a-f]{1,}$/i.test(q.trim()) && q.trim().length >= 4;
  const matches = (!needle
    ? []
    : walletQuery
      ? holders.filter((h) => h.wallet.toLowerCase().startsWith(q.trim().toLowerCase()))
      : holders.filter(
          (h) =>
            (!!h.handle && h.handle!.toLowerCase().includes(needle)) ||
            (!!h.name && h.name!.toLowerCase().includes(needle))
        )
  ).slice(0, 8);

  const go = (target: string) => {
    onClose();
    router.push(`/profile/${encodeURIComponent(target)}`);
  };

  return (
    <div className="sc-nav-searchrow" ref={boxRef}>
      <div className="sc-container sc-nav-search-in">
        <SearchIcon size={15} />
        <input
          ref={inputRef}
          value={q}
          placeholder="Search profiles — @handle or 0x wallet"
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            const t = q.trim();
            if (matches[0] && (!t || needle)) go(matches[0].handle ?? matches[0].wallet);
            else if (t) go(t);
          }}
        />
        <button className="sc-nav-search-close" onClick={onClose} aria-label="Close search">✕</button>
      </div>
      {matches.length > 0 && (
        <div className="sc-container sc-nav-search-results">
          {matches.map((h) => (
            <button key={h.wallet} className="sc-nav-search-hit" onClick={() => go(h.handle ?? h.wallet)}>
              {h.avatar || h.handle ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={h.avatar ?? `https://unavatar.io/x/${h.handle}?fallback=false`}
                  alt=""
                  className="sc-nav-search-pfp"
                  onError={(e) => {
                    (e.target as HTMLImageElement).style.visibility = "hidden";
                  }}
                />
              ) : (
                // eslint-disable-next-line @next/next/no-img-element
                <img src="/default-pfp.jpg" alt="" className="sc-nav-search-pfp" />
              )}
              <span className="sc-nav-search-who">
                {h.name ? (
                  <span className="sc-nav-search-handle">{h.name}</span>
                ) : h.handle ? (
                  <span className="sc-nav-search-handle">@{h.handle}</span>
                ) : (
                  <span className="sc-nav-search-wallet">{shortAddr(h.wallet)}</span>
                )}
                {(h.name || h.handle) && (
                  <span className="sc-nav-search-sub">
                    {h.name && h.handle ? `@${h.handle} · ` : ""}
                    {shortAddr(h.wallet)}
                  </span>
                )}
              </span>
              <span className="sc-nav-search-meta">
                {h.slabs} slab{h.slabs === 1 ? "" : "s"} · {usd(h.valueUsd)}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Telegram paper-plane — monochrome, inherits the nav color like the X mark. */
function TelegramLogo({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M9.78 18.65l.28-4.23 7.68-6.92c.34-.31-.07-.46-.52-.19L7.74 13.3 3.64 12c-.88-.25-.89-.86.2-1.3l15.97-6.16c.73-.33 1.43.18 1.15 1.3l-2.72 12.81c-.19.91-.74 1.13-1.5.71l-4.14-3.05-1.99 1.93c-.23.23-.42.42-.83.42z" />
    </svg>
  );
}

const LINKS: [string, string][] = [
  // /feed (the community social timeline) is UNLISTED while we polish the look — the page +
  // routes still work by direct URL; re-add this entry when it's ready. Same as /stake.
  ["/mint", "Mint"], // FLETCHPALS — first while the 2,222 are open; drop it when sold out
  ["/gacha", "Gacha"],
  ["/battles", "Battles"], // PvP slab battles — highest card takes all
  ["/market", "Market"],
  ["/games", "Games"], // the arcade hub — Grail Break, Hyper Pack, and what's next
  // /stake exists but is UNLISTED until the staking raffle is armed end-to-end (contract
  // deployed + engine enabled) — a visible tab to a dead feature reads worse than no tab.
  ["/points", "Points"],
  ["/inventory", "Inventory"],
  ["/docs", "Docs"],
];

export default function Nav() {
  const path = usePathname();
  const { user, mounted, walletConnected } = useScalpers();
  const [showSupport, setShowSupport] = useState(false);
  const [showFlywheel, setShowFlywheel] = useState(false);
  const [showXLink, setShowXLink] = useState(false);
  const [showSearch, setShowSearch] = useState(false);

  // Link status drives the nav chip: "Link X" for a connected-but-unlinked wallet; the
  // avatar + bot chip (-> /link settings) once linked.
  const [xLinked, setXLinked] = useState<boolean | null>(null);
  const [xHandle, setXHandle] = useState<string | null>(null);
  useEffect(() => {
    const cfg = ripLiveConfig();
    if (!cfg || !walletConnected || !user.address) {
      setXLinked(null);
      setXHandle(null);
      return;
    }
    let alive = true;
    void fetch(`${cfg.workerUrl}/xbot/link/${user.address}`, { cache: "no-store" })
      .then((r) => r.json())
      .then((j: { linked?: boolean; handle?: string }) => {
        if (!alive) return;
        setXLinked(!!j.linked);
        setXHandle(j.handle ?? null);
      })
      .catch(() => {
        if (alive) setXLinked(null); // worker unreachable — hide the chip rather than guess
      });
    return () => {
      alive = false;
    };
  }, [walletConnected, user.address]);
  return (
    <nav className="sc-nav">
      <div className="sc-container sc-nav-in">
        <Link href="/gacha" className="sc-logo" aria-label="FLETCHER">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/fletcher-wordmark.png" alt="FLETCHER" className="sc-logo-wordmark" />
        </Link>
        <div className="sc-nav-links">
          {/* the user's own profile — first, left of Gacha (only exists once a wallet is connected) */}
          {mounted && walletConnected && user.address && (
            <Link href={`/profile/${user.address}`} className={path.startsWith("/profile") ? "active" : ""}>
              Profile
            </Link>
          )}
          {LINKS.map(([href, label]) => (
            <Link key={href} href={href} className={path === href ? "active" : ""}>
              {label}
            </Link>
          ))}
          {/* no inline font style — it overrode the tab typography and made SUPPORT look off */}
          <button onClick={() => setShowFlywheel(true)}>Flywheel</button>
          <button onClick={() => setShowSupport(true)}>Support</button>
        </div>
        {showSupport && <SupportModal onClose={() => setShowSupport(false)} />}
        {showFlywheel && <FlywheelModal onClose={() => setShowFlywheel(false)} />}
        <span className="sc-spacer" />
        <button
          className="sc-nav-social sc-nav-search-btn"
          onClick={() => setShowSearch((s) => !s)}
          title="Search profiles"
          aria-label="Search profiles"
        >
          <SearchIcon size={16} />
        </button>
        <NotificationBell />
        <a
          className="sc-nav-social"
          href="https://app.virtuals.io/virtuals/102330"
          target="_blank"
          rel="noopener noreferrer"
          title="FLETCHER on Virtuals"
          aria-label="FLETCHER on Virtuals"
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/virtuals-logo.svg" width={16} height={16} alt="Virtuals" className="sc-nav-social-img" />
        </a>
        <a
          className="sc-nav-social"
          href="https://t.me/fletchercards"
          target="_blank"
          rel="noopener noreferrer"
          title="FLETCHER live pack rips on Telegram"
          aria-label="FLETCHER on Telegram"
        >
          <TelegramLogo size={16} />
        </a>
        <a
          className="sc-nav-social"
          href="https://x.com/Fletcher_cards"
          target="_blank"
          rel="noopener noreferrer"
          title="Follow FLETCHER on X"
          aria-label="FLETCHER on X"
        >
          <XLogo size={16} />
        </a>
        <GiftBell />
        {mounted && walletConnected && <BalanceDropdown usdgBalance={user.balanceUsdc} />}
        {mounted && walletConnected && xLinked === false && (
          <button className="cc-link-x" onClick={() => setShowXLink(true)} title="Link your X account to rip packs from a tweet">
            Link <XLogo size={15} />
          </button>
        )}
        {mounted && walletConnected && xLinked === true && (
          <Link
            href="/link"
            className="cc-link-x"
            title={xHandle ? `@${xHandle} — your X gacha bot settings` : "Your X gacha bot settings"}
          >
            {xHandle && (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={`https://unavatar.io/x/${xHandle}?fallback=false`}
                alt=""
                className="cc-x-avatar"
                onError={(e) => {
                  (e.target as HTMLImageElement).style.display = "none"; // avatar proxy down — logos still read fine
                }}
              />
            )}
            <XLogo size={14} />
            <GearIcon size={14} />
          </Link>
        )}
        <ConnectButton />
      </div>
      {showSearch && <NavSearch onClose={() => setShowSearch(false)} />}
      <XLinkModal open={showXLink} onClose={() => setShowXLink(false)} onProceed={() => setShowXLink(false)} />
    </nav>
  );
}
