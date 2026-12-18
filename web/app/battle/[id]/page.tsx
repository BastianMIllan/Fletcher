"use client";

// THE BATTLE ARENA — one persistent layout for every state:
//   left  — the stage: a live three.js world (BattleArena3D) that carries the whole battle
//           (ghost packs while the lobby fills, charge-ups, floating card slabs, the winner
//           orbit), with the per-seat reveal cinematic (PackOpen3D + PixiBlast) playing as a
//           full-bleed overlay ON TOP and dimming the world under it;
//   right — the participants panel: every seat, its state, and the join/pay actions.
//
// The backend rips strictly sequentially and this page POLLS (2.5s, house style). Reveals
// are choreographed client-side, one at a time — N simultaneous WebGL scenes would blow
// mobile context caps, and sequential reveals hide the sequential CC pull latency inside
// the show. Late arrivals to a finished battle skip the theater (permalinks show results).

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import dynamic from "next/dynamic";
import { useSignMessage } from "wagmi";
import { useScalpers } from "@/components/providers";
import { useRipLive, type RipLivePhase } from "@/lib/useRipLive";
import { packArt, packFeeUsd, usd } from "@/lib/engine";
import { revealStages, flipAtSec, revealAtMs, FLIP_DUR } from "@/lib/reveal-stages";
import type { Card, Rarity } from "@/lib/types";
import RevealStages from "@/components/RevealStages";
import {
  ripLiveConfig,
  fetchBattle,
  fetchBattleChat,
  postBattleChat,
  postBattleCancel,
  battleCancelMessage,
  type BattleView,
  type BattleSeatView,
  type ChatMsg,
} from "@/lib/rip-live";

const PackOpen3D = dynamic(() => import("@/components/PackOpen3D"), { ssr: false });
const PixiBlast = dynamic(() => import("@/components/PixiBlast"), { ssr: false });
const BattleMatFX = dynamic(() => import("@/components/BattleMatFX"), { ssr: false });
const BattlePacks3D = dynamic(() => import("@/components/BattlePacks3D"), { ssr: false });
import type { PackPlacement } from "@/components/BattlePacks3D";

// ---- THE MAT ----------------------------------------------------------------
// The stage is the FLETCHER battle mat (public/battle-mat.jpg — supplied art with
// three printed card slots). Seats map onto the mat's own zones; cards land IN the
// artwork, not on top of a generated scene.
//
// Zone centers as % of the mat, measured off the source art. The mat is drawn for
// THREE players; 2-seat battles use the outer slots, 4-seat battles fall back to a
// computed spread (until a 2p/4p mat variant exists).
const MAT_AR = "6688 / 3760";
// Centres of the mat's three painted card slots, measured off the art (% of the mat box).
// P1/P3 sit level; P2 hangs lower under the VS. A pack/card floats centred on each.
const ZONES: Record<number, { x: number; y: number }[]> = {
  2: [
    { x: 21, y: 62 },
    { x: 80, y: 62 },
  ],
  3: [
    { x: 21, y: 62 },
    { x: 50, y: 68 },
    { x: 80, y: 62 },
  ],
  4: [
    { x: 16, y: 62 },
    { x: 39.5, y: 67 },
    { x: 60.5, y: 67 },
    { x: 84, y: 62 },
  ],
};
// Where losing cards pile up around the winner's slot at the crown moment.
const FLY_OFFSETS = [
  { dx: -5.2, dy: 2.4, rot: -9 },
  { dx: 5.2, dy: 2.4, rot: 9 },
  { dx: -1.6, dy: -3.4, rot: -4 },
  { dx: 2.2, dy: 5.2, rot: 5 },
];

// Hand-tuned pack placement per slot (x,y = mat %, w = mat % wide, rx/ry/rz = degrees).
// Each pack sits on the mat's perspective plane in front of its painted slot.
type PackTuneT = { x: number; y: number; w: number; rx: number; ry: number; rz: number };
const PACK_LAYOUT: Record<number, PackTuneT[]> = {
  3: [
    { x: 20.4, y: 58.5, w: 7.4, rx: -20, ry: 0, rz: -5 },
    { x: 49.7, y: 70.7, w: 6.7, rx: 11, ry: 0, rz: 0.5 },
    { x: 79.2, y: 58.4, w: 6.8, rx: 11, ry: 0, rz: 4.5 },
  ],
};
/** Horizontal nudge (mat %) for each seat's ADDRESS label — the outer painted slots sit a
 *  touch wider than the tuned pack centres, so the outer wallets push outward to align. */
const ADDR_NUDGE: Record<number, number[]> = {
  2: [-1.5, 1.5],
  3: [-1.5, 0, 1.5],
  4: [-1.5, 0, 0, 1.5],
};
/** Default placement for a slot: the hand-tuned layout when we have one, else derived from ZONES. */
function packDefault(seatsTotal: number, i: number, zones: { x: number; y: number }[]): PackTuneT {
  const L = PACK_LAYOUT[seatsTotal];
  if (L?.[i]) return L[i]!;
  const z = zones[i] ?? zones[zones.length - 1]!;
  return { x: z.x, y: z.y, w: 5.6, rx: 11, ry: +(((50 - z.x) / 50) * 14).toFixed(1), rz: 0 };
}

const short = (a?: string) => (a && a.length > 9 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a ?? "—");
const money = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 0 });
/** Deterministic handle colour per wallet — same wallet, same colour, every visit. */
const walletHue = (w: string) => {
  let h = 0;
  for (let i = 2; i < w.length; i++) h = (h * 31 + w.charCodeAt(i)) % 360;
  return h;
};
/** Same proxying PackOpen3D's SRC helper does — preloading the RAW url would warm the wrong
 *  cache entry and the 3D card face would still fetch cold at reveal time. */
