"use client";

// GAMES hub — the FLETCHER arcade in one screen, a diagonal split of two panels. Each game
// runs its REAL three.js scene as a dimmed background; hovering floods the panel green. The
// games are not launched yet, so the panels are non-navigating teasers with a Coming-soon pill.

import dynamic from "next/dynamic";
import Link from "next/link";
import "./games.css";

const GrailShowcase3D = dynamic(() => import("@/components/GrailShowcase3D"), { ssr: false });
const HyperCarousel3D = dynamic(() => import("@/components/HyperCarousel3D"), { ssr: false });

// The hub teaser shows the tier ladder's vibe, not live worker numbers — the real page
// fetches those. Art is the same foil set the games use.
const TEASER_PACKS = [
  { front: "/pack-starter-front.png", back: "/pack-starter-back.png", name: "Starter Pokémon Pack", deal: "WORTH $25 · PLAY $5" },
  { front: "/pack-water-front.png", back: "/pack-water-back.png", name: "Water Pokémon Pack", deal: "WORTH $50 · PLAY $10" },
  { front: "/pack-fire-front.png", back: "/pack-fire-back.png", name: "Fire Pokémon Pack", deal: "WORTH $100 · PLAY $20" },
  { front: "/pack-elite-front.png", back: "/pack-elite-back.png", name: "Elite Pokémon Pack", deal: "WORTH $250 · PLAY $50" },
  { front: "/pack-grail-front.png", back: "/pack-grail-back.png", name: "Grail Pokémon Pack", deal: "WORTH $1,000 · PLAY $200" },
];

export default function GamesPage() {
  return (
    <div className="gh-wrap gh-diag">
      {/* ─────────── GRAIL BREAK ─────────── */}
      <div className="gh-panel gh-left gh-soon">
        <div className="gh-bg">
          <GrailShowcase3D front={null} back={null} damage={0.45} broken={false} centered />
        </div>
        <div className="gh-red" />
        <div className="gh-center">
          <div className="gh-title">Grail Break</div>
          <div className="gh-tag">Break the glass. Keep the slab.</div>
        </div>
        <span className="gh-play gh-play-soon">Coming soon</span>
      </div>

      {/* ─────────── HYPER PACK (live) ─────────── */}
      <Link href="/hyper" className="gh-panel gh-right" aria-label="Play Hyper Pack">
        <div className="gh-bg">
          <HyperCarousel3D packs={TEASER_PACKS} centered />
        </div>
        <div className="gh-red" />
        <div className="gh-center">
          <div className="gh-title">Hyper Pack</div>
          <div className="gh-tag">Pay a fraction. Win the whole pack.</div>
        </div>
        <span className="gh-play">Play now</span>
      </Link>
    </div>
  );
}
