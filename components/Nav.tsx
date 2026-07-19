"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { useScalpers } from "./providers";
import { usd } from "@/lib/engine";
import { ripLiveConfig } from "@/lib/rip-live";
import ConnectButton from "./ConnectButton";
import SupportModal from "./SupportModal";
import FlywheelModal from "./FlywheelModal";
import XLinkModal, { XLogo } from "./XLinkModal";
import UsdcLogo from "./UsdcLogo";
import GiftBell from "./GiftBell";

/** Small cog — "bot settings" affordance on the linked chip. */
function GearIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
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
  ["/gacha", "Gacha"],
  ["/battles", "Battles"], // PvP slab battles — highest card takes all
  ["/holders", "Holders"], // the public feed of every wallet holding slabs + profile search
  ["/market", "Market"],
  ["/games", "Games"], // the arcade hub — Grail Break, Hyper Pack, and what's next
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
        {mounted && walletConnected && (
          <span className="cc-balance" title="Your Robinhood USDG balance">
            <UsdcLogo size={16} />
            {usd(user.balanceUsdc, 2)}
          </span>
        )}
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
      <XLinkModal open={showXLink} onClose={() => setShowXLink(false)} onProceed={() => setShowXLink(false)} />
    </nav>
  );
}