const proxied = (u?: string) => (u && !u.startsWith("/") ? `/api/img?u=${encodeURIComponent(u)}` : u);
/** Card art for an <img> — NEVER empty: a card with no image url still shows the branded back. */
const cardImg = (u?: string) => (u ? proxied(u)! : "/card-back.svg");

/** Saga-state → human copy for the status pill over the stage. */
const RIP_COPY: Record<string, string> = {
  awaiting_open: "Queued…",
  fund_rip: "Bridging funds to Solana…",
  gacha_purchasing: "Buying the pack at Collector Crypt…",
  gacha_revealed: "Pack secured…",
  minting_mirror: "Minting the card…",
  completed: "Pack secured — revealing…",
};

export default function BattleArenaPage() {
  const { id } = useParams<{ id: string }>();
  const { user, walletConnected } = useScalpers();
  const { joinBattleLive, retryBattlePayment } = useRipLive();
  const { signMessageAsync } = useSignMessage();

  const [battle, setBattle] = useState<BattleView | null | undefined>(undefined); // undefined = loading
  const [joinPhase, setJoinPhase] = useState<RipLivePhase | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // The character is TWO video layers (body behind the frame, head popping in front). They must
  // show the IDENTICAL frame or they disjoint the moment the idle animates. Lock the head copy to
  // the body copy every frame — same pixels → the clipped head + body join is seamless. (Declared
  // here, above any early return, so the hook order is stable.)
  const idolBodyRef = useRef<HTMLVideoElement>(null);
  const idolHeadRef = useRef<HTMLVideoElement>(null);
  // PERFECT LOOPS: the battle's desired clip (target) vs the one on screen (shown) are
  // mirrored into refs; the rAF loop below swaps shown → target ONLY at the exact frame
  // the current loop wraps to 0, so a playing clip is never cut mid-motion.
  const idolTargetRef = useRef<"idle" | "evil">("idle");
  const idolShownRef = useRef<"idle" | "evil">("idle");
  const idolLastT = useRef(0);
  useEffect(() => {
    let raf = 0;
    const sync = () => {
      raf = requestAnimationFrame(sync);
      const b = idolBodyRef.current;
      const h = idolHeadRef.current;
      if (!b || !h || b.readyState < 2 || h.readyState < 2) return;
      if (Math.abs(h.currentTime - b.currentTime) > 0.04) h.currentTime = b.currentTime;
      // `ended` guard: both clips loop today; keeps a future non-looping clip from being
      // force-restarted by this sync loop.
      if (b.paused && !b.ended) void b.play().catch(() => {});
      if (h.paused && !h.ended) void h.play().catch(() => {});
      // loop boundary: currentTime wrapped → the old loop COMPLETED; safe to swap clips now
      const t = b.currentTime;
      if (t + 0.4 < idolLastT.current && idolTargetRef.current !== idolShownRef.current) {
        setIdolShown(idolTargetRef.current);
      }
      idolLastT.current = t;
    };
    raf = requestAnimationFrame(sync);
    return () => cancelAnimationFrame(raf);
  }, []);

  // ---- reveal choreography state ----
  const [revealedUpTo, setRevealedUpTo] = useState(0); // seats whose cinematic has FINISHED locally
  const [activeReveal, setActiveReveal] = useState<{ seatIdx: number; startAt: number } | null>(null);
  // What the character is SHOWING vs what the battle WANTS it to show. Loops are sacred:
  // the shown clip only changes at its own loop boundary, never mid-play.
  const [idolShown, setIdolShown] = useState<"idle" | "evil">("idle");
  const skipCinematics = useRef<boolean | null>(null); // late arrival to a finished battle → no replay
  const revealTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ---- polling ----
  // ripLiveConfig() resolves INSIDE the effect (house style): its per-call object identity
  // as a render-scope dep turns the interval into a fetch-at-network-speed loop.
  useEffect(() => {
    if (!id) return;
    const cfg = ripLiveConfig();
    if (!cfg) return;
    let dead = false;
    const load = async () => {
      try {
        const b = await fetchBattle(cfg.workerUrl, id);
        if (!dead) setBattle(b); // null only on a REAL 404
      } catch {
        /* transient (worker deploy, network blip) — keep the last good state and re-poll */
      }
    };
    void load();
    const t = setInterval(() => void load(), 2500);
    return () => {
      dead = true;
      clearInterval(t);
    };
  }, [id]);

  // First load decides replay policy: a battle that's already over plays no theater.
  useEffect(() => {
    if (battle && skipCinematics.current === null) {
      const over = ["settled", "void", "expired", "cancelled"].includes(battle.status);
      skipCinematics.current = over;
      if (over) setRevealedUpTo(battle.seats.length);
    }
  }, [battle]);

  // Preload card art the moment a card lands — warm the PROXIED url (what the 3D loads).
  useEffect(() => {
    for (const s of battle?.seats ?? []) {
      for (const src of [proxied(s.card?.image), proxied(s.card?.back)]) {
        if (src) {
          const img = new window.Image();
          img.src = src;
        }
      }
    }
  }, [battle]);

  // Warm the cinematic BEFORE the first pack opens: the three.js + pixi chunks (the heavy ones)
  // and the pack foil art fetch as soon as we have a battle, so the FIRST reveal starts hot
  // instead of missing its opening seconds while chunks/art load (mirrors the solo-rip preload).
  const cinemaWarmed = useRef(false);
  useEffect(() => {
    if (!battle || cinemaWarmed.current) return;
    cinemaWarmed.current = true;
    void import("@/components/PackOpen3D");
    void import("@/components/PixiBlast");
    const foil = packArt(battle.machineSlug);
    for (const src of [foil.front, foil.back]) {
      const img = new window.Image();
      img.src = src;
    }
  }, [battle]);

  // Advance the reveal queue. A seat's pack sits still on the mat, then a FLASH triggers its
  // rip cinematic at centre; after it, the card lands in the slot. startedFor guards
  // double-starts (poll re-renders + StrictMode).
  //
  // ART GATE: the cinematic does NOT start until the card's artwork is fetched AND decoded —
  // starting on data alone raced the download and the slab missed its cue on slow networks.
  // Capped at 3.5s so a dead CDN can never stall the show (the slab then falls back to the
  // branded card-back inside PackOpen3D).
  const startedFor = useRef(-1);
  const artGateTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!battle || activeReveal || skipCinematics.current) return;
    if (startedFor.current >= revealedUpTo) return;
    const idx = revealedUpTo;
    const next = battle.seats[idx];
    if (!next?.card) return;
    startedFor.current = idx;
    const stages = stagesFor(next);
    let started = false;
    const begin = () => {
      if (started) return;
      started = true;
      if (artGateTimer.current) clearTimeout(artGateTimer.current);
      setActiveReveal({ seatIdx: idx, startAt: performance.now() });
      revealTimer.current = setTimeout(() => {
        setActiveReveal(null);
        setRevealedUpTo((n) => n + 1);
      }, revealAtMs(stages.length) + 3300); // + the odometer's drum-lock ladder and a beat to land
    };
    const src = next.card.image ? proxied(next.card.image) : null;
    if (!src) {
      begin(); // no art to wait for — PackOpen3D shows the branded back
      return;
    }
    const img = new window.Image();
    img.src = src;
    // decode() resolves once the pixels are ready for the GPU — instant when the preload
    // effect already warmed the cache (every seat after the first).
    void img.decode().then(begin).catch(begin);
    artGateTimer.current = setTimeout(begin, 3500); // slow CDN cap — the show must go on
  }, [battle, activeReveal, revealedUpTo]);
  useEffect(() => () => {
    if (revealTimer.current) clearTimeout(revealTimer.current);
    if (artGateTimer.current) clearTimeout(artGateTimer.current);
  }, []);

  // BATTLE STARTING splash: fires exactly on the open → ripping transition (all seats paid,
  // the machine spins up) — big Orbitron slam over the mat + a camera quake, then gone.
  const [startSplash, setStartSplash] = useState(false);
  const prevStatus = useRef<string | null>(null);
  useEffect(() => {
    const s = battle?.status ?? null;
    const was = prevStatus.current;
    prevStatus.current = s;
    if (was === "open" && (s === "ripping" || s === "settling")) {
      setStartSplash(true);
      const t = setTimeout(() => setStartSplash(false), 2150);
      return () => clearTimeout(t);
    }
  }, [battle?.status]);

  // A battle back at "open" is a fresh cycle (new lobby, or the demo Reset reusing this id) —
  // wipe the reveal queue so the launch → rip → winner theater replays from the top.
  useEffect(() => {
    if (battle?.status === "open") {
      setRevealedUpTo(0);
      setActiveReveal(null);
      setIdolShown("idle");
      startedFor.current = -1;
      skipCinematics.current = null;
    }
  }, [battle?.status]);

  const mySeat = useMemo(
    () => battle?.seats.find((s) => user.address && s.wallet.toLowerCase() === user.address.toLowerCase()),
    [battle, user.address]
  );
  const art = packArt(battle?.machineSlug ?? "pokemon_1000");

  // REPLAY a finished battle: rewind the reveal queue and let the whole theater play again
  // from the real recorded data — packs back on the mat, each cinematic in order, winner.
  const replay = useCallback(() => {
    if (revealTimer.current) clearTimeout(revealTimer.current);
    skipCinematics.current = false;
    startedFor.current = -1;
    setActiveReveal(null);
    setRevealedUpTo(0);
  }, []);

  const join = useCallback(async () => {
    if (!battle) return;
    setErr(null);
    try {
      await joinBattleLive(battle.id, (msg) => signMessageAsync({ message: msg }), (p) => setJoinPhase(p));
      setJoinPhase(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setJoinPhase(null);
    }
  }, [battle, joinBattleLive, signMessageAsync]);

  const retryPay = useCallback(async () => {
    if (!battle) return;
    setErr(null);
    try {
      await retryBattlePayment(battle.id, (p) => setJoinPhase(p));
      setJoinPhase(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setJoinPhase(null);
    }
  }, [battle, retryBattlePayment]);

  const cancel = useCallback(async () => {
    const cfg = ripLiveConfig();
    if (!battle || !cfg || !user.address) return;
    setErr(null);
    try {
      const ts = Date.now();
      const sig = await signMessageAsync({ message: battleCancelMessage(battle.id, ts) });
      await postBattleCancel(cfg.workerUrl, { battleId: battle.id, wallet: user.address as `0x${string}`, ts, sig });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, [battle, user.address, signMessageAsync]);

  const share = useCallback(() => {
    void navigator.clipboard?.writeText(window.location.href).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    });
  }, []);

  if (battle === undefined) {
    return (
      <div className="sc-container" style={{ paddingTop: 60, maxWidth: 640 }}>
        <div className="sc-panel center dim" style={{ padding: "40px 20px" }}>Loading battle…</div>
      </div>
    );
  }
  if (battle === null) {
    return (
      <div className="sc-container" style={{ paddingTop: 60, maxWidth: 520 }}>
        <h2>Battle not found</h2>
        <p className="dim" style={{ marginBottom: 16 }}>This battle doesn’t exist — check the link.</p>
        <Link className="sc-btn" href="/battles">All battles</Link>
      </div>
    );
  }

  const joinBusy = joinPhase === "approving" || joinPhase === "depositing";
  const seatsOpen = battle.seatsTotal - battle.seats.length;
  const isCreator = user.address && battle.creator.toLowerCase() === user.address.toLowerCase();
  const allRevealed = revealedUpTo >= battle.seats.length;
  const crowned = battle.status === "settled" && allRevealed;
  const depositUsd = Number(battle.depositUsdc) / 1e6;

  const hotSeat = activeReveal ? activeReveal.seatIdx : battle.status === "ripping" ? battle.ripCursor : -1;
  const zones = ZONES[battle.seatsTotal] ?? ZONES[3]!;

  // Placements for the 3D pack layer — one per slot, mat FRACTIONS (0..1). A pack spins while
  // its seat is ripping, and hides once its card has revealed (the flat card img replaces it).
  const packPlacements: PackPlacement[] = Array.from({ length: battle.seatsTotal }).map((_, i) => {
    const t = packDefault(battle.seatsTotal, i, zones);
    const s = battle.seats[i];
    const revealed = !!s && i < revealedUpTo && !!s.card;
    return {
      x: t.x / 100,
      y: t.y / 100,
      w: t.w / 100,
      rx: t.rx,
      ry: t.ry,
      rz: t.rz,
      spin: false, // packs sit still on the mat — no spin
      launch: false,
      hidden: revealed || activeReveal?.seatIdx === i, // card shown, or its cinematic is playing
    };
  });

  // The character's TARGET clip: EVIL while a pack rips, idle otherwise. What's ON SCREEN
  // is `idolShown` — the rAF loop swaps it to the target only at a loop boundary, so no
  // clip is ever cut mid-play.
  const evil = hotSeat >= 0;
  const idolTarget: "idle" | "evil" = evil ? "evil" : "idle";
  idolTargetRef.current = idolTarget;
  idolShownRef.current = idolShown;
  const idolSrc = `/battle-${idolShown}.webm`;
  const idolPoster = `/battle-${idolShown}-poster.png`;

  // status pill copy
  const current = battle.seats[battle.ripCursor];
  const pill =
    battle.status === "open"
      ? seatsOpen > 0
        ? `Waiting for players · ${battle.seats.length}/${battle.seatsTotal} seats`
        : "Seats full — confirming payments…"
      : activeReveal
        ? `${short(battle.seats[activeReveal.seatIdx]?.wallet)}’s pack`
        : battle.status === "ripping"
          ? `Opening pack ${Math.min(battle.ripCursor + 1, battle.seatsTotal)} of ${battle.seatsTotal} — ${current ? RIP_COPY[current.ripState] ?? "working…" : "starting…"}`
          : battle.status === "settling" || (battle.status === "settled" && !crowned)
            ? "Revealing…"
            : battle.status === "void"
              ? "Battle voided — refunds are in flight"
              : null;

  return (
    <div className="bt-page">
      <div className="bt-page-main">
        {err && <p style={{ color: "var(--sc-red)", fontSize: 13, margin: "0 0 12px", lineHeight: 1.5 }}>{err}</p>}

        {/* ---- THE STAGE: the mat ---- */}
        <div className="bt-main">
          <div className="bt-matwrap">
            <div className={`bt-mat${battle.status === "void" ? " is-void" : ""}${startSplash ? " is-quake" : ""}`} style={{ aspectRatio: MAT_AR }}>
              {/* ambient life BETWEEN the plates: rising embers + the electric core
                  breathing/arcing. The front plate occludes it — it lives in the mat. */}
              <BattleMatFX layer="under" />

              {/* the idle character — BETWEEN the plates (z 2: above the back plate, below the
                  front plate at z 5), so the painted VS circle overlaps the top of the figure.
                  Real alpha (VP9 WebM); a transparent PNG poster is the Safari fallback. */}
              <video
                key={`body-${idolShown}`}
                ref={idolBodyRef}
                className="bt-idol"
                src={idolSrc}
                poster={idolPoster}
                autoPlay
                loop
                muted
                playsInline
              />

              {/* the 3D foil packs — one WebGL layer, one mesh per slot, placed on the mat.
                  A pack is hidden once its card has revealed (the card img takes its place). */}
              <BattlePacks3D front={art.front} back={art.back} placements={packPlacements} />

              {/* revealed CARDS stay as flat imgs in their slots (tilted to the plane) */}
              {Array.from({ length: battle.seatsTotal }).map((_, i) => {
                const s = battle.seats[i];
                const revealed = !!s && i < revealedUpTo && !!s.card;
                if (!revealed) return null;
                const isWin = crowned && i === battle.winnerSeat;
                const flying = crowned && battle.winnerSeat !== undefined && i !== battle.winnerSeat;
                const z = zones[i] ?? zones[zones.length - 1]!;
                const wz = battle.winnerSeat !== undefined ? zones[battle.winnerSeat] ?? z : z;
                const off = FLY_OFFSETS[i % FLY_OFFSETS.length]!;
                const t = packDefault(battle.seatsTotal, i, zones);
                const tilt = `perspective(1100px) rotateX(${t.rx}deg) rotateY(${t.ry}deg) rotateZ(${t.rz}deg)`;
                return (
                  <div
                    key={i}
                    className={`bt-zone${isWin ? " is-win" : ""}`}
                    style={{
                      left: `${flying ? wz.x + off.dx : t.x}%`,
                      top: `${flying ? wz.y + off.dy : t.y}%`,
                      width: `${t.w}%`,
                      transform: `translate(-50%, -50%)${flying ? ` rotate(${off.rot}deg)` : ""}`,
                      transitionDelay: flying ? `${0.3 + i * 0.15}s` : "0s",
                      zIndex: isWin ? 7 : flying ? 7 : 6,
                    }}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img className="bt-zone-card" src={cardImg(s!.card!.image)} alt="" style={{ transform: tilt }} />
                    <div className="bt-zone-tag">${money(s!.card!.insuredUsd)}</div>
                  </div>
                );
              })}
              {/* each claimed seat's ADDRESS, anchored under its printed slot on the mat */}
              {Array.from({ length: battle.seatsTotal }).map((_, i) => {
                const s = battle.seats[i];
                if (!s) return null;
                const t = packDefault(battle.seatsTotal, i, zones);
                const isWin = crowned && i === battle.winnerSeat;
                return (
                  <div
                    key={`addr-${i}`}
                    className={`bt-addr${isWin ? " is-win" : ""}`}
                    style={{ left: `${t.x + (ADDR_NUDGE[battle.seatsTotal]?.[i] ?? 0)}%`, top: `${t.y + 14.5}%` }}
                  >
                    {short(s.wallet)}
                  </div>
                );
              })}

              {/* the FRONT plate — same canvas as the back, pixel-registered on top of the
                  zones so packs and cards sit INSIDE the mat, not on it */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img className="bt-mat-front" src="/battle-mat-front.png" alt="" />

              {/* HEAD copy — same video, same box, but layered ABOVE the front plate and
                  clipped to just the head. So the head pops OVER the mat's top rail (3D),
                  while the body stays behind the frame from the copy above. Identical
                  pixels + a clip line that falls inside the transparent window = no seam. */}
              <video
                key={`head-${idolShown}`}
                ref={idolHeadRef}
                className="bt-idol bt-idol-head"
                src={idolSrc}
                poster={idolPoster}
                autoPlay
                loop
                muted
                playsInline
              />
              {/* a few big soft bokeh motes ABOVE the front plate — foreground depth */}
              <BattleMatFX layer="over" />

              {/* BATTLE STARTING — slams in over everything the moment the machine spins up */}
              {startSplash && (
                <div className="bt-start">
                  <span className="bt-start-txt">BATTLE STARTING</span>
                </div>
              )}
            </div>
          </div>

          {/* per-seat reveal cinematic — full-bleed, OPAQUE backdrop (so the character behind
              it never shows through), with a white FLASH on entry. Keyed per seat so the flash
              and cinematic restart cleanly for each pack. */}
          {activeReveal && battle.seats[activeReveal.seatIdx]?.card && (
            <div className="bt-reveal" key={`reveal-wrap-${activeReveal.seatIdx}`}>
              <div className="bt-flash" />
              <StageReveal
                seat={battle.seats[activeReveal.seatIdx]!}
                startAt={activeReveal.startAt}
                packFront={art.front}
                packBack={art.back}
              />
            </div>
          )}

          {/* THE WINNER MOMENT — a real celebration: light rays, the winning card held up
              big, WINNER banner, pot value. Sits over the whole stage. */}
          {crowned && !activeReveal && (
            <div className="bt-win">
              <div className="bt-win-inner">
                <div className="bt-win-cols">
                  {/* HERO: WINNER over the winning card, big, with its value */}
                  <div className="bt-win-hero">
                    <div className="bt-win-title">
                      {user.address && battle.winnerWallet?.toLowerCase() === user.address.toLowerCase() ? "YOU WON" : "WINNER"}
                    </div>
                    {battle.winnerSeat !== undefined && battle.seats[battle.winnerSeat]?.card?.image && (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img className="bt-win-card" src={cardImg(battle.seats[battle.winnerSeat]!.card!.image)} alt="" />
                    )}
                    <div className="bt-win-heroval">
                      ${money(battle.seats[battle.winnerSeat ?? 0]?.card?.insuredUsd ?? 0)}
                    </div>
                  </div>

                  {/* THE HAUL as a priced list + the total */}
                  <div className="bt-win-side">
                    <div className="bt-win-wallet">{short(battle.winnerWallet)}</div>
                    <div className="bt-win-takes">takes all {battle.seats.length} slabs</div>
                    <div className="bt-win-list">
                      {battle.seats
                        .filter((s) => s.card)
                        .map((s, i) => (
                          <div key={i} className="bt-win-lrow">
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img src={cardImg(s.card!.image)} alt="" />
                            <div className="bt-win-lname">{s.card!.name}</div>
                            <div className="bt-win-lval">${money(s.card!.insuredUsd)}</div>
                          </div>
                        ))}
                    </div>
                    <div className="bt-win-total">
                      <span>Total won</span>
                      <b>
                        ${money(battle.seats.reduce((s, x) => s + (x.card?.insuredUsd ?? 0), 0))}
                        {battle.cashPotUsd ? <em>+ ${money(battle.cashPotUsd)} cash in USDG</em> : null}
                      </b>
                    </div>
                    <button className="sc-btn bt-win-replay" onClick={replay}>
                      ↻ Watch replay
                    </button>
                    {battle.tieBreak && <div className="dim" style={{ fontSize: 10.5, marginTop: 8 }}>{battle.tieBreak}</div>}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* status pill */}
        </div>

        {/* ---- terminal-but-not-pretty states ---- */}
        {["void", "expired", "cancelled"].includes(battle.status) && (
          <div className="sc-panel" style={{ padding: "18px 20px", marginTop: 14 }}>
            <div style={{ fontWeight: 700, marginBottom: 6 }}>
              {battle.status === "void" ? "Battle voided" : battle.status === "expired" ? "Battle expired" : "Battle cancelled"}
            </div>
            <p className="dim" style={{ fontSize: 13, lineHeight: 1.6, margin: 0 }}>
              {battle.note ??
                (battle.status === "void"
                  ? "Something failed mid-battle. Everyone who ripped keeps their own card; everyone else is refunded automatically."
                  : "Every paid seat is refunded automatically — nothing further to do.")}
            </p>
          </div>
        )}
      </div>

      {/* ---- PARTICIPANTS PANEL — docked to the right edge, full height ---- */}
      <aside className="bt-side">
          <div className="bt-side-head">
            <span>Players</span>
            <span className="dim">{battle.seats.length}/{battle.seatsTotal}</span>
          </div>

          {/* live status — waiting / opening pack N / revealing — lives IN the panel,
              never floating over the mat */}
          {pill && <div className="bt-side-status">{pill}</div>}

          <div className="bt-side-rows">
            {Array.from({ length: battle.seatsTotal }).map((_, i) => {
              const s = battle.seats[i];
              const revealed = s && i < revealedUpTo && !!s.card;
              const isWinner = crowned && i === battle.winnerSeat;
              const isYou = !!s && !!user.address && s.wallet.toLowerCase() === user.address.toLowerCase();
              return (
                <div key={i} className={`bt-srow${isWinner ? " is-winner" : ""}${!s ? " is-open" : ""}${hotSeat === i ? " is-hot" : ""}`}>
                  {revealed && s.card?.image ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={cardImg(s.card.image)} alt="" className="bt-srow-thumb" />
                  ) : s ? (
                    // claimed seat = a sealed pack, waiting to rip
                    <div className="bt-srow-thumb bt-srow-pack">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={art.front} alt="" />
                      {hotSeat === i && <span className="bt-dot" />}
                    </div>
                  ) : (
                    <div className="bt-srow-thumb bt-srow-thumb-blank">+</div>
                  )}
                  <div className="bt-srow-body">
                    <div className="bt-srow-name">
                      {s ? short(s.wallet) : "Open seat"}
                      {isYou && <span className="bt-you">YOU</span>}
                      {isWinner && <span className="bt-winchip">WINNER</span>}
                    </div>
                    <div className="bt-srow-sub dim">
                      {/* battle.priceUsd is CC raw — show the sticker the seat costs */}
                      {!s
                        ? usd(battle.priceUsd + packFeeUsd(battle.machineSlug))
                        : revealed
                          ? s.card!.name
                          : battle.status === "open"
                            ? s.paid
                              ? "paid ✓"
                              : "paying…"
                            : s.refunded
                              ? "refunded"
                              : hotSeat === i
                                ? "opening…"
                                : s.card
                                  ? "revealing…"
                                  : "waiting"}
                    </div>
                  </div>
                  {revealed && (
                    <div className={`bt-srow-val${isWinner ? " is-win" : ""}`}>${money(s.card!.insuredUsd)}</div>
                  )}
                </div>
              );
            })}
          </div>

          {/* actions */}
          {battle.status === "open" && !mySeat && seatsOpen > 0 && (
            <div className="bt-side-cta">
              <button className="sc-btn-primary" style={{ width: "100%", padding: "12px 0" }} disabled={!walletConnected || joinBusy} onClick={() => void join()}>
                {joinPhase === "approving" ? "Approve in wallet…" : joinPhase === "depositing" ? "Confirm payment…" : `Join battle · $${depositUsd.toFixed(2)}`}
              </button>
              {battle.turbo && (
                <p style={{ fontSize: 11.5, fontWeight: 700, color: "#9aff00", margin: "8px 0 0", textAlign: "center" }}>
                  ⚡ TURBO battle — winner takes the pot in USDG
                </p>
              )}
              {!walletConnected && (
                <p className="dim" style={{ fontSize: 11.5, margin: "8px 0 0", textAlign: "center" }}>Connect your wallet to join. Anyone can watch.</p>
              )}
            </div>
          )}
          {battle.status === "open" && mySeat && !mySeat.paid && !joinBusy && (
            <div className="bt-side-cta">
              {typeof window !== "undefined" && sessionStorage.getItem(`bt-pay-${battle.id}`) ? (
                <>
                  <button className="sc-btn-primary" style={{ width: "100%", padding: "12px 0" }} onClick={() => void retryPay()}>
                    Retry payment · ${depositUsd.toFixed(2)}
                  </button>
                  <p className="dim" style={{ fontSize: 11.5, margin: "8px 0 0", textAlign: "center" }}>
                    Your payment didn’t complete — retry, or your claim frees in 10 minutes.
                  </p>
                </>
              ) : (
                <p className="dim" style={{ fontSize: 12, margin: 0, textAlign: "center" }}>
                  Your payment didn’t complete on this device. The claim frees in 10 minutes and you can join again.
                </p>
              )}
            </div>
          )}
          {battle.status === "open" && mySeat?.paid && (
            <p className="dim" style={{ fontSize: 12, margin: "12px 2px 0", lineHeight: 1.55 }}>
              You’re in. The battle starts the moment every seat is paid — keep this page open or come back.
            </p>
          )}
          {crowned && (
            <div className="bt-side-cta">
              <div className="bt-pot">
                <span className="dim" style={{ fontSize: 11.5 }}>Pot</span>
                <span style={{ fontFamily: "var(--font-mono, monospace)", fontWeight: 700, fontSize: 18 }}>
                  ${money(battle.seats.reduce((s, x) => s + (x.card?.insuredUsd ?? 0), 0))}
                </span>
                <span className="dim" style={{ fontSize: 11.5 }}>→ {short(battle.winnerWallet)}</span>
              </div>
            </div>
          )}

          {/* per-battle table-talk — under the actions, stretching down to the rules.
              Fills the panel's free space (never grows with messages; the list scrolls). */}
          <BattleChat battleId={battle.id} battle={battle} />

          {/* pinned to the panel's bottom — the rules, always visible, never floating */}
          <p className="dim" style={{ fontSize: 11, lineHeight: 1.55, margin: "auto 2px 0", paddingTop: 14 }}>
            Highest insured-value card takes all {battle.seatsTotal}. Cards are locked from payment to settlement.
            Unfilled battles auto-refund in 24h.
          </p>

          {/* share (the private link is the invite) + the creator's cancel — compact, in the panel */}
          <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
            <button className="sc-btn" style={{ flex: 1, padding: "8px 0", fontSize: 12 }} onClick={share}>
              {copied ? "Copied ✓" : battle.visibility === "private" ? "Copy private link" : "Share"}
            </button>
            {isCreator && battle.status === "open" && (
              <button className="sc-btn" style={{ flex: 1, padding: "8px 0", fontSize: 12 }} onClick={() => void cancel()}>
                Cancel battle
              </button>
            )}
          </div>

          {/* DEMO CONTROLS — only when NEXT_PUBLIC_DEMO=1 (never in production). In the panel,
              under the rules: Join ×N → Start → watch, against the stateful demo worker. */}
          {process.env.NEXT_PUBLIC_DEMO === "1" && <DemoControls battle={battle} />}
        </aside>
    </div>
  );
}

/** Map a battle card onto the Card-ish shape revealStages expects. */
function stagesFor(seat: BattleSeatView) {
  const c = seat.card!;
  // forceAll: battles ALWAYS build up issued → graded → tier (fallbacks over skips).
  // Explicit gradeCompany/gradeNum from the worker beat name-parsing — the on-chain
  // name is 32-byte-capped and can lose the grade ("…Sword & Sh").
  return revealStages(
    {
      name: c.name,
      year: "",
      grade: c.grade ?? "",
      rarity: (c.rarity as Rarity) ?? "Rare",
      gradeCompany: c.gradeCompany,
      gradeNum: c.gradeNum,
    },
    true
  );
}

/** DEMO-only control bar (NEXT_PUBLIC_DEMO=1). Drives the stateful demo worker's /demo/*
 *  endpoints so the full cycle is clickable with no wallet: Join ×N → Start → watch. */
function DemoControls({ battle }: { battle: BattleView }) {
  const claimed = battle.seats.length;
  const full = claimed >= battle.seatsTotal;
  const open = battle.status === "open";
  const hit = (path: string) => {
    const cfg = ripLiveConfig();
    if (cfg) void fetch(`${cfg.workerUrl}${path}`, { method: "POST" });
  };
  return (
    <div className="bt-demo-bar">
      <span className="bt-demo-tag">DEMO</span>
      {open && !full && (
        <button className="sc-btn-primary" style={{ padding: "6px 14px", fontSize: 12 }} onClick={() => hit("/demo/join")}>
          Join seat ({claimed}/{battle.seatsTotal})
        </button>
      )}
      {open && full && (
        <button className="sc-btn-primary" style={{ padding: "6px 16px", fontSize: 12 }} onClick={() => hit("/demo/start")}>
          Start battle ▸
        </button>
      )}
      {!open && <span className="dim" style={{ fontSize: 12 }}>cycle running…</span>}
      <button className="sc-btn" style={{ padding: "6px 12px", fontSize: 12 }} onClick={() => hit("/demo/reset")}>
        Reset
      </button>
    </div>
  );
}

/** PER-BATTLE table-talk — a fixed-size panel under the seats. Only SEATED players may
 *  post; anyone may read. Realtime over the worker's /ws feed (bchat frames filtered by
 *  battleId) with a poll fallback. The room CLOSES when the battle ends. */
function BattleChat({ battleId, battle }: { battleId: string; battle: BattleView }) {
  const { user, walletConnected } = useScalpers();
  const [msgs, setMsgs] = useState<ChatMsg[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  const over = ["settled", "void", "expired", "cancelled"].includes(battle.status);
  const seated = !!user.address && battle.seats.some((s) => s.wallet.toLowerCase() === user.address!.toLowerCase());

  // poll fallback (the WS below is the fast path)
  useEffect(() => {
    const cfg = ripLiveConfig();
    if (!cfg) return;
    let dead = false;
    const loadMsgs = async () => {
      const m = await fetchBattleChat(cfg.workerUrl, battleId);
      if (!dead) setMsgs(m);
    };
    void loadMsgs();
    const t = setInterval(() => void loadMsgs(), 8000);
    return () => {
      dead = true;
      clearInterval(t);
    };
  }, [battleId]);

  // realtime: bchat frames for THIS battle only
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
          const d = JSON.parse(String(ev.data)) as { type?: string; battleId?: string; msg?: ChatMsg };
          if (d.type === "bchat" && d.battleId === battleId && d.msg) {
            const m = d.msg;
            setMsgs((cur) => (cur.some((x) => x.at === m.at && x.wallet === m.wallet && x.text === m.text) ? cur : [...cur, m].slice(-150)));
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
        /* gone */
      }
    };
  }, [battleId]);

  useEffect(() => {
    const el = listRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [msgs]);

  const send = useCallback(async () => {
    const cfg = ripLiveConfig();
    const t = text.trim();
    if (!cfg || !t || !user.address) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await postBattleChat(cfg.workerUrl, battleId, user.address, t);
      if (!r.ok) throw new Error(r.error);
      setText("");
      stick.current = true;
      setMsgs(await fetchBattleChat(cfg.workerUrl, battleId));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [battleId, text, user.address]);

  const placeholder = over
    ? "Battle over — chat closed"
    : !walletConnected
      ? "Connect your wallet"
      : !seated
        ? "Players only"
        : "Talk to your table…";

  return (
    <div className="bt-bchat">
      <div className="bt-bchat-head">Battle chat</div>
      <div
        className="bt-bchat-list"
        ref={listRef}
        onScroll={() => {
          const el = listRef.current;
          if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 50;
        }}
      >
        {msgs.length === 0 && <div className="dim" style={{ fontSize: 11, padding: "6px 2px" }}>{over ? "No table talk this battle." : "Say gl hf."}</div>}
        {msgs.map((m, i) => (
          <div key={`${m.at}-${i}`} className="bt-bchat-msg">
            {m.handle ? (
              <a
                className="bt-chat-xlink"
                href={`https://x.com/${m.handle}`}
                target="_blank"
                rel="noopener noreferrer"
                style={{ color: `hsl(${walletHue(m.wallet)}, 80%, 66%)` }}
              >
                @{m.handle}
              </a>
            ) : (
              <span className="bt-bchat-who" style={{ color: `hsl(${walletHue(m.wallet)}, 80%, 66%)` }}>{short(m.wallet)}</span>
            )}
            <span className="bt-bchat-text">{m.text}</span>
          </div>
        ))}
      </div>
      {err && <div className="bt-bchat-err">{err}</div>}
      <div className="bt-bchat-input">
        <input
          value={text}
          maxLength={240}
          placeholder={placeholder}
          disabled={over || !seated || busy}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void send();
          }}
        />
        <button className="sc-btn-primary" style={{ padding: "0 12px", fontSize: 11.5 }} disabled={over || !seated || busy || !text.trim()} onClick={() => void send()}>
          Send
        </button>
      </div>
    </div>
  );
}

