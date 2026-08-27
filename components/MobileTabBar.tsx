"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useScalpers } from "./providers";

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
function MintIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 8.5A1.5 1.5 0 0 1 5.5 7h13A1.5 1.5 0 0 1 20 8.5v1.6a2 2 0 0 0 0 3.8v1.6A1.5 1.5 0 0 1 18.5 17h-13A1.5 1.5 0 0 1 4 15.5v-1.6a2 2 0 0 0 0-3.8V8.5z" />
      <path d="M12.5 9.5v5" strokeDasharray="1.4 1.8" />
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
function ProfileIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="8" y="4" width="8" height="8" rx="2.4" />
      <path d="M4.5 20.5c1.3-3.4 4-5 7.5-5s6.2 1.6 7.5 5" />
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

export default function MobileTabBar() {
  const path = usePathname();
  const { user, mounted, walletConnected } = useScalpers();
  // Profile replaced Games on the bar (profile > games). No wallet yet -> the holders
  // feed, where connect + search live.
  const profileHref = mounted && walletConnected && user.address ? `/profile/${user.address}` : "/holders";
  const TABS: { href: string; label: string; Icon: () => React.JSX.Element }[] = [
    // Mint leads while the 2,222 are open — same order as the desktop nav. Six tabs still fit:
    // .sc-tab is flex:1, so each one narrows rather than wrapping. Drop it at sellout.
    { href: "/mint", label: "Mint", Icon: MintIcon },
    { href: "/gacha", label: "Gacha", Icon: PackIcon },
    { href: "/market", label: "Market", Icon: MarketIcon },
    { href: profileHref, label: "Profile", Icon: ProfileIcon },
    { href: "/pulls", label: "Pulls", Icon: PullsIcon },
    { href: "/inventory", label: "Vault", Icon: VaultIcon },
  ];
  const isActive = (href: string) =>
    href === profileHref
      ? path.startsWith("/profile") || path.startsWith("/holders")
      : path === href || path.startsWith(href + "/");
  return (
    <nav className="sc-tabbar" aria-label="Primary">
      {TABS.map(({ href, label, Icon }) => (
        <Link key={label} href={href} className={`sc-tab${isActive(href) ? " is-active" : ""}`}>
          <Icon />
          <span>{label}</span>
        </Link>
      ))}
    </nav>
  );
}
