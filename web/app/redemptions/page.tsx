"use client";

// PRIVATE redemption queue — the same shape as /tickets (admin token, asked once, kept in
// sessionStorage; not linked anywhere; the token is the gate, the URL is a convenience).
//
// Separate from /tickets on purpose: these records carry a real name and home address plus a
// payment/shipping state machine, and neither belongs in the support inbox.
//
// The workflow this drives: a row reaches `escrowed` on its own (the user paid, the worker took
// the mirror). You then do the CC withdrawal by hand with the address below, paste the tracking
// ref, and mark it shipped. `manual_review` means money moved but the mirror did NOT — resolve
// that before shipping anything; the worker refuses to mark those shipped.

import { useCallback, useEffect, useState } from "react";
import { ripLiveConfig } from "@/lib/rip-live";

type Quote = {
  region: string;
  withdrawFeeUsd: number;
  shippingUsd: number;
  signatureUsd: number;
  insuranceUsd: number;
  totalUsd: number;
};
type Ship = {
  fullName: string; country: string; streetAddress: string; city: string; state: string;
  apartment?: string; zip?: string; phone?: string; email?: string;
};
type Redemption = {
  id: string;
  at: number;
  wallet: string;
  cardMint: string;
  mirrorTokenId: string;
  cardName: string;
  insuredUsd: number;
  quote: Quote;
  ship: Ship;
  sagaId: string;
  status: "awaiting_payment" | "paid" | "escrowed" | "shipped" | "cancelled" | "manual_review";
  paidAt?: number;
  escrowTx?: string;
  trackingRef?: string;
  note?: string;
};

