"use client";

// PACK BATTLES lobby — the public list of open/running battles + battle creation.
// Highest-insured-value card takes every card. The arena itself is /battle/[id].

import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { useSignMessage } from "wagmi";
import { useScalpers } from "@/components/providers";
import { MACHINES, packArt, usd } from "@/lib/engine";
import {
  ripLiveConfig,
  fetchBattles,
  postBattleCreate,
  battleCreateMessage,
  type BattleLobbyRow,
} from "@/lib/rip-live";

const short = (a?: string) => (a && a.length > 9 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a ?? "—");

const field: React.CSSProperties = {
  width: "100%",
  background: "rgba(255,255,255,0.03)",
  border: "1px solid var(--sc-border-hi, #283150)",
  borderRadius: 12,
  padding: "11px 14px",
  color: "#fff",
  fontSize: 13.5,
};

export default function BattlesPage() {
  const router = useRouter();
  const { user, walletConnected } = useScalpers();
  const { signMessageAsync } = useSignMessage();

  const [rows, setRows] = useState<BattleLobbyRow[] | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [slug, setSlug] = useState(MACHINES[0]?.slug ?? "pokemon_25");
  const [seats, setSeats] = useState(2);
  const [visibility, setVisibility] = useState<"public" | "private">("public");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const machine = useMemo(() => MACHINES.find((m) => m.slug === slug), [slug]);

  // ripLiveConfig() returns a fresh object per call — resolve it INSIDE the effect/callback
  // (house style) or its identity churns the deps into a fetch-at-network-speed loop.
  const load = useCallback(async () => {
    const cfg = ripLiveConfig();
    if (!cfg) return;
    setRows(await fetchBattles(cfg.workerUrl));
  }, []);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, [load]);

  const create = useCallback(async () => {
    const cfg = ripLiveConfig();
    if (!cfg || !user.address) return;
    setBusy(true);
    setErr(null);
    try {
      const ts = Date.now();
      const sig = await signMessageAsync({ message: battleCreateMessage(slug, seats, ts) });
      const b = await postBattleCreate(cfg.workerUrl, {
        creator: user.address as `0x${string}`,
        machineSlug: slug,
        seatsTotal: seats,
        visibility,
        ts,
        sig,
      });
      router.push(`/battle/${b.id}`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }, [user.address, slug, seats, visibility, signMessageAsync, router]);

  const live = (rows ?? []).filter((r) => r.status !== "settled");
  const done = (rows ?? []).filter((r) => r.status === "settled");

  return (
    <div className="sc-container" style={{ paddingTop: 32, paddingBottom: 60, maxWidth: 900 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 6, flexWrap: "wrap" }}>
        <h2 style={{ margin: 0 }}>Battles</h2>
        <span style={{ flex: 1 }} />
        <button className="sc-btn-primary" style={{ padding: "9px 18px" }} disabled={!walletConnected} onClick={() => setShowCreate(true)}>
          Create battle
        </button>
      </div>
      <p className="dim" style={{ fontSize: 13.5, lineHeight: 1.6, margin: "0 0 24px" }}>
        Everyone rips the same pack — the highest-value card takes them all. Real graded slabs, decided by
        Collector Crypt’s own draw, never by us.
      </p>

      {!walletConnected && (
        <div className="sc-panel dim" style={{ padding: "14px 18px", marginBottom: 18, fontSize: 13 }}>
          Connect your wallet to create or join a battle. Anyone can watch.
        </div>
      )}

      {rows === null ? (
        <div className="sc-panel center dim" style={{ padding: "40px 20px" }}>Loading battles…</div>
      ) : live.length === 0 ? (
        <div className="sc-panel center dim" style={{ padding: "40px 20px" }}>
          No open battles right now — start one and share the link.
        </div>
      ) : (
        live.map((r) => <BattleRow key={r.id} r={r} />)
      )}

      {done.length > 0 && (
        <>
          <h3 style={{ margin: "28px 0 12px", fontSize: 15 }}>Recent results</h3>
          {done.map((r) => (
            <BattleRow key={r.id} r={r} />
          ))}
        </>
      )}

      {showCreate && (
        <div className="sc-sheet" style={{ position: "fixed", inset: 0, zIndex: 90, display: "flex", alignItems: "center", justifyContent: "center", background: "rgba(5,6,10,0.78)" }}>
          <div style={{ width: "min(432px, calc(100vw - 32px))", background: "var(--sc-surface-solid, #121522)", border: "1px solid var(--sc-border-hi)", borderRadius: 18, padding: "24px 24px 20px" }}>
            <div style={{ display: "flex", alignItems: "center", marginBottom: 16 }}>
              <h3 style={{ margin: 0, fontSize: 17 }}>Create battle</h3>
              <span style={{ flex: 1 }} />
              <button className="sc-btn" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => setShowCreate(false)} disabled={busy}>
                ✕
              </button>
            </div>

            <span style={{ fontSize: 11.5, fontWeight: 700, letterSpacing: "0.06em", textTransform: "uppercase", color: "var(--sc-text-dim)", marginBottom: 6, display: "block" }}>Pack</span>
            <select style={{ ...field, marginBottom: 14 }} value={slug} onChange={(e) => setSlug(e.target.value)} disabled={busy}>
              {MACHINES.map((m) => (
                <option key={m.slug} value={m.slug}>
                  {m.name} — {usd(m.priceUsd)}
                </option>
              ))}
            </select>

            <span style={{ fontSize: 11.5, fontWeight: 700, letterSpacing: "0.06em", textTransform: "uppercase", color: "var(--sc-text-dim)", marginBottom: 6, display: "block" }}>Players</span>
            <div style={{ display: "flex", gap: 8, marginBottom: 14 }}>
              {[2, 3, 4].map((n) => (
                <button
                  key={n}
                  className={seats === n ? "sc-btn-primary" : "sc-btn"}
                  style={{ flex: 1, padding: "10px 0" }}
                  onClick={() => setSeats(n)}
                  disabled={busy}
                >
                  {n}
                </button>
              ))}
            </div>

            <span style={{ fontSize: 11.5, fontWeight: 700, letterSpacing: "0.06em", textTransform: "uppercase", color: "var(--sc-text-dim)", marginBottom: 6, display: "block" }}>Visibility</span>
            <div style={{ display: "flex", gap: 8, marginBottom: 16 }}>
              <button className={visibility === "public" ? "sc-btn-primary" : "sc-btn"} style={{ flex: 1, padding: "10px 0" }} onClick={() => setVisibility("public")} disabled={busy}>
                Public
              </button>
              <button className={visibility === "private" ? "sc-btn-primary" : "sc-btn"} style={{ flex: 1, padding: "10px 0" }} onClick={() => setVisibility("private")} disabled={busy}>
                Private (link only)
              </button>
            </div>

            {machine && (
              <p className="dim" style={{ fontSize: 12.5, lineHeight: 1.55, margin: "0 0 14px" }}>
                {seats} players × {usd(machine.priceUsd)} + a small bridge buffer each. Winner takes all {seats} cards.
                You’ll claim your own seat on the next screen.
              </p>
            )}
            {err && <p style={{ color: "var(--sc-red)", fontSize: 12.5, margin: "0 0 12px" }}>{err}</p>}

            <button className="sc-btn-primary" style={{ width: "100%" }} disabled={busy || !walletConnected} onClick={create}>
              {busy ? "Creating…" : "Create battle"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function BattleRow({ r }: { r: BattleLobbyRow }) {
  const art = packArt(r.machineSlug);
  const m = MACHINES.find((x) => x.slug === r.machineSlug);
  const open = r.status === "open";
  return (
    <Link href={`/battle/${r.id}`} style={{ textDecoration: "none", color: "inherit" }}>
      <div
        className="sc-panel"
        style={{ display: "flex", alignItems: "center", gap: 16, padding: "12px 16px", marginBottom: 10, cursor: "pointer" }}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={art.front} alt="" style={{ width: 34, height: 58, objectFit: "contain", flex: "none" }} />
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontWeight: 700, fontSize: 14 }}>{m?.name ?? r.machineSlug}</div>
          <div className="dim" style={{ fontSize: 12.5 }}>
            {usd(r.priceUsd)}/seat · {r.seatsClaimed}/{r.seatsTotal} seats
            {r.status === "settled" && r.winnerWallet ? ` · won by ${short(r.winnerWallet)}` : ""}
          </div>
        </div>
        <span
          style={{
            fontSize: 10,
            fontWeight: 800,
            letterSpacing: 1.1,
            textTransform: "uppercase",
            color: open ? "#9aff00" : r.status === "settled" ? "#868c97" : "#38e0ff",
            border: `1px solid ${open ? "rgba(154,255,0,0.4)" : "rgba(134,140,151,0.4)"}`,
            borderRadius: 999,
            padding: "3px 10px",
            flex: "none",
          }}
        >
          {open ? "open" : r.status === "settled" ? "finished" : "live"}
        </span>
        <span className="sc-btn" style={{ padding: "7px 14px", fontSize: 12.5, flex: "none" }}>{open ? "Join" : "Watch"}</span>
      </div>
    </Link>
  );
}
