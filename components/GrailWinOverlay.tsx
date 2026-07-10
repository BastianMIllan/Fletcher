"use client";

// The Grail Break win reveal — same cinema as a pack rip (reveal-overlay / reveal-cinema /
// reveal-side global classes): the freed card full-screen as a spinning 3D slab, the
// particle haze behind it, and the card's data down the right side. Shown once the glass
// blowout has played on the showcase.

import dynamic from "next/dynamic";
import { usd } from "@/lib/engine";

const Card3D = dynamic(() => import("./Card3D"), { ssr: false });

const FALLBACK_FRONT = "https://d1xpxki1g4htqu.cloudfront.net/T6F5gwbBiGdkxefZ-KMHzsJRaEbYUMK4dMfjHZh8idw";
const short = (a: string) => (a && a.length > 9 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a || "—");

type Props = {
  name: string;
  image?: string | null;
  back?: string | null;
  grade?: string | null;
  set?: string | null;
  cert?: string | null;
  valueUsd?: number | null;
  winner?: string | null; //  the winning wallet (null in test mode)
  iAmWinner: boolean;
  claimed: boolean;
  claiming: boolean;
  testMode?: boolean;
  onClaim?: () => void;
  onClose: () => void;
};

export default function GrailWinOverlay({ name, image, back, grade, set, cert, valueUsd, winner, iAmWinner, claimed, claiming, testMode, onClaim, onClose }: Props) {
  return (
    <div className="reveal-overlay" onClick={onClose}>
      <div className="reveal-cinema is-revealed grail-win-cinema" onClick={(e) => e.stopPropagation()}>
        <video className="particles-overlay" src="/particles-overlay.mp4" autoPlay muted loop playsInline style={{ opacity: 0.3 }} />
        <Card3D front={image || FALLBACK_FRONT} back={back || undefined} />
      </div>

      <aside className="reveal-info reveal-side" onClick={(e) => e.stopPropagation()}>
        <div className="rarity-tag rarity-epic">GRAIL</div>
        <h3>{name}</h3>
        <div className="reveal-sub">{set || "Collector Crypt"}</div>

        <dl className="reveal-fields">
          {valueUsd ? (
            <div className="rf">
              <dt>Insured value</dt>
              <dd>{usd(valueUsd)}</dd>
            </div>
          ) : null}
          <div className="rf">
            <dt>Grade</dt>
            <dd>{grade || "—"}</dd>
          </div>
          {cert && (
            <div className="rf">
              <dt>Cert #</dt>
              <dd className="mono">{cert}</dd>
            </div>
          )}
          <div className="rf">
            <dt>Winner</dt>
            <dd className="mono">{testMode ? "you (test mode)" : winner ? short(winner) : "—"}</dd>
          </div>
          <div className="rf">
            <dt>You receive</dt>
            <dd>Robinhood · Mirror NFT</dd>
          </div>
          <div className="rf">
            <dt>Backed by</dt>
            <dd>Collector Crypt Vault</dd>
          </div>
        </dl>

        <div className="reveal-actions">
          {iAmWinner && !claimed && onClaim ? (
            <>
              <button className="sc-btn" onClick={onClose}>Later</button>
              <button className="sc-btn-primary" disabled={claiming} onClick={onClaim}>
                {claiming ? "Claiming…" : "Claim the card →"}
              </button>
            </>
          ) : (
            <button className="sc-btn-primary" onClick={onClose}>
              {claimed && iAmWinner ? "It's yours — close" : "Close"}
            </button>
          )}
        </div>
      </aside>
    </div>
  );
}
