"use client";

// Holder Flywheel — every hour one $FLETCHER holder is picked for a free rip. This popup shows a
// live analog (seven-segment LED) countdown to the next drop plus the history of cards given away,
// fetched from the worker's /giveaways feed.

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { keccak256, toBytes } from "viem";

const ACCENT = "#9aff00";
const TX_BASE = "https://robinhoodchain.blockscout.com/tx/";
const BLOCK_BASE = "https://robinhoodchain.blockscout.com/block/";

/** Fairness proof shipped with every draw: winnerIndex = keccak256(blockHash|snapshotHash|round) mod eligible. */
type Proof = {
  round: number;
  blockNumber: number;
  blockHash: string;
  snapshotHash: string;
  eligible: number;
  winnerIndex: number;
};

type Drop = {
  at: number;
  winner: string;
  handle?: string;
  tokens: string; // display string, e.g. "28,107"
  card?: { name?: string; image?: string; rarity?: string; insuredUsd?: number };
  mirrorTokenId?: string;
  txHash?: string;
  state: string;
  proof?: Proof;
};

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const shortHash = (h: string) => `${h.slice(0, 10)}…${h.slice(-6)}`;

/** Recompute the whole draw in the browser from the published snapshot — publicly auditable. */
async function verifyProof(worker: string, drop: Drop): Promise<{ ok: boolean; detail: string; unavailable?: boolean }> {
  const p = drop.proof!;
  const r = await fetch(`${worker}/giveaways/snapshot/${p.round}`, { cache: "force-cache" });
  if (!r.ok) return { ok: false, unavailable: true, detail: "snapshot unavailable right now — try again shortly" };
  const snap = (await r.json()) as { holders?: { addr: string; bal: string }[] };
  const holders = snap.holders ?? [];
  if (holders.length !== p.eligible) return { ok: false, detail: `snapshot has ${holders.length} wallets, proof says ${p.eligible}` };
  const canonical = holders.map((h) => `${h.addr.toLowerCase()}:${h.bal}`).join(";");
  const snapshotHash = keccak256(toBytes(canonical));
  if (snapshotHash.toLowerCase() !== p.snapshotHash.toLowerCase()) return { ok: false, detail: "snapshot hash mismatch" };
  const digest = keccak256(toBytes(`${p.blockHash.toLowerCase()}|${snapshotHash}|${p.round}`));
  const idx = Number(BigInt(digest) % BigInt(holders.length));
  if (idx !== p.winnerIndex) return { ok: false, detail: `recomputed index ${idx} ≠ ${p.winnerIndex}` };
  const at = holders[idx]?.addr?.toLowerCase();
  if (at !== drop.winner.toLowerCase()) return { ok: false, detail: "winner is not at the drawn index" };
  return { ok: true, detail: `index ${idx} of ${holders.length} — checks out` };
}

/* ---- seven-segment LED digit (pure inline SVG, no deps) ---- */
const W = 8; // segment thickness
const hBar = (xL: number, xR: number, yC: number) =>
  `${xL},${yC} ${xL + W / 2},${yC - W / 2} ${xR - W / 2},${yC - W / 2} ${xR},${yC} ${xR - W / 2},${yC + W / 2} ${xL + W / 2},${yC + W / 2}`;
const vBar = (xC: number, yT: number, yB: number) =>
  `${xC},${yT} ${xC + W / 2},${yT + W / 2} ${xC + W / 2},${yB - W / 2} ${xC},${yB} ${xC - W / 2},${yB - W / 2} ${xC - W / 2},${yT + W / 2}`;
const SEGS: Record<string, string> = {
  a: hBar(10, 38, 8),
  g: hBar(10, 38, 44),
  d: hBar(10, 38, 80),
  f: vBar(8, 10, 42),
  b: vBar(40, 10, 42),
  e: vBar(8, 46, 78),
  c: vBar(40, 46, 78),
};
const LIT: Record<string, string> = {
  "0": "abcdef", "1": "bc", "2": "abgde", "3": "abgcd", "4": "fgbc",
  "5": "afgcd", "6": "afgcde", "7": "abc", "8": "abcdefg", "9": "abcdfg",
};
function SevenSeg({ ch }: { ch: string }) {
  const on = LIT[ch] ?? "";
  return (
    <svg viewBox="0 0 48 88" width="30" height="55" style={{ display: "block" }} aria-hidden="true">
      {Object.entries(SEGS).map(([k, pts]) => {
        const lit = on.includes(k);
        return (
          <polygon
            key={k}
            points={pts}
            fill={ACCENT}
            opacity={lit ? 1 : 0.07}
            style={lit ? { filter: `drop-shadow(0 0 5px ${ACCENT})` } : undefined}
          />
        );
      })}
    </svg>
  );
}
function Colon() {
  return (
    <div style={{ display: "flex", flexDirection: "column", justifyContent: "center", gap: 13, padding: "0 5px" }} aria-hidden="true">
      {[0, 1].map((i) => (
        <span key={i} style={{ width: 8, height: 8, borderRadius: 2, background: ACCENT, filter: `drop-shadow(0 0 5px ${ACCENT})`, animation: "fwblink 1.1s steps(1,end) infinite" }} />
      ))}
    </div>
  );
}

