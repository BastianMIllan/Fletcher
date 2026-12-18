import Link from "next/link";
import FooterSupport from "./FooterSupport";

export default function Footer() {
  return (
    <footer className="sc-footer">
      <div className="sc-container">
        <div className="sc-footer-in">
          <Link href="/gacha" className="sc-logo" aria-label="FLETCHER">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/fletcher-wordmark.png" alt="FLETCHER" className="sc-logo-wordmark" style={{ height: 26 }} />
          </Link>
          <span className="sc-spacer" />
          <nav className="sc-footer-links">
            <Link href="/gacha">Rip</Link>
            <Link href="/market">Market</Link>
            <Link href="/points">Points</Link>
            <Link href="/inventory">Inventory</Link>
            <Link href="/docs">Docs</Link>
            <Link href="/partners">Partners</Link>
            <FooterSupport />
            <Link href="/security">Security</Link>
            <Link href="/privacy">Privacy</Link>
            <Link href="/terms">Terms</Link>
          </nav>
        </div>
        <div className="sc-footer-base">
          <span>Real graded cards. Every pull is backed 1:1 by an authentic PSA or CGC slab held in custody.</span>
          <span className="sc-footer-fine">© 2026 FLETCHER · 18+ · Not financial advice</span>
        </div>
        <div className="sc-footer-legal">
          <span>FLETCHER is an independent project and is not affiliated with, endorsed by, or sponsored by Robinhood.</span>
          <span>
            Official X:{" "}
            <a href="https://x.com/Fletcher_cards" target="_blank" rel="noopener noreferrer">
              @Fletcher_cards
            </a>{" "}
            · Contact: <a href="mailto:team@fletcher.cards">team@fletcher.cards</a>
          </span>
        </div>
      </div>
    </footer>
  );
}
