"use client";

// PRIVATE support inbox — reads the worker's ticket store with the admin token (asked once,
// kept in sessionStorage). Not linked anywhere in the UI; the token is the gate, the URL is
// just a convenience.

import { useCallback, useEffect, useState } from "react";
import { ripLiveConfig } from "@/lib/rip-live";

type Ticket = {
  id: string;
  at: number;
  wallet?: string;
  contact?: string;
  category: string;
  message: string;
  status: "open" | "closed";
};

export default function TicketsPage() {
  const [token, setToken] = useState<string>("");
  const [entered, setEntered] = useState(false);
  const [tickets, setTickets] = useState<Ticket[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [showClosed, setShowClosed] = useState(false);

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
    const r = await fetch(`${cfg.workerUrl}/admin/tickets`, {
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
    const j = (await r.json()) as { tickets?: Ticket[] };
    setTickets(j.tickets ?? []);
  }, []);

  useEffect(() => {
    if (entered && token) void load(token);
  }, [entered, token, load]);

  const setStatus = async (id: string, status: "open" | "closed") => {
    const cfg = ripLiveConfig();
    if (!cfg) return;
    await fetch(`${cfg.workerUrl}/admin/ticket-status`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token, id, status }),
    });
    void load(token);
  };

  if (!entered) {
    return (
      <div className="sc-container" style={{ paddingTop: 60, maxWidth: 420 }}>
        <h2 style={{ marginBottom: 14 }}>Support inbox</h2>
        <input
          type="password"
          placeholder="Admin token"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          style={{
            width: "100%",
            background: "rgba(255,255,255,0.03)",
            border: "1px solid var(--sc-border-hi)",
            borderRadius: 12,
            padding: "12px 14px",
            color: "#fff",
            marginBottom: 10,
          }}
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
          Open inbox
        </button>
      </div>
    );
  }

  const shown = (tickets ?? []).filter((t) => (showClosed ? true : t.status === "open"));

  return (
    <div className="sc-container" style={{ paddingTop: 32, paddingBottom: 60, maxWidth: 860 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 20 }}>
        <h2 style={{ margin: 0 }}>Support inbox</h2>
        <span className="dim" style={{ fontSize: 13 }}>
          {tickets ? `${tickets.filter((t) => t.status === "open").length} open · ${tickets.length} total` : "loading…"}
        </span>
        <span style={{ flex: 1 }} />
        <label className="dim" style={{ fontSize: 13, display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
          <input type="checkbox" checked={showClosed} onChange={(e) => setShowClosed(e.target.checked)} /> show closed
        </label>
        <button className="sc-btn" onClick={() => void load(token)}>
          Refresh
        </button>
      </div>

      {shown.length === 0 && (
        <div className="sc-panel center dim" style={{ padding: "40px 20px" }}>
          No {showClosed ? "" : "open "}tickets — inbox zero. 🎉
        </div>
      )}

      {shown.map((t) => (
        <div
          key={t.id}
          style={{
            background: "var(--sc-surface-solid)",
            border: "1px solid var(--sc-border)",
            borderRadius: 14,
            padding: "16px 18px",
            marginBottom: 12,
            opacity: t.status === "closed" ? 0.55 : 1,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 8, flexWrap: "wrap" }}>
            <span
              style={{
                fontSize: 10,
                fontWeight: 800,
                letterSpacing: 1.2,
                textTransform: "uppercase",
                color: "var(--sc-red)",
                border: "1px solid rgba(198, 255, 58,0.35)",
                borderRadius: 999,
                padding: "2px 9px",
              }}
            >
              {t.category}
            </span>
            <span className="mono dim" style={{ fontSize: 12 }}>{t.id}</span>
            <span className="dim" style={{ fontSize: 12 }}>
              {new Date(t.at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
            </span>
            <span style={{ flex: 1 }} />
            <button className="sc-btn" style={{ padding: "5px 12px", fontSize: 12 }} onClick={() => void setStatus(t.id, t.status === "open" ? "closed" : "open")}>
              {t.status === "open" ? "Close" : "Reopen"}
            </button>
          </div>
          <p style={{ margin: "0 0 8px", fontSize: 14, lineHeight: 1.6, whiteSpace: "pre-wrap" }}>{t.message}</p>
          <div className="mono dim" style={{ fontSize: 12 }}>
            {t.wallet && <span>wallet {t.wallet} · </span>}
            {t.contact ? <span>contact: {t.contact}</span> : <span>no contact left</span>}
          </div>
        </div>
      ))}
    </div>
  );
}