const STATUS_COLOR: Record<Redemption["status"], string> = {
  awaiting_payment: "#868c97",
  paid: "#38e0ff",
  escrowed: "#9aff00",
  shipped: "#25c26e",
  cancelled: "#868c97",
  manual_review: "#ff5c5c",
};
const money = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export default function RedemptionsPage() {
  const [token, setToken] = useState("");
  const [entered, setEntered] = useState(false);
  const [rows, setRows] = useState<Redemption[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [showDone, setShowDone] = useState(false);
  const [tracking, setTracking] = useState<Record<string, string>>({});

  useEffect(() => {
    const t = sessionStorage.getItem("sc-admin-token");
    if (t) {
      setToken(t);
      setEntered(true);
    }
  }, []);

  const load = useCallback(async (tok: string) => {
    setErr(null);
    const cfg = ripLiveConfig();
    if (!cfg) {
      setErr("worker not configured");
      return;
    }
    const r = await fetch(`${cfg.workerUrl}/admin/redemptions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: tok }),
    });
    if (r.status === 401) {
      setErr("wrong token");
      setEntered(false);
      sessionStorage.removeItem("sc-admin-token");
      return;
    }
    const j = (await r.json()) as { redemptions?: Redemption[] };
    setRows(j.redemptions ?? []);
  }, []);

  useEffect(() => {
    if (entered && token) void load(token);
  }, [entered, token, load]);

  const setStatus = async (id: string, status: Redemption["status"], trackingRef?: string) => {
    const cfg = ripLiveConfig();
    if (!cfg) return;
    const r = await fetch(`${cfg.workerUrl}/admin/redemption-status`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token, id, status, trackingRef }),
    });
    if (!r.ok) {
      const j = (await r.json().catch(() => ({}))) as { error?: string };
      setErr(j.error ?? `couldn't update (${r.status})`);
      return;
    }
    setErr(null);
    void load(token);
  };

  if (!entered) {
    return (
      <div className="sc-container" style={{ paddingTop: 60, maxWidth: 420 }}>
        <h2 style={{ marginBottom: 14 }}>Redemption queue</h2>
        <input
          type="password"
          placeholder="Admin token"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          style={{ width: "100%", background: "rgba(255,255,255,0.03)", border: "1px solid var(--sc-border-hi)", borderRadius: 12, padding: "12px 14px", color: "#fff", marginBottom: 10 }}
        />
        {err && <p style={{ color: "var(--sc-red)", fontSize: 13, marginBottom: 10 }}>{err}</p>}
        <button
          className="sc-btn-primary"
          style={{ width: "100%" }}
          disabled={!token}
          onClick={() => {
            sessionStorage.setItem("sc-admin-token", token);
            setEntered(true);
          }}
        >
          Open queue
        </button>
      </div>
    );
  }

  const DONE: Redemption["status"][] = ["shipped", "cancelled"];
  const shown = (rows ?? []).filter((r) => (showDone ? true : !DONE.includes(r.status)));
  const needsAction = (rows ?? []).filter((r) => r.status === "escrowed" || r.status === "manual_review").length;

  return (
    <div className="sc-container" style={{ paddingTop: 32, paddingBottom: 60, maxWidth: 900 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 20, flexWrap: "wrap" }}>
        <h2 style={{ margin: 0 }}>Redemption queue</h2>
        <span className="dim" style={{ fontSize: 13 }}>
          {rows ? `${needsAction} needing action · ${rows.length} total` : "loading…"}
        </span>
        <span style={{ flex: 1 }} />
        <label className="dim" style={{ fontSize: 13, display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
          <input type="checkbox" checked={showDone} onChange={(e) => setShowDone(e.target.checked)} /> show shipped/cancelled
        </label>
        <button className="sc-btn" onClick={() => void load(token)}>Refresh</button>
      </div>

      {err && <p style={{ color: "var(--sc-red)", fontSize: 13, marginBottom: 12 }}>{err}</p>}

      {shown.length === 0 && (
        <div className="sc-panel center dim" style={{ padding: "40px 20px" }}>
          Nothing waiting to ship. 📦
        </div>
      )}

      {shown.map((r) => (
        <div
          key={r.id}
          style={{
            background: "var(--sc-surface-solid)",
            border: `1px solid ${r.status === "manual_review" ? "rgba(255,92,92,0.5)" : "var(--sc-border)"}`,
            borderRadius: 14,
            padding: "16px 18px",
            marginBottom: 12,
            opacity: DONE.includes(r.status) ? 0.55 : 1,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10, flexWrap: "wrap" }}>
            <span style={{ fontSize: 10, fontWeight: 800, letterSpacing: 1.2, textTransform: "uppercase", color: STATUS_COLOR[r.status], border: `1px solid ${STATUS_COLOR[r.status]}55`, borderRadius: 999, padding: "2px 9px" }}>
              {r.status.replace("_", " ")}
            </span>
            <span className="mono dim" style={{ fontSize: 12 }}>{r.id}</span>
            <span className="dim" style={{ fontSize: 12 }}>
              {new Date(r.at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
            </span>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 18 }}>
            <div>
              <div style={{ fontWeight: 700, fontSize: 14.5, marginBottom: 2 }}>{r.cardName}</div>
              <div className="dim" style={{ fontSize: 12.5, marginBottom: 10 }}>insured ${money(r.insuredUsd)} · mirror #{r.mirrorTokenId}</div>
              <div className="mono dim" style={{ fontSize: 11.5, lineHeight: 1.7, wordBreak: "break-all" }}>
                <div>wallet {r.wallet}</div>
                <div>mint {r.cardMint}</div>
                {r.escrowTx && <div>escrow {r.escrowTx.slice(0, 18)}…</div>}
              </div>
            </div>

            {/* The whole reason this page exists: the address to put on the parcel. */}
            <div>
              <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: "0.06em", textTransform: "uppercase", color: "var(--sc-text-dim)", marginBottom: 6 }}>
                Ship to · {r.quote.region}
              </div>
              <div style={{ fontSize: 13, lineHeight: 1.65 }}>
                <div style={{ fontWeight: 600 }}>{r.ship.fullName}</div>
                <div className="dim">
                  {r.ship.streetAddress}{r.ship.apartment ? `, ${r.ship.apartment}` : ""}<br />
                  {r.ship.city}, {r.ship.state} {r.ship.zip ?? ""}<br />
                  {r.ship.country}
                </div>
                {(r.ship.phone || r.ship.email) && (
                  <div className="dim" style={{ fontSize: 12, marginTop: 4 }}>
                    {r.ship.phone}{r.ship.phone && r.ship.email ? " · " : ""}{r.ship.email}
                  </div>
                )}
              </div>
              <div className="dim" style={{ fontSize: 12, marginTop: 10 }}>
                paid ${money(r.quote.totalUsd)} — CC withdraw ${money(r.quote.withdrawFeeUsd)} + ship ${money(r.quote.shippingUsd)}
                {r.quote.signatureUsd ? ` + sig $${money(r.quote.signatureUsd)}` : ""}
                {r.quote.insuranceUsd ? ` + ins $${money(r.quote.insuranceUsd)}` : ""}
              </div>
            </div>
          </div>

          {r.note && (
            <p style={{ margin: "12px 0 0", fontSize: 12.5, color: "var(--sc-red)", lineHeight: 1.5 }}>{r.note}</p>
          )}

          {r.status === "escrowed" && (
            <div style={{ display: "flex", gap: 8, marginTop: 14, flexWrap: "wrap" }}>
              <input
                placeholder="Tracking reference"
                value={tracking[r.id] ?? ""}
                onChange={(e) => setTracking((t) => ({ ...t, [r.id]: e.target.value }))}
                style={{ flex: 1, minWidth: 180, background: "rgba(255,255,255,0.03)", border: "1px solid var(--sc-border-hi)", borderRadius: 10, padding: "8px 12px", color: "#fff", fontSize: 12.5 }}
              />
              <button className="sc-btn-primary" style={{ padding: "8px 14px", fontSize: 12.5 }} onClick={() => void setStatus(r.id, "shipped", tracking[r.id])}>
                Mark shipped
              </button>
              <button className="sc-btn" style={{ padding: "8px 14px", fontSize: 12.5 }} onClick={() => void setStatus(r.id, "manual_review")}>
                Flag
              </button>
            </div>
          )}
          {r.status === "awaiting_payment" && (
            <div style={{ display: "flex", gap: 8, marginTop: 14 }}>
              <button className="sc-btn" style={{ padding: "8px 14px", fontSize: 12.5 }} onClick={() => void setStatus(r.id, "cancelled")}>
                Cancel (unpaid)
              </button>
            </div>
          )}
          {r.status === "manual_review" && (
            <p className="dim" style={{ margin: "12px 0 0", fontSize: 12.5, lineHeight: 1.5 }}>
              Money moved but the mirror didn’t — resolve before shipping. Retry the escrow or refund the
              wallet above; the worker will refuse to mark this shipped.
            </p>
          )}
          {r.status === "shipped" && r.trackingRef && (
            <p className="mono dim" style={{ margin: "12px 0 0", fontSize: 12 }}>tracking: {r.trackingRef}</p>
          )}
        </div>
      ))}
    </div>
  );
}
