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
  fetchMachineStock,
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

  // STOCK CHECK per selected pack: regular stock → normal battle; no regular but turbo fills
  // → TURBO battle (pulls cash out, winner takes the pot in USDG); neither → block creation.
  // Cached per slug for the modal's lifetime; the worker re-validates at creation anyway.
  const [stock, setStock] = useState<Record<string, { regular: boolean; turbo: boolean }>>({});
  useEffect(() => {
    if (!showCreate || stock[slug]) return;
    const cfg = ripLiveConfig();
    if (!cfg) return;
    let dead = false;
    void fetchMachineStock(cfg.workerUrl, slug).then((s) => {
      if (!dead) setStock((m) => ({ ...m, [slug]: s }));
    });
    return () => {
      dead = true;
    };
  }, [showCreate, slug, stock]);
  const st = stock[slug];
  const turboOnly = !!st && !st.regular && st.turbo;
  const machineEmpty = !!st && !st.regular && !st.turbo;

  // The Create-battle dialog centres on the BATTLES SECTION (the main column), not the
  // viewport — measured live, so it's correct with or without the docked rail beside it.
  const [modalCx, setModalCx] = useState<number | null>(null);
  useEffect(() => {
    if (!showCreate) return;
    const measure = () => {
      const el = document.querySelector(".bt-lobby-main");
      if (!el) return setModalCx(null);
      const r = el.getBoundingClientRect();
      setModalCx(r.left + r.width / 2);
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [showCreate]);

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
    // full-bleed page: the main column holds the centered lobby; the PAST BATTLES rail is
    // DOCKED to the right edge and stretches top-to-bottom (same shape as the arena's
    // participants panel) — not a floating card.
    <div className="bt-lobby">
      <div className="bt-lobby-main">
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
            <div className="bt-grid">
              {live.map((r) => (
                <BattleCard key={r.id} r={r} />
              ))}
            </div>
          )}
        </div>
      </div>

      {/* PAST BATTLES — full-height rail docked right: every settled battle, its winner,
          and the pot they took. Sticky inner so the list stays put while the grid scrolls. */}
      <aside className="bt-hist">
        <div className="bt-hist-inner">
          <div className="bt-hist-head">Past battles</div>
          {done.length === 0 ? (
            <div className="dim" style={{ fontSize: 12.5, padding: "14px 2px" }}>
              No battles finished yet — the first winner lands here.
            </div>
          ) : (
            done.map((r) => <HistoryRow key={r.id} r={r} />)
          )}
        </div>
      </aside>

      {showCreate && (
        <div className="sc-sheet bt-create-overlay">
          <div
            style={{
              position: "absolute",
              left: modalCx ?? "50%",
              top: "50%",
              transform: "translate(-50%, -50%)",
              width: "min(432px, calc(100vw - 32px))",
              background: "var(--sc-surface-solid, #121522)",
              border: "1px solid var(--sc-border-hi)",
              borderRadius: 18,
              padding: "24px 24px 20px",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", marginBottom: 16 }}>
              <h3 style={{ margin: 0, fontSize: 17 }}>Create battle</h3>
              <span style={{ flex: 1 }} />
              <button className="sc-btn" style={{ padding: "4px 10px", fontSize: 12 }} onClick={() => setShowCreate(false)} disabled={busy}>
                ✕
              </button>
            </div>

            <span style={{ fontSize: 11.5, fontWeight: 700, letterSpacing: "0.06em", textTransform: "uppercase", color: "var(--sc-text-dim)", marginBottom: 6, display: "block" }}>Pack</span>
            <select className="bt-select" style={{ ...field, marginBottom: 14, color: "#9aff00", fontWeight: 600 }} value={slug} onChange={(e) => setSlug(e.target.value)} disabled={busy}>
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

            {/* TURBO notice — this pack has no regular stock, only the cash-out mode fills */}
            {turboOnly && (
              <div className="bt-turbo-note">
                <div className="bt-turbo-note-head">⚡ TURBO battle</div>
                This pack is out of regular stock — pulls cash out instantly at Collector Crypt’s
                buyback instead of delivering slabs. The winner takes the whole pot in USDG
                (any slab that still lands goes to the winner too).
              </div>
            )}
            {machineEmpty && (
              <div className="bt-turbo-note is-empty">
                This machine is completely empty right now — pick another pack or come back after
                restock.
              </div>
            )}
            {machine && !machineEmpty && (
              <p className="dim" style={{ fontSize: 12.5, lineHeight: 1.55, margin: "0 0 14px" }}>
                {seats} players × {usd(machine.priceUsd)} + a small bridge buffer each.{" "}
                {turboOnly ? `Winner takes the pot in USDG.` : `Winner takes all ${seats} cards.`}{" "}
                You’ll claim your own seat on the next screen.
              </p>
            )}
            {err && <p style={{ color: "var(--sc-red)", fontSize: 12.5, margin: "0 0 12px" }}>{err}</p>}

            <button className="sc-btn-primary" style={{ width: "100%" }} disabled={busy || !walletConnected || machineEmpty} onClick={create}>
              {busy ? "Creating…" : machineEmpty ? "Machine empty" : turboOnly ? "Create TURBO battle ⚡" : "Create battle"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function HistoryRow({ r }: { r: BattleLobbyRow }) {
  const art = packArt(r.machineSlug);
  const m = MACHINES.find((x) => x.slug === r.machineSlug);
  return (
    <Link href={`/battle/${r.id}`} style={{ textDecoration: "none", color: "inherit" }}>
      <div className="bt-hist-row">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img className="bt-hist-art" src={art.front} alt="" />
        <div className="bt-hist-info">
          <div className="bt-hist-name">{m?.name ?? r.machineSlug}</div>
          <div className="bt-hist-winner">🏆 {short(r.winnerWallet)}</div>
        </div>
        <div className="bt-hist-prize">
          {r.prizeUsd != null ? usd(r.prizeUsd) : "—"}
          <span>won</span>
        </div>
      </div>
    </Link>
  );
}

function BattleCard({ r }: { r: BattleLobbyRow }) {
  const art = packArt(r.machineSlug);
  const m = MACHINES.find((x) => x.slug === r.machineSlug);
  const open = r.status === "open";
  const settled = r.status === "settled";
  const badgeClass = open ? "bt-badge-open" : settled ? "bt-badge-done" : "bt-badge-live";
  const badgeText = open ? "open" : settled ? "finished" : "live";
  return (
    <Link href={`/battle/${r.id}`} style={{ textDecoration: "none", color: "inherit" }}>
      <div className="bt-card">
        {r.turbo && <span className="bt-card-turbo">⚡ Turbo</span>}
        <span className={`bt-card-badge ${badgeClass}`}>{badgeText}</span>
        <div className="bt-card-art">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={art.front} alt="" />
        </div>
        <div className="bt-card-name">{m?.name ?? r.machineSlug}</div>
        <div className="bt-card-sub">
          {usd(r.priceUsd)}/seat · {r.seatsClaimed}/{r.seatsTotal} seats
        </div>
        {settled && r.winnerWallet && <div className="bt-card-win">🏆 {short(r.winnerWallet)}</div>}
        <span className="sc-btn bt-card-cta">{open ? "Join" : "Watch"}</span>
      </div>
    </Link>
  );
}
