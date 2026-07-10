"use client";

// Shared "link your X" invite modal. Two triggers use it: the first-connect auto-popup
// (XLinkPrompt) and the "Link X" button in the nav. The primary button sends the user to the
// OAuth start route; after they authorize on X, the callback returns them to /link to finish
// with the one wallet signature. Portals to <body> so it centers regardless of mount point.

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";

export default function XLinkModal({ open, onClose, onProceed }: { open: boolean; onClose: () => void; onProceed?: () => void }) {
  const [host, setHost] = useState<HTMLElement | null>(null);
  useEffect(() => setHost(document.body), []);
  if (!host || !open) return null;
  return createPortal(
    <div
      className="sc-sheet"
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1000,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "rgba(2,3,8,0.74)",
        backdropFilter: "blur(6px)",
        WebkitBackdropFilter: "blur(6px)",
        padding: 20,
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "100%",
          maxWidth: 440,
          background: "var(--sc-surface-solid, #121522)",
          border: "1px solid var(--sc-border, #1b2030)",
          borderRadius: 18,
          padding: "24px 24px 20px",
          boxShadow: "0 26px 90px rgba(0,0,0,0.62)",
          textAlign: "center",
        }}
      >
        <span
          style={{
            fontSize: 10,
            fontWeight: 800,
            letterSpacing: 1.4,
            textTransform: "uppercase",
            color: "var(--sc-red, #c6ff3a)",
            border: "1px solid rgba(198, 255, 58,0.38)",
            borderRadius: 999,
            padding: "3px 10px",
          }}
        >
          FLETCHER BOT
        </span>
        <h3 style={{ fontSize: 19, fontWeight: 800, color: "#fff", margin: "16px 0 10px" }}>Rip packs directly on X</h3>
        <p className="dim" style={{ fontSize: 13.5, lineHeight: 1.65, margin: "0 0 20px" }}>
          If you wish to rip packs directly on X with our FLETCHER BOT, sign in with your X account to link your
          connected wallet into your personal gacha bot. Then a tweet like {"“"}open a $25 gacha{"”"} rips a real pack
          and the bot replies with your pull.
        </p>
        <a
          className="sc-btn-primary"
          href="/api/x/start"
          onClick={onProceed}
          style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 8, width: "100%", textDecoration: "none", marginBottom: 10 }}
        >
          Sign in with <XLogo size={15} />
        </a>
        <button
          onClick={onClose}
          style={{
            width: "100%",
            padding: "10px 0",
            borderRadius: 10,
            fontSize: 13,
            fontWeight: 700,
            border: "1px solid var(--sc-border-hi, #283150)",
            color: "var(--sc-text-dim)",
            background: "transparent",
          }}
        >
          Maybe later
        </button>
      </div>
    </div>,
    host
  );
}

/** The X (Twitter) wordmark glyph. */
export function XLogo({ size = 16, color = "currentColor" }: { size?: number; color?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill={color} aria-hidden="true">
      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
    </svg>
  );
}
