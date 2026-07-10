"use client";

import type { Machine } from "@/lib/types";
import { usd } from "@/lib/engine";
import UsdcLogo from "./UsdcLogo";

// Shown when the user clicks "Turbo Open" — explains WHY turbo exists (CC is low on Common
// supply) and exactly what happens on each outcome, before they commit. Theme: black/gray/red.
export default function TurboModal({
  machine,
  onConfirm,
  onCancel,
}: {
  machine: Machine;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div
      className="sc-sheet"
      onClick={onCancel}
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
          maxWidth: 432,
          background: "var(--sc-surface-solid, #121522)",
          border: "1px solid var(--sc-border, #1b2030)",
          borderRadius: 18,
          padding: "24px 24px 20px",
          boxShadow: "0 26px 90px rgba(0,0,0,0.62)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 9, marginBottom: 13 }}>
          <span
            style={{
              fontSize: 10,
              fontWeight: 800,
              letterSpacing: 1.4,
              textTransform: "uppercase",
              color: "#ff5470",
              border: "1px solid rgba(255,84,112,0.42)",
              borderRadius: 999,
              padding: "3px 10px",
            }}
          >
            Turbo
          </span>
        </div>

        <h3 style={{ fontSize: 19, fontWeight: 800, color: "var(--sc-text-hi, #fff)", margin: "0 0 9px", lineHeight: 1.25 }}>
          How Turbo Open works
        </h3>
        <p style={{ fontSize: 13.5, lineHeight: 1.6, color: "var(--sc-text-dim, #9aa3b8)", margin: "0 0 16px" }}>
          Collector Crypt is currently <b style={{ color: "#fff" }}>low on Common cards</b>, so a standard open can&apos;t
          always be filled. Turbo keeps the pack openable:
        </p>

        <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 20 }}>
          <div
            style={{
              display: "flex",
              gap: 10,
              alignItems: "flex-start",
              background: "var(--sc-surface-row, #0f111c)",
              border: "1px solid var(--sc-border, #1b2030)",
              borderRadius: 12,
              padding: "11px 13px",
            }}
          >
            <span style={{ color: "#2fe2a0", fontWeight: 800, fontSize: 15, lineHeight: 1.3 }}>•</span>
            <div style={{ fontSize: 12.5, lineHeight: 1.55, color: "var(--sc-text-dim, #9aa3b8)" }}>
              Pull a <b style={{ color: "#fff" }}>Common</b> → it&apos;s instantly sold back to CC and the{" "}
              <b style={{ color: "#fff" }}>USDC is credited to your wallet</b> within about a minute.
            </div>
          </div>
          <div
            style={{
              display: "flex",
              gap: 10,
              alignItems: "flex-start",
              background: "var(--sc-surface-row, #0f111c)",
              border: "1px solid var(--sc-border, #1b2030)",
              borderRadius: 12,
              padding: "11px 13px",
            }}
          >
            <span style={{ color: "#9aff00", fontWeight: 800, fontSize: 15, lineHeight: 1.3 }}>•</span>
            <div style={{ fontSize: 12.5, lineHeight: 1.55, color: "var(--sc-text-dim, #9aa3b8)" }}>
              Pull <b style={{ color: "#fff" }}>Uncommon or better</b> → the card is yours, kept in your vault.
            </div>
          </div>
        </div>

        <div style={{ display: "flex", gap: 10 }}>
          <button
            type="button"
            onClick={onCancel}
            style={{
              flex: "0 0 auto",
              padding: "12px 20px",
              borderRadius: 12,
              background: "transparent",
              border: "1px solid var(--sc-border-hi, #283150)",
              color: "var(--sc-text-dim, #9aa3b8)",
              fontWeight: 700,
              fontSize: 13.5,
              cursor: "pointer",
            }}
          >
            Cancel
          </button>
          <button className="sc-btn-primary" style={{ flex: 1 }} onClick={onConfirm}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              Turbo Open <UsdcLogo size={15} /> {usd(machine.priceUsd, 0)}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