function msToNextHour(): number {
  const n = new Date();
  const nx = new Date(n);
  nx.setMinutes(60, 0, 0); // next top of the hour
  return Math.max(0, nx.getTime() - n.getTime());
}

export default function FlywheelModal({ onClose }: { onClose: () => void }) {
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [rows, setRows] = useState<Drop[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [rem, setRem] = useState(0);
  const [nextDropAt, setNextDropAt] = useState<number | null>(null);
  const [intervalMs, setIntervalMs] = useState<number | null>(null);
  const [openProof, setOpenProof] = useState<string | null>(null); // sagaId/at key of the expanded proof
  const [verdicts, setVerdicts] = useState<Record<string, { ok: boolean; detail: string; unavailable?: boolean } | "checking">>({});
  useEffect(() => setHost(document.body), []);

  const runVerify = (key: string, drop: Drop) => {
    const worker = process.env.NEXT_PUBLIC_WORKER_URL;
    if (!worker || !drop.proof) return;
    setVerdicts((v) => ({ ...v, [key]: "checking" }));
    verifyProof(worker, drop)
      .then((res) => setVerdicts((v) => ({ ...v, [key]: res })))
      .catch(() => setVerdicts((v) => ({ ...v, [key]: { ok: false, detail: "verification failed to run" } })));
  };

  // Live countdown to the REAL next drop (the worker's nextDropAt = last run + interval). Falls back
  // to the next wall-clock hour only until the schedule loads / when the flywheel isn't armed. Because
  // nextDropAt is server-truth and persists across deploys, the counter no longer resets on updates.
  useEffect(() => {
    const compute = () => (nextDropAt ? Math.max(0, nextDropAt - Date.now()) : msToNextHour());
    setRem(compute());
    const t = setInterval(() => setRem(compute()), 1000);
    return () => clearInterval(t);
  }, [nextDropAt]);

  useEffect(() => {
    const worker = process.env.NEXT_PUBLIC_WORKER_URL;
    if (!worker) {
      setErr("Flywheel feed unavailable right now.");
      return;
    }
    let alive = true;
    const load = () =>
      fetch(`${worker}/giveaways`, { cache: "no-store" })
        .then((r) => r.json())
        .then((j: { giveaways?: Drop[]; nextDropAt?: number | null; intervalMs?: number | null }) => {
          if (!alive) return;
          setRows((j.giveaways ?? []).filter((g) => g.card?.name)); // completed drops only
          setNextDropAt(typeof j.nextDropAt === "number" ? j.nextDropAt : null);
          setIntervalMs(typeof j.intervalMs === "number" ? j.intervalMs : null);
        })
        .catch(() => alive && setErr("Couldn't load the flywheel feed."));
    void load();
    const t = setInterval(load, 30000); // refresh so the counter rolls over after a drop
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  if (!host) return null;
  const totalSec = Math.max(0, Math.floor(rem / 1000));
  const hh = String(Math.floor(totalSec / 3600)).padStart(2, "0");
  const mm = String(Math.floor((totalSec % 3600) / 60)).padStart(2, "0");
  const ss = String(totalSec % 60).padStart(2, "0");
  // Cadence copy derived from the worker's interval, so it always matches GIVEAWAY_INTERVAL_MS.
  const cadenceHrs = Math.max(1, Math.round((intervalMs ?? 7_200_000) / 3_600_000));
  const cadence = cadenceHrs === 1 ? "every hour" : `every ${cadenceHrs} hours`;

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
        background: "rgba(2,3,8,0.78)",
        backdropFilter: "blur(6px)",
        WebkitBackdropFilter: "blur(6px)",
        padding: 20,
      }}
    >
      <style>{`@keyframes fwblink{0%,50%{opacity:1}51%,100%{opacity:.12}}@keyframes fwpulse{0%,100%{opacity:.55}50%{opacity:1}}`}</style>
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "100%",
          maxWidth: 560,
          maxHeight: "86vh",
          display: "flex",
          flexDirection: "column",
          background: "var(--sc-surface-solid, #0b0d14)",
          border: "1px solid var(--sc-border, #1b2030)",
          borderRadius: 18,
          padding: "20px 20px 16px",
          boxShadow: "0 26px 90px rgba(0,0,0,0.62)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
          <span
            style={{
              fontSize: 10,
              fontWeight: 800,
              letterSpacing: 1.6,
              textTransform: "uppercase",
              color: ACCENT,
              border: `1px solid rgba(154,255,0,0.38)`,
              borderRadius: 999,
              padding: "3px 11px",
            }}
          >
            Flywheel
          </span>
          <button onClick={onClose} aria-label="Close" style={{ color: "var(--sc-text-dim, #8b93a7)", fontSize: 16 }}>
            ✕
          </button>
        </div>

        {/* ---- analog countdown console ---- */}
        <div
          style={{
            position: "relative",
            overflow: "hidden",
            borderRadius: 14,
            border: "1px solid rgba(154,255,0,0.22)",
            background:
              "radial-gradient(120% 90% at 50% 0%, rgba(154,255,0,0.10), rgba(154,255,0,0) 60%), #05070a",
            padding: "18px 16px 16px",
            marginBottom: 16,
          }}
        >
          {/* techy grid + scanlines */}
          <div
            aria-hidden="true"
            style={{
              position: "absolute",
              inset: 0,
              backgroundImage:
                "linear-gradient(rgba(154,255,0,0.05) 1px, transparent 1px), linear-gradient(90deg, rgba(154,255,0,0.05) 1px, transparent 1px)",
              backgroundSize: "22px 22px",
              maskImage: "radial-gradient(120% 80% at 50% 20%, #000 40%, transparent 100%)",
              WebkitMaskImage: "radial-gradient(120% 80% at 50% 20%, #000 40%, transparent 100%)",
            }}
          />
          <div
            aria-hidden="true"
            style={{
              position: "absolute",
              inset: 0,
              backgroundImage: "repeating-linear-gradient(0deg, rgba(0,0,0,0.28) 0px, rgba(0,0,0,0.28) 1px, transparent 2px, transparent 4px)",
              pointerEvents: "none",
            }}
          />
          <div style={{ position: "relative", textAlign: "center" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 8, marginBottom: 12 }}>
              <span style={{ width: 7, height: 7, borderRadius: 999, background: ACCENT, boxShadow: `0 0 8px ${ACCENT}`, animation: "fwpulse 1.6s ease-in-out infinite" }} />
              <span style={{ fontSize: 10, fontWeight: 800, letterSpacing: 3, textTransform: "uppercase", color: "rgba(154,255,0,0.85)" }}>Next Drop</span>
            </div>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 2 }}>
              <SevenSeg ch={hh[0]} />
              <SevenSeg ch={hh[1]} />
              <Colon />
              <SevenSeg ch={mm[0]} />
              <SevenSeg ch={mm[1]} />
              <Colon />
              <SevenSeg ch={ss[0]} />
              <SevenSeg ch={ss[1]} />
            </div>
            <div style={{ display: "flex", justifyContent: "center", gap: 52, marginTop: 6, fontSize: 9, letterSpacing: 2, color: "rgba(154,255,0,0.45)", textTransform: "uppercase" }}>
              <span>Hr</span>
              <span>Min</span>
              <span>Sec</span>
            </div>
            <div style={{ marginTop: 12, fontSize: 12, color: "var(--sc-text-dim, #8b93a7)" }}>
              One $FLETCHER holder, picked {cadence}.
            </div>
          </div>
        </div>

        <p style={{ color: "var(--sc-text-dim, #8b93a7)", fontSize: 12.5, margin: "0 0 14px", lineHeight: 1.5 }}>
          Hold at least $50 of $FLETCHER and you&apos;re in the draw. Every card given away is on-chain and verifiable.
        </p>

        <div style={{ overflowY: "auto", display: "flex", flexDirection: "column", gap: 10 }}>
          {err && <div style={{ color: "#ff6b6b", fontSize: 13 }}>{err}</div>}
          {!err && rows === null && <div style={{ color: "var(--sc-text-dim, #8b93a7)", fontSize: 13 }}>Loading…</div>}
          {!err && rows?.length === 0 && (
            <div style={{ color: "var(--sc-text-dim, #8b93a7)", fontSize: 13 }}>No drops yet — the first one is coming. Hold $FLETCHER to be eligible.</div>
          )}
          {rows?.map((g) => {
            const key = String(g.txHash ?? g.at);
            const v = verdicts[key];
            const opened = openProof === key;
            return (
              <div
                key={key}
                style={{
                  background: "rgba(154,255,0,0.03)",
                  border: "1px solid var(--sc-border, #1b2030)",
                  borderRadius: 12,
                  padding: 12,
                }}
              >
                <div style={{ display: "flex", gap: 14, alignItems: "center" }}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  {g.card?.image ? (
                    <img src={g.card.image} alt="" width={54} height={76} style={{ borderRadius: 6, objectFit: "contain", flexShrink: 0, background: "#0d1206" }} />
                  ) : (
                    <div style={{ width: 54, height: 76, borderRadius: 6, background: "#0d1206", flexShrink: 0 }} />
                  )}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ color: "#fff", fontSize: 14, fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{g.card?.name}</div>
                    <div style={{ color: "var(--sc-text-dim, #8b93a7)", fontSize: 12, marginTop: 3 }}>
                      Won by {g.handle ? <span style={{ color: ACCENT }}>@{g.handle}</span> : short(g.winner)} · held <b style={{ color: "#cbd2e0" }}>{g.tokens}</b> $FLETCHER
                    </div>
                    <div style={{ display: "flex", gap: 12, marginTop: 4, fontSize: 12 }}>
                      {g.card?.insuredUsd ? <span style={{ color: ACCENT, fontWeight: 600 }}>~${Math.round(g.card.insuredUsd).toLocaleString()}</span> : null}
                      {g.txHash ? (
                        <a href={`${TX_BASE}${g.txHash}`} target="_blank" rel="noopener noreferrer" style={{ color: "var(--sc-text-dim, #8b93a7)", textDecoration: "underline" }}>
                          Robinhood tx ↗
                        </a>
                      ) : null}
                      {g.proof ? (
                        <button
                          onClick={() => setOpenProof(opened ? null : key)}
                          style={{ color: ACCENT, fontSize: 12, textDecoration: "underline", background: "none", border: "none", cursor: "pointer", padding: 0 }}
                        >
                          {opened ? "Hide proof" : "Proof"}
                        </button>
                      ) : null}
                    </div>
                  </div>
                </div>

                {opened && g.proof ? (
                  <div
                    style={{
                      marginTop: 10,
                      borderTop: "1px dashed rgba(154,255,0,0.18)",
                      paddingTop: 10,
                      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                      fontSize: 11,
                      lineHeight: 1.7,
                      color: "var(--sc-text-dim, #8b93a7)",
                      overflowWrap: "anywhere",
                    }}
                  >
                    <div style={{ color: "rgba(154,255,0,0.8)", letterSpacing: 1.4, fontSize: 10, textTransform: "uppercase", marginBottom: 4 }}>
                      Verifiable draw · round {g.proof.round}
                    </div>
                    <div>
                      winner = snapshot[ keccak256(block | snapshot | round) mod {g.proof.eligible} ] = <span style={{ color: "#cbd2e0" }}>index {g.proof.winnerIndex}</span>
                    </div>
                    <div>
                      block #{g.proof.blockNumber}{" "}
                      <a href={`${BLOCK_BASE}${g.proof.blockNumber}`} target="_blank" rel="noopener noreferrer" style={{ color: "inherit", textDecoration: "underline" }}>
                        {shortHash(g.proof.blockHash)} ↗
                      </a>
                    </div>
                    <div>
                      snapshot {shortHash(g.proof.snapshotHash)} ·{" "}
                      <a
                        href={`${process.env.NEXT_PUBLIC_WORKER_URL}/giveaways/snapshot/${g.proof.round}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        style={{ color: "inherit", textDecoration: "underline" }}
                      >
                        {g.proof.eligible} eligible wallets ↗
                      </a>
                    </div>
                    <div style={{ marginTop: 6 }}>
                      {v === "checking" ? (
                        <span>Recomputing in your browser…</span>
                      ) : v ? (
                        <span style={{ color: v.ok ? ACCENT : v.unavailable ? "var(--sc-text-dim, #8b93a7)" : "#ff6b6b", fontWeight: 600 }}>
                          {v.ok ? "✓ Verified" : v.unavailable ? "· Unverifiable" : "✗ Mismatch"} — {v.detail}
                        </span>
                      ) : (
                        <button
                          onClick={() => runVerify(key, g)}
                          style={{
                            color: "#0a0b09",
                            background: ACCENT,
                            border: "none",
                            borderRadius: 7,
                            padding: "5px 12px",
                            fontSize: 11,
                            fontWeight: 800,
                            letterSpacing: 0.6,
                            cursor: "pointer",
                          }}
                        >
                          VERIFY IN BROWSER
                        </button>
                      )}
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    </div>,
    host
  );
}
