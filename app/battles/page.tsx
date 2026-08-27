"use client";

// PACK BATTLES hub — community chat on the left, the battle list centre stage as full
// rows (mode, seats, pack art, cost, JOIN), Live/Past as tabs. The arena is /battle/[id].
// Highest-insured-value card takes every card; TURBO battles pay the pot in USDG.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { useSignMessage } from "wagmi";
import { useScalpers } from "@/components/providers";
import HubParticles from "@/components/HubParticles";
import { MACHINES, packArt, packFeeUsd, usd } from "@/lib/engine";
import {
  ripLiveConfig,
  fetchBattles,
  fetchMachineStock,
  postBattleCreate,
  battleCreateMessage,
  fetchChat,
  postChat,
  type BattleLobbyRow,
  type ChatMsg,
} from "@/lib/rip-live";

const short = (a?: string) => (a && a.length > 9 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a ?? "—");

/** Deterministic handle colour per wallet — same wallet, same colour, every visit. */
const walletHue = (w: string) => {
  let h = 0;
  for (let i = 2; i < w.length; i++) h = (h * 31 + w.charCodeAt(i)) % 360;
  return h;
};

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
  // filter bar: SCOPE (all / ready-to-join / recent) + MODE (any / 1v1 / 3-way / 4-way)
  const [scope, setScope] = useState<"all" | "join" | "recent">("all");
  const [seatFilter, setSeatFilter] = useState<0 | 2 | 3 | 4>(0);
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
  // viewport — measured live, so it's correct with or without the chat rail beside it.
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
  const joinable = live.filter((r) => r.status === "open" && r.seatsClaimed < r.seatsTotal);
  let shown = scope === "all" ? live : scope === "join" ? joinable : done;
  if (seatFilter) shown = shown.filter((r) => r.seatsTotal === seatFilter);

  return (
    <div className="bt-hub">
      {/* floating green orbs over the city, behind everything interactive */}
      <HubParticles />

      {/* LIVE DROPS — full-bleed ticker, edge to edge, right under the nav */}
      <LiveDrops />

      <div className="bt-lobby">
        {/* COMMUNITY CHAT — the hub's left rail */}
        <ChatRail />

      <div className="bt-lobby-main">
        {/* full-width column: from the chat rail's edge to the right side of the screen */}
        <div style={{ padding: "28px 28px 60px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 6, flexWrap: "wrap" }}>
            <h2 style={{ margin: 0 }}>Battles</h2>
          </div>
          <p className="dim" style={{ fontSize: 13.5, lineHeight: 1.6, margin: "0 0 20px" }}>
            Everyone rips the same pack — the highest-value card takes them all. Real graded slabs, decided by
            Collector Crypt’s own draw, never by us.
          </p>

          {!walletConnected && (
            <div className="sc-panel dim" style={{ padding: "14px 18px", marginBottom: 18, fontSize: 13 }}>
              Connect your wallet to create or join a battle. Anyone can watch.
            </div>
          )}

          {/* QUICK BATTLE — preset launchers straight into the create modal */}
          <div className="bt-quick-head">
            <span className="bt-quick-kicker">Quick battle</span>
            <button className="sc-btn-primary" style={{ padding: "8px 16px", fontSize: 12.5 }} disabled={!walletConnected} onClick={() => setShowCreate(true)}>
              + Create battle
            </button>
          </div>
          <div className="bt-quick-grid">
            {(
              [
                { label: "1V1", sub: "Head-to-head", n: 2, packs: 2 },
                { label: "3-WAY", sub: "Triple stake", n: 3, packs: 3 },
                { label: "4-WAY", sub: "Full table", n: 4, packs: 4 },
                { label: "GRAIL", sub: "High stakes", n: 2, packs: 1, slug: "pokemon_1000" },
              ] as { label: string; sub: string; n: 2 | 3 | 4; packs: number; slug?: string }[]
            ).map((q) => (
              <button
                key={q.label}
                className="bt-quick-card"
                onClick={() => {
                  setSeats(q.n);
                  if (q.slug) setSlug(q.slug);
                  setShowCreate(true);
                }}
              >
                <span className="bt-quick-icons">
                  {Array.from({ length: q.packs }).map((_, i) => (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      key={i}
                      src={q.slug ? packArt(q.slug).front : "/pack-starter-front.png"}
                      alt=""
                      style={{ transform: `rotate(${(i - (q.packs - 1) / 2) * 14}deg)` }}
                    />
                  ))}
                </span>
                <span className="bt-quick-title">{q.label}</span>
                <span className="bt-quick-sub">{q.sub}</span>
              </button>
            ))}
          </div>

          {/* the filter bar: scope group (all / ready to join / recent) + mode group */}
          <div className="bt-bar">
            <div className="bt-bar-group">
              <button className={scope === "all" ? "is-on" : ""} onClick={() => setScope("all")}>
                ⚔ All battles
              </button>
              <button className={scope === "join" ? "is-on" : ""} onClick={() => setScope("join")}>
                + Ready to join{joinable.length > 0 && <span className="bt-tab-n">{joinable.length}</span>}
              </button>
              <button className={scope === "recent" ? "is-on" : ""} onClick={() => setScope("recent")}>
                Recent
              </button>
            </div>
            <div className="bt-bar-group">
              {([0, 2, 3, 4] as const).map((n) => (
                <button key={n} className={seatFilter === n ? "is-on" : ""} onClick={() => setSeatFilter(n)}>
                  {n === 0 ? "Any" : n === 2 ? "1v1" : `${n}-way`}
                </button>
              ))}
            </div>
          </div>

          {/* section head over the list */}
          <div className="bt-list-head">
            <span className="bt-list-title">
              {scope === "recent" ? "Recent battles" : "Live battles"}
              <span className="bt-tab-n">{shown.length}</span>
            </span>
            <span className="bt-list-rt">● Real-time</span>
          </div>

          {rows === null ? (
            <div className="sc-panel center dim" style={{ padding: "40px 20px" }}>Loading battles…</div>
          ) : shown.length === 0 ? (
            <div className="sc-panel center dim" style={{ padding: "40px 20px" }}>
              {scope === "recent"
                ? "No battles finished yet — the first winner lands here."
                : seatFilter
                  ? "No battles in this mode right now — try Any, or start one."
                  : "No open battles right now — start one and share the link."}
            </div>
          ) : (
            shown.map((r) => <BattleRow key={r.id} r={r} />)
          )}
        </div>
      </div>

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
    </div>
  );
}

type Drop = { name: string; image?: string; valueUsd: number; at: number };
const ago = (at: number) => {
  const m = Math.max(1, Math.round((Date.now() - at) / 60000));
  return m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
};

/** LIVE DROPS — the newest real pulls, ticking across the top of the hub. */
function LiveDrops() {
  const [drops, setDrops] = useState<Drop[]>([]);
  useEffect(() => {
    const cfg = ripLiveConfig();
    if (!cfg) return;
    let dead = false;
    const loadDrops = async () => {
      try {
        const r = await fetch(`${cfg.workerUrl}/recent-openings`, { cache: "no-store" });
        const d = (await r.json()) as { openings?: Drop[] };
        if (!dead) setDrops((d.openings ?? []).filter((x) => x.name && x.valueUsd > 0).slice(0, 20));
      } catch {
        /* the strip just keeps its last state */
      }
    };
    void loadDrops();
    const t = setInterval(() => void loadDrops(), 30000);
    return () => {
      dead = true;
      clearInterval(t);
    };
  }, []);
  if (drops.length === 0) return null;
  const ten = drops.slice(0, 10);
  // PERFECT LOOP: each half must be WIDER than any screen or -50% leaves a gap — repeat
  // the set until a half carries at least 24 chips (~5500px), always a whole number of
  // sets so the seam lands chip-on-chip.
  const seq = Array.from({ length: Math.max(1, Math.ceil(24 / ten.length)) }).flatMap(() => ten);
  const half = (suffix: string) => (
    <div className="bt-drops-half" key={suffix}>
      {seq.map((d, i) => (
        <div key={`${suffix}-${d.at}-${i}`} className="bt-drop">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {d.image && <img src={d.image} alt="" />}
          <div className="bt-drop-info">
            <div className="bt-drop-name">{d.name}</div>
            <div className="bt-drop-ago">{ago(d.at)}</div>
          </div>
          <span className="bt-drop-usd">${Math.round(d.valueUsd)}</span>
        </div>
      ))}
    </div>
  );
  return (
    <div className="bt-drops">
      <span className="bt-drops-label">● Live drops</span>
      {/* CAROUSEL: the track is the last 10 pulls duplicated once, sliding forever —
          a seamless marquee (pause on hover to read/click) */}
      <div className="bt-drops-track">
        <div className="bt-drops-marquee">
          {half("a")}
          {half("b")}
        </div>
      </div>
    </div>
  );
}

/** One battle as a full-width ROW: mode + status, seat circles, pack art, cost, JOIN. */
function BattleRow({ r }: { r: BattleLobbyRow }) {
  const art = packArt(r.machineSlug);
  const m = MACHINES.find((x) => x.slug === r.machineSlug);
  const open = r.status === "open";
  const settled = r.status === "settled";
  const mode = r.seatsTotal === 2 ? "1V1" : `${r.seatsTotal}-WAY`;
  return (
    <Link href={`/battle/${r.id}`} style={{ textDecoration: "none", color: "inherit" }}>
      <div className={`bt-row${settled ? " is-done" : ""}`}>
        <div className="bt-row-left">
          <div className="bt-row-mode">
            <span className="bt-row-modechip">{mode}</span>
            {r.turbo && <span className="bt-row-turbo">⚡ Turbo</span>}
            {open ? (
              <span className="bt-row-status is-wait">Waiting {r.seatsClaimed}/{r.seatsTotal}</span>
            ) : settled ? (
              <span className="bt-row-status is-fin">Finished</span>
            ) : (
              <span className="bt-row-status is-live">LIVE</span>
            )}
            {(r.creatorHandle || r.creator) && (
              <span className="bt-row-by">
                by{" "}
                {r.creatorHandle ? (
                  // NOT an <a>: the whole row is already a Link, and anchors can't nest.
                  // A role="link" span opens the profile and stops the row navigation.
                  <span
                    className="bt-chat-xlink bt-row-by-x"
                    role="link"
                    tabIndex={0}
                    title={`@${r.creatorHandle} on X`}
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      window.open(`https://x.com/${r.creatorHandle}`, "_blank", "noopener,noreferrer");
                    }}
                    onAuxClick={(e) => {
                      // middle-click fires auxclick, not click — without this it would
                      // fall through to the row's Link and open the BATTLE instead
                      if (e.button !== 1) return;
                      e.preventDefault();
                      e.stopPropagation();
                      window.open(`https://x.com/${r.creatorHandle}`, "_blank", "noopener,noreferrer");
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        e.stopPropagation();
                        window.open(`https://x.com/${r.creatorHandle}`, "_blank", "noopener,noreferrer");
                      }
                    }}
                  >
                    @{r.creatorHandle}
                  </span>
                ) : (
                  short(r.creator)
                )}
              </span>
            )}
          </div>
          <div className="bt-row-seats">
            {Array.from({ length: r.seatsTotal }).map((_, i) => (
              <span key={i} style={{ display: "contents" }}>
                {i > 0 && <span className="bt-row-vs">vs</span>}
                <span className={`bt-row-seat${i < r.seatsClaimed ? " is-filled" : ""}`}>{i < r.seatsClaimed ? "F" : "?"}</span>
              </span>
            ))}
          </div>
          <div className="bt-row-name">{m?.name ?? r.machineSlug}</div>
          <div className="bt-row-sub">
            {settled && r.winnerWallet
              ? `🏆 ${short(r.winnerWallet)}${r.prizeUsd != null ? ` · ${usd(r.prizeUsd)} won` : ""}`
              : r.turbo
                ? "Winner takes the pot in USDG"
                : "Winner takes all the slabs"}
          </div>
        </div>
        <div className="bt-row-art">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={art.front} alt="" />
        </div>
        <div className="bt-row-right">
          <div className="bt-row-cost">
            <span>Cost</span>
            {/* r.priceUsd is CC's raw price from the worker — show the sticker the seat actually costs */}
            {usd(r.priceUsd + packFeeUsd(r.machineSlug))}
          </div>
          <span className={`bt-row-join${open ? "" : " is-watch"}`}>{open ? "JOIN" : "Watch"}</span>
        </div>
      </div>
    </Link>
  );
}

