"use client";

// Support modal — files a ticket straight to the worker's durable store (no third-party
// helpdesk). The wallet is attached automatically when connected so the team can find the
// user's rips/sells; contact is free-form (email / telegram / discord).

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useScalpers } from "./providers";
import { ripLiveConfig } from "@/lib/rip-live";

const CATEGORIES = [
  ["rip", "Pack rip issue"],
  ["payment", "Payment / balance"],
  ["card", "My card / inventory"],
  ["listing", "Listing / marketplace"],
  ["other", "Something else"],
] as const;

export default function SupportModal({ onClose }: { onClose: () => void }) {
  const { user } = useScalpers();
  const [category, setCategory] = useState<string>("rip");
  const [contact, setContact] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [ticketId, setTicketId] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // PORTAL to <body>: the modal is mounted inside the nav, whose backdrop-filter makes it
  // the containing block for fixed descendants — without the portal the dialog pins to the
  // nav bar instead of centering in the viewport.
  const [host, setHost] = useState<HTMLElement | null>(null);
  useEffect(() => setHost(document.body), []);

  const submit = async () => {
    setErr(null);
    setBusy(true);
    try {
      const cfg = ripLiveConfig();
      if (!cfg) throw new Error("support is unavailable right now — try again in a minute");
      const r = await fetch(`${cfg.workerUrl}/support`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ wallet: user.address || undefined, contact, category, message }),
      });
      const j = (await r.json()) as { id?: string; error?: string };
      if (!r.ok) throw new Error(j.error ?? `couldn't file the ticket (${r.status})`);
      setTicketId(j.id ?? "filed");
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (!host) return null;
  return createPortal(
    <div
      className="sc-sheet"
      onClick={busy ? undefined : onClose}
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
          maxWidth: 460,
          background: "var(--sc-surface-solid, #121522)",
          border: "1px solid var(--sc-border, #1b2030)",
          borderRadius: 18,
          padding: "24px 24px 20px",
          boxShadow: "0 26px 90px rgba(0,0,0,0.62)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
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
            Support
          </span>
          <button onClick={onClose} aria-label="Close" style={{ color: "var(--sc-text-dim)", fontSize: 16 }}>
            ✕
          </button>
        </div>

        {ticketId ? (
          <>
            <h3 style={{ fontSize: 18, fontWeight: 800, color: "var(--sc-green, #2fe2a0)", margin: "0 0 9px" }}>
              Ticket filed — {ticketId}
            </h3>
            <p className="dim" style={{ fontSize: 13, lineHeight: 1.6, margin: "0 0 18px" }}>
              We have it{user.address ? " (your wallet is attached so we can find your activity)" : ""}. Keep the
              ticket id handy if you reach out again.
            </p>
            <button className="sc-btn-primary" style={{ width: "100%" }} onClick={onClose}>
              Done
            </button>
          </>
        ) : (
          <>
            <h3 style={{ fontSize: 18, fontWeight: 800, color: "#fff", margin: "0 0 12px" }}>What do you need help with?</h3>

            <div style={{ display: "flex", flexWrap: "wrap", gap: 7, marginBottom: 14 }}>
              {CATEGORIES.map(([key, label]) => (
                <button
                  key={key}
                  onClick={() => setCategory(key)}
                  style={{
                    padding: "7px 13px",
                    borderRadius: 999,
                    fontSize: 12.5,
                    fontWeight: 700,
                    border: `1px solid ${category === key ? "var(--sc-red, #c6ff3a)" : "var(--sc-border-hi, #283150)"}`,
                    background: category === key ? "rgba(198, 255, 58,0.12)" : "transparent",
                    color: category === key ? "#fff" : "var(--sc-text-dim)",
                  }}
                >
                  {label}
                </button>
              ))}
            </div>

            <textarea
              placeholder="Tell us what happened — the more detail, the faster we can fix it."
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              rows={5}
              maxLength={2000}
              style={{
                width: "100%",
                resize: "vertical",
                background: "rgba(255,255,255,0.03)",
                border: "1px solid var(--sc-border-hi, #283150)",
                borderRadius: 12,
                padding: "12px 14px",
                color: "#fff",
                fontSize: 13.5,
                lineHeight: 1.55,
                marginBottom: 10,
              }}
            />
            <input
              placeholder="How do we reach you? (email / telegram / discord — optional)"
              value={contact}
              onChange={(e) => setContact(e.target.value)}
              maxLength={200}
              style={{
                width: "100%",
                background: "rgba(255,255,255,0.03)",
                border: "1px solid var(--sc-border-hi, #283150)",
                borderRadius: 12,
                padding: "11px 14px",
                color: "#fff",
                fontSize: 13.5,
                marginBottom: 6,
              }}
            />
            <p className="dim" style={{ fontSize: 11.5, margin: "4px 0 14px" }}>
              {user.address
                ? `Your wallet (${user.address.slice(0, 6)}…${user.address.slice(-4)}) is attached automatically.`
                : "Connect your wallet before sending if your issue involves a rip, card, or payment."}
            </p>

            {err && (
              <p style={{ color: "var(--sc-red, #c6ff3a)", fontSize: 12.5, margin: "0 0 12px" }}>{err}</p>
            )}

            <button
              className="sc-btn-primary"
              style={{ width: "100%" }}
              disabled={busy || message.trim().length < 10}
              onClick={submit}
            >
              {busy ? "Sending…" : "Send to support"}
            </button>
          </>
        )}
      </div>
    </div>,
    host
  );
}
