"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

/* Bottom tab bar — the phone-app navigation. Desktop never sees this (display
   is gated in globals.css at <=720px, exactly where .sc-nav-links disappear). */

function PackIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="6" y="3" width="12" height="18" rx="2" />
      <path d="M6 7h12" />
      <path d="M6 17h12" />
      <path d="M12 10.4l1 1.8h-2l1 1.8" />
    </svg>
  );
}
function MarketIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 9l1.2-4.2A1.5 1.5 0 0 1 6.6 3.7h10.8a1.5 1.5 0 0 1 1.4 1.1L20 9" />
      <path d="M4 9h16v9.5a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5V9z" />
      <path d="M9.5 13h5" />
    </svg>
  );
}
function GamesIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6.5 7h11a4.5 4.5 0 0 1 4.4 5.4l-.8 4a3 3 0 0 1-5.2 1.4L14 16h-4l-1.9 1.8a3 3 0 0 1-5.2-1.4l-.8-4A4.5 4.5 0 0 1 6.5 7z" />
      <path d="M8 10.2v3.2M6.4 11.8h3.2" />
      <path d="M16.4 10.6h.01M18.2 12.8h.01" />
    </svg>
  );
}
function PullsIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.5 12a8.5 8.5 0 1 1 2.5 6" />
      <path d="M3.5 13.5V18m0-4.5H8" />
      <path d="M12 8v4.4l3 1.8" />
    </svg>
  );
}
function VaultIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <circle cx="12" cy="12" r="3.6" />
      <path d="M12 9.6V8M12 16v-1.6M14.4 12H16M8 12h1.6" />
    </svg>
  );
}

const TABS: { href: string; label: string; Icon: () => React.JSX.Element }[] = [
  { href: "/gacha", label: "Gacha", Icon: PackIcon },
  { href: "/market", label: "Market", Icon: MarketIcon },
  { href: "/games", label: "Games", Icon: GamesIcon },
  { href: "/pulls", label: "Pulls", Icon: PullsIcon },
  { href: "/inventory", label: "Vault", Icon: VaultIcon },
];

/* The Games tab stays lit on its sub-games too (battles ride under Games on mobile —
   a sixth bottom tab would crowd the bar). */
const GAME_ROUTES = ["/games", "/grail", "/hyper", "/scratch", "/battles", "/battle"];

export default function MobileTabBar() {
  const path = usePathname();
  const isActive = (href: string) =>
    href === "/games" ? GAME_ROUTES.some((r) => path === r || path.startsWith(r + "/")) : path === href || path.startsWith(href + "/");
  return (
    <nav className="sc-tabbar" aria-label="Primary">
      {TABS.map(({ href, label, Icon }) => (
        <Link key={href} href={href} className={`sc-tab${isActive(href) ? " is-active" : ""}`}>
          <Icon />
          <span>{label}</span>
        </Link>
      ))}
    </nav>
  );
}
