"use client";

// HOLDERS — the public feed of every wallet holding SLABS on FLETCHER (never token
// balances). Biggest bags first, straight from the worker's on-chain mirror scan.
// The search box resolves a 0x wallet or an @handle to that user's profile.

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { ripLiveConfig, fetchHolders, type HolderRow } from "@/lib/rip-live";
import { usd } from "@/lib/engine";

const short = (a: string) => (a.length > 9 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
const walletHue = (w: string) => {
  let h = 0;
  for (let i = 2; i < w.length; i++) h = (h * 31 + w.charCodeAt(i)) % 360;
  return h;
};

export default function HoldersPage() {
  const router = useRouter();
  const [rows, setRows] = useState<HolderRow[] | null>(null);
  const [q, setQ] = useState("");

  useEffect(() => {
    const cfg = ripLiveConfig();
    if (!cfg) {
      setRows([]);
      return;
    }
    let dead = false;
    const load = async () => {
      const h = await fetchHolders(cfg.workerUrl);
      if (!dead) setRows(h);
    };
    void load();
    const t = setInterval(() => void load(), 60_000);
    return () => {
      dead = true;
      clearInterval(t);
    };
  }, []);

  const totals = useMemo(() => {
    if (!rows?.length) return null;
    return {
      holders: rows.length,
      slabs: rows.reduce((s, r) => s + r.slabs, 0),
      valueUsd: rows.reduce((s, r) => s + r.valueUsd, 0),
    };
  }, [rows]);

  const search = () => {
    const query = q.trim();
    if (!query) return;
    router.push(`/profile/${encodeURIComponent(query)}`);
  };

  return (
    <div className="sc-container hd-page">
      <div className="hd-head">
        <div>
          <h1 className="hd-title">Holders</h1>
          <p className="hd-sub">
            Every wallet holding slabs on FLETCHER
            {totals ? ` — ${totals.holders} holders · ${totals.slabs} slabs · ${usd(totals.valueUsd)}` : ""}
          </p>
        </div>
        <div className="hd-search">
          <input
            value={q}
            placeholder="0x wallet or @handle"
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") search();
            }}
          />
          <button className="sc-btn-primary" onClick={search} disabled={!q.trim()}>
            Search
          </button>
        </div>
      </div>

      {rows === null && <p className="dim" style={{ padding: "28px 0" }}>Loading holders…</p>}
      {rows !== null && rows.length === 0 && <p className="dim" style={{ padding: "28px 0" }}>No holders yet.</p>}

      {rows !== null && rows.length > 0 && (
        <div className="hd-list">
          {rows.map((r, i) => (
            <button key={r.wallet} className="hd-row" onClick={() => router.push(`/profile/${r.handle ?? r.wallet}`)}>
              <span className="hd-rank">#{i + 1}</span>
              {r.avatar || r.handle ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={r.avatar ?? `https://unavatar.io/x/${r.handle}?fallback=false`}
                  alt=""
                  className="hd-avatar"
                  onError={(e) => {
                    (e.target as HTMLImageElement).style.visibility = "hidden";
                  }}
                />
              ) : (
                // eslint-disable-next-line @next/next/no-img-element
                <img src="/default-pfp.jpg" alt="" className="hd-avatar" />
              )}
              <span className="hd-who">
                {r.name ? (
                  <span className="hd-handle">{r.name}</span>
                ) : r.handle ? (
                  <span className="hd-handle">@{r.handle}</span>
                ) : (
                  <span className="hd-wallet">{short(r.wallet)}</span>
                )}
                {(r.name || r.handle) && (
                  <span className="hd-wallet hd-wallet-sub">
                    {r.name && r.handle ? `@${r.handle} · ` : ""}
                    {short(r.wallet)}
                  </span>
                )}
              </span>
              <span className="hd-slabs">
                {r.slabs} slab{r.slabs === 1 ? "" : "s"}
              </span>
              <span className="hd-value">{usd(r.valueUsd)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
