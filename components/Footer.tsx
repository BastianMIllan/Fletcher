import Link from "next/link";
import FooterSupport from "./FooterSupport";

export default function Footer() {
  return (
    <footer className="sc-footer">
      <div className="sc-container">
        <div className="sc-footer-in">
          <Link href="/gacha" className="sc-logo" style={{ fontSize: 16 }}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/scalper-logo.png" alt="SCALPERS" className="sc-logo-img" style={{ width: 26, height: 26 }} />
            SCALPERS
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
          <span className="sc-footer-fine">© 2026 SCALPERS · 18+ · Not financial advice</span>
        </div>
        <div className="sc-footer-legal">
          <span>
            <strong>Scalpers Cards LLC</strong> · Wyoming LLC ·{" "}
            <a
              href="https://wyobiz.wyo.gov/business/FilingDetails.aspx?eFNum=053169221185076051038216217044162215214181084177"
              target="_blank"
              rel="noopener noreferrer"
            >
              Filing ID: 2026-002004441 ↗
            </a>
          </span>
          <span>
            Official X:{" "}
            <a href="https://x.com/scalpers_cards" target="_blank" rel="noopener noreferrer">
              @scalpers_cards
            </a>{" "}
            · Contact: <a href="mailto:team@scalpers.cards">team@scalpers.cards</a>
          </span>
        </div>
      </div>
    </footer>
  );
}