/** The live cinematic for one seat — keyed so PixiBlast (empty deps by design) remounts per reveal. */
function StageReveal({ seat, startAt, packFront, packBack }: { seat: BattleSeatView; startAt: number; packFront: string; packBack: string }) {
  const c = seat.card!;
  const stages = stagesFor(seat);
  return (
    <div className="bt-cinema" key={`reveal-${seat.idx}`}>
      <PixiBlast key={`blast-${seat.idx}`} startAt={startAt} />
      <PackOpen3D
        key={`pack-${seat.idx}`}
        cardFront={c.image || "/card-back.svg"}
        cardBack={c.back}
        front={packFront}
        back={packBack}
        startAt={startAt}
        flipAt={flipAtSec(stages.length)}
      />
      <RevealStages stages={stages} startAt={startAt} />
      {/* the payoff: once the card shows its face, the price spins up 0 → insured value */}
      <PriceCounter target={c.insuredUsd} startAt={startAt} showAtSec={flipAtSec(stages.length) + FLIP_DUR + 0.15} />
    </div>
  );
}

/** MATRIX price decode — no boxes, no machinery: raw phosphor-green digits scrambling at
 *  full speed (random numbers every frame, flickering brightness, jittering position) that
 *  LOCK left → right into the real price, each lock a bright snap, the last one a flare.
 *  Sits right on top of the revealed card. DOM driven per frame — no re-render churn. */
