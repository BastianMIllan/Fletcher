import Link from "next/link";
import FooterSupport from "./FooterSupport";

export default function Footer() {
  return (
    <footer className="sc-footer">
      <div className="sc-container">
        <div className="sc-footer-in">
          <Link href="/gacha" className="sc-logo" style={{ fontSize: 16 }}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/fletcher-logo.png" alt="FLETCHER" className="sc-logo-img" style={{ width: 24, height: 24 }} />
            FLETCHER
          </Link>
          <span className="sc-spacer" />
          <nav className="sc-footer-links">
            <Link href="/gacha">Rip</Link>
            <Link href="/market">Market</Link>
            <Link href="/points">Points</Link>
            <Link href="/inventory">Inventory</Link>
            <Link href="/docs">Docs</Link>
            <FooterSupport />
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
            <a href="https://x.com/fletchercards" target="_blank" rel="noopener noreferrer">
              @fletchercards
            </a>{" "}
            · Contact: <a href="mailto:team@fletcher.cards">team@fletcher.cards</a>
          </span>
        </div>
      </div>
    </footer>
  );
}