type PullEvt = { who?: string; name: string; image?: string; valueUsd: number; packUsd?: number; at: number };

/** The community chat rail — a real FEED: wallet-gated messages interleaved with the
 *  app's live PACK PULLS (special cards, sorted into the stream by time). Reading is
 *  public; posting needs only a CONNECTED wallet (no signature, by product decision) —
 *  X-linked wallets show as their @handle. */
function ChatRail() {
  const { user, walletConnected } = useScalpers();
  const [msgs, setMsgs] = useState<ChatMsg[]>([]);
  const [pulls, setPulls] = useState<PullEvt[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true); // pinned to the bottom unless the user scrolled up

  // polling is the FALLBACK — the WebSocket below delivers messages instantly
  useEffect(() => {
    const cfg = ripLiveConfig();
    if (!cfg) return;
    let dead = false;
    const loadMsgs = async () => {
      const m = await fetchChat(cfg.workerUrl);
      if (!dead) setMsgs(m);
    };
    void loadMsgs();
    const t = setInterval(() => void loadMsgs(), 10000);
    return () => {
      dead = true;
      clearInterval(t);
    };
  }, []);

  // live PULLS into the feed — the whole app's rips (WS pushes them instantly; this poll
  // backfills history + covers reconnect gaps)
  useEffect(() => {
    const cfg = ripLiveConfig();
    if (!cfg) return;
    let dead = false;
    const loadPulls = async () => {
      try {
        const r = await fetch(`${cfg.workerUrl}/recent-openings`, { cache: "no-store" });
        const d = (await r.json()) as { openings?: PullEvt[] };
        if (!dead) setPulls((d.openings ?? []).filter((x) => x.name && x.valueUsd > 0).slice(0, 12));
      } catch {
        /* keep the last set */
      }
    };
    void loadPulls();
    const t = setInterval(() => void loadPulls(), 30000);
    return () => {
      dead = true;
      clearInterval(t);
    };
  }, []);

  // REALTIME: one WebSocket to the worker's /ws feed — chat + pulls land the instant they
  // happen. Reconnects with backoff, gives up after a few tries (polling still covers us —
  // e.g. the local demo worker has no WS at all).
  useEffect(() => {
    const cfg = ripLiveConfig();
    if (!cfg) return;
    let ws: WebSocket | null = null;
    let dead = false;
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const connect = () => {
      if (dead || attempts > 5) return;
      attempts += 1;
      try {
        ws = new WebSocket(`${cfg.workerUrl.replace(/^http/, "ws")}/ws`);
      } catch {
        return;
      }
      ws.onopen = () => {
        attempts = 0;
      };
      ws.onmessage = (ev) => {
        try {
          const d = JSON.parse(String(ev.data)) as { type?: string; msg?: ChatMsg; pull?: PullEvt };
          if (d.type === "chat" && d.msg) {
            const m = d.msg;
            setMsgs((cur) => (cur.some((x) => x.at === m.at && x.wallet === m.wallet && x.text === m.text) ? cur : [...cur, m].slice(-150)));
          }
          if (d.type === "pull" && d.pull?.name) {
            const p = d.pull;
            setPulls((cur) => (cur.some((x) => x.at === p.at && x.name === p.name) ? cur : [p, ...cur].slice(0, 12)));
          }
        } catch {
          /* not our frame */
        }
      };
      ws.onclose = () => {
        if (!dead) timer = setTimeout(connect, Math.min(15000, 1000 * 2 ** attempts));
      };
      ws.onerror = () => {};
    };
    connect();
    return () => {
      dead = true;
      if (timer) clearTimeout(timer);
      try {
        ws?.close();
      } catch {
        /* already gone */
      }
    };
  }, []);

  // ONE stream, time-ordered: plain messages + pack-pull cards
  const feed = useMemo(() => {
    const items: ({ kind: "msg"; at: number; m: ChatMsg } | { kind: "pull"; at: number; p: PullEvt })[] = [
      ...msgs.map((m) => ({ kind: "msg" as const, at: m.at, m })),
      ...pulls.map((p) => ({ kind: "pull" as const, at: p.at, p })),
    ];
    items.sort((a, b) => a.at - b.at);
    return items.slice(-80);
  }, [msgs, pulls]);

  useEffect(() => {
    const el = listRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [feed]);

  const send = useCallback(async () => {
    const cfg = ripLiveConfig();
    const t = text.trim();
    if (!cfg || !t || !user.address) return;
    setBusy(true);
    setErr(null);
    try {
      // connected wallet = identity (no signature, by product decision)
      const r = await postChat(cfg.workerUrl, user.address, t);
      if (!r.ok) throw new Error(r.error);
      setText("");
      stick.current = true;
      setMsgs(await fetchChat(cfg.workerUrl));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [text, user.address]);

  return (
    <aside className="bt-chat">
      {/* looping brand clip over the chat — a webm loop (gif behavior, a fraction of the size) */}
      <video className="bt-chat-banner" src="/chat-banner.webm" poster="/chat-banner.jpg" autoPlay loop muted playsInline />
      <div className="bt-chat-head">Community chat</div>
      <div
        className="bt-chat-list"
        ref={listRef}
        onScroll={() => {
          const el = listRef.current;
          if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
        }}
      >
        {feed.length === 0 && <div className="dim" style={{ fontSize: 12, padding: "10px 2px" }}>Nothing yet — say gm.</div>}
        {feed.map((item, i) =>
          item.kind === "msg" ? (
            <div key={`m-${item.at}-${i}`} className="bt-chat-msg">
              {item.m.handle ? (
                <a
                  className="bt-chat-who bt-chat-xlink"
                  href={`https://x.com/${item.m.handle}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ color: `hsl(${walletHue(item.m.wallet)}, 80%, 66%)` }}
                >
                  @{item.m.handle}
                </a>
              ) : (
                <span className="bt-chat-who" style={{ color: `hsl(${walletHue(item.m.wallet)}, 80%, 66%)` }}>
                  {short(item.m.wallet)}
                </span>
              )}
              <span className="bt-chat-text">{item.m.text}</span>
            </div>
          ) : (
            <div key={`p-${item.at}-${i}`} className="bt-chat-pull">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              {item.p.image && <img src={item.p.image} alt="" />}
              <div className="bt-chat-pull-body">
                <div className="bt-chat-pull-kicker">◆ Pack pull</div>
                <div className="bt-chat-pull-line">
                  <b>{short(item.p.who)}</b> pulled {item.p.name}
                </div>
                <div className="bt-chat-pull-val">
                  ${Math.round(item.p.valueUsd)}
                  {item.p.packUsd ? (
                    <span>
                      {(item.p.valueUsd / item.p.packUsd).toFixed(1)}x · ${Math.round(item.p.packUsd)} pack
                    </span>
                  ) : null}
                </div>
              </div>
            </div>
          )
        )}
      </div>
      {err && <div className="bt-chat-err">{err}</div>}
      <div className="bt-chat-input">
        <input
          value={text}
          maxLength={240}
          placeholder={walletConnected ? "Say something…" : "Connect your wallet to chat"}
          disabled={!walletConnected || busy}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void send();
          }}
        />
        <button className="sc-btn-primary" style={{ padding: "0 14px", fontSize: 12 }} disabled={!walletConnected || busy || !text.trim()} onClick={() => void send()}>
          Send
        </button>
      </div>
    </aside>
  );
}