function PriceCounter({ target, startAt, showAtSec }: { target: number; startAt: number; showAtSec: number }) {
  const [visible, setVisible] = useState(false);
  const [done, setDone] = useState(false);
  const chars = useMemo(() => Math.max(0, Math.round(target)).toLocaleString("en-US").split(""), [target]);
  const spanRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const lockedRef = useRef<boolean[]>([]);
  const visRef = useRef(false);
  const doneRef = useRef(false);
  const frame = useRef(0);

  useEffect(() => {
    const LOCK_BASE = 0.9; // pure scramble before the first digit resolves
    const LOCK_STEP = 0.28; // each next digit decodes this much later — the tension ladder
    let raf = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      const t = (performance.now() - startAt) / 1000 - showAtSec;
      if (t < 0) return;
      if (!visRef.current) {
        visRef.current = true;
        setVisible(true);
        return; // paint the spans before the first scramble writes
      }
      frame.current += 1;
      const GLITCH = ["#", "%", "&", "§", "Δ", "¥", "Ξ", "◊", "≠", "†"];
      let k = -1;
      let all = true;
      chars.forEach((c, i) => {
        if (!/\d/.test(c)) return;
        k += 1;
        const el = spanRefs.current[i];
        if (!el) return;
        const lockAt = LOCK_BASE + k * LOCK_STEP;
        if (t < lockAt) {
          all = false;
          // FERAL scramble, every frame: mostly digits, glitch glyphs bleeding through,
          // violent flicker + jitter + skew + random blur flashes — a corrupted signal
          el.textContent =
            Math.random() < 0.8 ? String(Math.floor(Math.random() * 10)) : GLITCH[Math.floor(Math.random() * GLITCH.length)];
          el.style.opacity = (0.4 + Math.random() * 0.6).toFixed(2);
          el.style.transform = `translateY(${(Math.random() * 9 - 4.5).toFixed(1)}px) scale(${(0.85 + Math.random() * 0.35).toFixed(2)}) skewX(${(Math.random() * 16 - 8).toFixed(1)}deg)`;
          el.style.filter = Math.random() < 0.28 ? "blur(1.6px) brightness(1.9)" : "none";
        } else if (!lockedRef.current[i]) {
          lockedRef.current[i] = true; // DECODED — the real digit slams in
          el.textContent = c;
          el.style.opacity = "1";
          el.style.transform = "";
          el.style.filter = "";
          el.classList.add("is-lock");
        }
      });
      if (all && !doneRef.current) {
        doneRef.current = true;
        setDone(true);
        cancelAnimationFrame(raf); // fully decoded — hold until the reveal ends
      }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [chars, startAt, showAtSec]);

  if (!visible) return null;
  return (
    <div className={`bt-mx${done ? " is-done" : ""}`}>
      <span className="bt-mx-sym">$</span>
      {chars.map((c, i) =>
        /\d/.test(c) ? (
          <span key={i} className="bt-mx-d" ref={(el) => { spanRefs.current[i] = el; }}>0</span>
        ) : (
          <span key={i} className="bt-mx-sym">{c}</span>
        )
      )}
    </div>
  );
}
