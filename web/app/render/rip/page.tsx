"use client";

// HEADLESS RENDER ROUTE — not for humans. The render service (Playwright) loads this, and it plays
// the REAL rip cinematic for one specific card, then signals window.__RIP_DONE__ so the recorder can
// stop and transcode the captured video for the X bot. The card arrives as ?data=<base64 JSON>.
//
// It reuses the site's actual RevealOverlay (mounted in the root layout) via a production-safe hook
// gated to this /render path — so the recording IS the site cinematic, pixel for pixel. This page
// only triggers it, hides the surrounding chrome, and holds the final frame.

import { useEffect } from "react";
import { useScalpers } from "@/components/providers";

type RenderWindow = Record<string, unknown> & { __fletcherRenderReveal?: (c: unknown) => void; __RIP_DONE__?: boolean };

export default function RenderRipPage() {
  const { phase } = useScalpers();

  // Decode the card and fire the cinematic as soon as the provider hook is armed.
  useEffect(() => {
    const w = window as unknown as RenderWindow;
    w.__RIP_DONE__ = false;
    let card: unknown = {};
    try {
      const data = new URLSearchParams(window.location.search).get("data");
      if (data) card = JSON.parse(atob(data));
    } catch {
      /* malformed payload — the hook falls back to a default card so the recorder still gets a clip */
    }
    let tries = 0;
    const iv = window.setInterval(() => {
      if (typeof w.__fletcherRenderReveal === "function") {
        window.clearInterval(iv);
        w.__fletcherRenderReveal(card);
      } else if (++tries > 120) {
        window.clearInterval(iv); // hook never armed (~6s) — let the recorder stop rather than hang
        w.__RIP_DONE__ = true;
      }
    }, 50);
    return () => window.clearInterval(iv);
  }, []);

  // Once the card is revealed, hold a beat on the final frame, then tell the recorder to stop.
  useEffect(() => {
    if (phase !== "revealed") return;
    const t = window.setTimeout(() => {
      (window as unknown as RenderWindow).__RIP_DONE__ = true;
    }, 2400);
    return () => window.clearTimeout(t);
  }, [phase]);

  return (
    <style>{`
      html, body { background:#000 !important; margin:0 !important; overflow:hidden !important; }
      /* Clean stage: hide all site chrome so the recorder captures only the cinematic. The
         RevealOverlay / boot overlay live outside .sc-shell, so they keep playing on top. */
      .sc-shell, .sc-bg-fx, .sc-bg-grid, .sc-bg-particles, .sc-beta-bar,
      .dev-reveal-test, .maintenance-banner, .xlink-prompt, .mobile-tabbar, .mobile-tab-bar { display:none !important; }
      /* RENDER-OPTIMIZED reveal: keep the card DEAD-CENTER (the live app slides it left for the info
         panel) and hide the panel, so the reveal ends with the card flat, centered and static — a
         fixed rectangle the per-rip card image composites into perfectly. */
      .reveal-cinema.is-revealed .packopen3d { transform: none !important; }
      .reveal-info, .reveal-side, .reveal-ticket { display: none !important; }
      .reveal-overlay { background: radial-gradient(ellipse at center, rgba(4,5,11,0.65) 0%, #000 80%) !important; }
    `}</style>
  );
}
