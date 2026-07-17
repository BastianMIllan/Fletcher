"use client";

// THE BATTLE ARENA — lobby, live reveals, and settlement for one battle.
//
// The backend rips strictly sequentially and this page POLLS (2.5s, house style — no
// websockets anywhere in the app). Reveals are choreographed CLIENT-side: when a seat's
// card first arrives from the worker, it enters a queue and plays the full pack-opening
// cinematic (PackOpen3D + PixiBlast + RevealStages — the same stack as a solo rip), ONE
// at a time, center stage. One at a time is deliberate twice over: N simultaneous WebGL
// scenes blow mobile context caps, and sequential reveals hide the sequential CC pull
// latency inside the show.
//
// Spectators who arrive AFTER the battle finished skip the cinematics (no replay theater
// on a permalink) — they see the settled result directly.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import dynamic from "next/dynamic";
import { useSignMessage } from "wagmi";
import { useScalpers } from "@/components/providers";
import { useRipLive, type RipLivePhase } from "@/lib/useRipLive";
import { MACHINES, packArt, usd } from "@/lib/engine";
import { revealStages, flipAtSec, revealAtMs } from "@/lib/reveal-stages";
import type { Card, Rarity } from "@/lib/types";
import RevealStages from "@/components/RevealStages";
import {
  ripLiveConfig,
  fetchBattle,
  postBattleCancel,
  battleCancelMessage,
  type BattleView,
  type BattleSeatView,
} from "@/lib/rip-live";

const PackOpen3D = dynamic(() => import("@/components/PackOpen3D"), { ssr: false });
const PixiBlast = dynamic(() => import("@/components/PixiBlast"), { ssr: false });

const short = (a?: string) => (a && a.length > 9 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a ?? "—");
const money = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 0 });
/** Same proxying PackOpen3D's SRC helper does — preloading the RAW url would warm the wrong
 *  cache entry and the 3D card face would still fetch cold at reveal time (review finding). */
const proxied = (u?: string) => (u && !u.startsWith("/") ? `/api/img?u=${encodeURIComponent(u)}` : u);

/** Saga-state → human copy for the "what's happening" line under the armed pack. */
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

  // ---- reveal choreography state ----
  const [revealedUpTo, setRevealedUpTo] = useState(0); // seats whose cinematic has FINISHED locally
  const [activeReveal, setActiveReveal] = useState<{ seatIdx: number; startAt: number } | null>(null);
  const skipCinematics = useRef<boolean | null>(null); // late arrival to a finished battle → no replay
  const revealTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ---- polling ----
  // ripLiveConfig() is called INSIDE the effect (house style, every other page does this):
  // it returns a fresh object per call, and having it as a render-scope dep turned this
  // interval into a fetch-at-network-speed loop (review finding — each setBattle re-render
  // tore the effect down and refetched immediately, forever).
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

  // Preload card art the moment a card lands (before its cinematic) — the 3D card must hit
  // the browser cache, not the network, at reveal time. Warm the PROXIED url (what PackOpen3D
  // actually loads), not the raw one — they're different cache entries.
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

  // Advance the reveal queue: next unrevealed seat with a card starts its cinematic.
  // startedFor guards double-starts: the effect re-runs on every poll (battle identity
  // changes) and twice per mount under dev StrictMode — without the guard, two timers arm
  // for the same seat and the queue skips a cinematic when both fire (review finding).
  const startedFor = useRef(-1);
  useEffect(() => {
    if (!battle || activeReveal || skipCinematics.current) return;
    if (startedFor.current >= revealedUpTo) return;
    const next = battle.seats[revealedUpTo];
    if (next?.card) {
      startedFor.current = revealedUpTo;
      const startAt = performance.now();
      setActiveReveal({ seatIdx: revealedUpTo, startAt });
      const stages = stagesFor(next);
      revealTimer.current = setTimeout(() => {
        setActiveReveal(null);
        setRevealedUpTo((n) => n + 1);
      }, revealAtMs(stages.length) + 600); // +600ms: let the flipped card breathe before it flies to the rail
    }
  }, [battle, activeReveal, revealedUpTo]);
  useEffect(() => () => {
    if (revealTimer.current) clearTimeout(revealTimer.current);
  }, []);

  const mySeat = useMemo(
    () => battle?.seats.find((s) => user.address && s.wallet.toLowerCase() === user.address.toLowerCase()),
    [battle, user.address]
  );
  const machine = useMemo(() => MACHINES.find((m) => m.slug === battle?.machineSlug), [battle?.machineSlug]);
  const art = packArt(battle?.machineSlug ?? "pokemon_1000");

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
  const showArena = ["ripping", "settling", "settled"].includes(battle.status) || (battle.status === "void" && battle.seats.some((s) => s.card));
  const allRevealed = revealedUpTo >= battle.seats.length;
  const crowned = battle.status === "settled" && allRevealed;

  return (
    <div className="sc-container" style={{ paddingTop: 28, paddingBottom: 60, maxWidth: 980 }}>
      {/* ---- header ---- */}
      <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 18, flexWrap: "wrap" }}>
        <Link className="sc-btn" style={{ padding: "6px 12px", fontSize: 12.5 }} href="/battles">← Battles</Link>
        <h2 style={{ margin: 0, fontSize: 19 }}>{machine?.name ?? battle.machineSlug}</h2>
        <span className="dim" style={{ fontSize: 13 }}>{usd(battle.priceUsd)}/seat · {battle.seatsTotal} players</span>
        <span style={{ flex: 1 }} />
        <button className="sc-btn" style={{ padding: "6px 14px", fontSize: 12.5 }} onClick={share}>
          {copied ? "Copied ✓" : battle.visibility === "private" ? "Copy private link" : "Share"}
        </button>
        {isCreator && battle.status === "open" && (
          <button className="sc-btn" style={{ padding: "6px 14px", fontSize: 12.5 }} onClick={() => void cancel()}>
            Cancel battle
          </button>
        )}
      </div>

      {err && <p style={{ color: "var(--sc-red)", fontSize: 13, margin: "0 0 14px", lineHeight: 1.5 }}>{err}</p>}

      {/* ---- LOBBY ---- */}
      {battle.status === "open" && (
        <>
          <div className="sc-panel" style={{ padding: "22px 22px 18px", marginBottom: 18, textAlign: "center" }}>
            <div className="dim" style={{ fontSize: 11.5, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", marginBottom: 12 }}>
              Waiting for players · {battle.seats.length}/{battle.seatsTotal} seats
            </div>
            <div className="bt-lobby-packs">
              {Array.from({ length: battle.seatsTotal }).map((_, i) => {
                const s = battle.seats[i];
                return (
                  <div key={i} className={`bt-lobby-slot${s ? " is-claimed" : ""}`}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={art.front} alt="" className="bt-lobby-foil" style={{ opacity: s ? 1 : 0.22 }} />
                    <div style={{ fontSize: 12, fontWeight: 700, marginTop: 8 }}>
                      {s ? short(s.wallet) : "Open seat"}
                      {s && user.address && s.wallet.toLowerCase() === user.address.toLowerCase() ? " (you)" : ""}
                    </div>
                    <div className="dim" style={{ fontSize: 11 }}>
                      {s ? (s.paid ? "PAID ✓" : "paying…") : `${usd(battle.priceUsd)}`}
                    </div>
                  </div>
                );
              })}
            </div>
            {!mySeat && seatsOpen > 0 && (
              <>
                <button className="sc-btn-primary" style={{ marginTop: 18, padding: "12px 34px" }} disabled={!walletConnected || joinBusy} onClick={() => void join()}>
                  {joinPhase === "approving"
                    ? "Approve in wallet…"
                    : joinPhase === "depositing"
                      ? "Confirm payment…"
                      : `Join battle · $${(Number(battle.depositUsdc) / 1e6).toFixed(2)}`}
                </button>
                {/* the wallet will ask for EXACTLY this number — never surprise the user there */}
                <p className="dim" style={{ fontSize: 11.5, marginTop: 8 }}>
                  = {usd(battle.priceUsd)} pack + a small bridge buffer, in USDG
                </p>
              </>
            )}
            {mySeat && !mySeat.paid && !joinBusy && (
              <div style={{ marginTop: 14 }}>
                {typeof window !== "undefined" && sessionStorage.getItem(`bt-pay-${battle.id}`) ? (
                  <>
                    <button className="sc-btn-primary" style={{ padding: "11px 28px" }} onClick={() => void retryPay()}>
                      Retry payment · ${(Number(battle.depositUsdc) / 1e6).toFixed(2)}
                    </button>
                    <p className="dim" style={{ fontSize: 12, marginTop: 8 }}>
                      Your payment didn’t complete. Retry above — or do nothing and your claim frees automatically in 10 minutes.
                    </p>
                  </>
                ) : (
                  <p className="dim" style={{ fontSize: 12.5 }}>
                    Your payment didn’t complete on this device. The claim frees automatically in 10 minutes and you can join again.
                  </p>
                )}
              </div>
            )}
            {mySeat?.paid && (
              <p className="dim" style={{ fontSize: 12.5, marginTop: 14 }}>
                You’re in. The battle starts the moment every seat is paid — keep this page open or come back to it.
              </p>
            )}
          </div>
          <p className="dim" style={{ fontSize: 12, lineHeight: 1.6, textAlign: "center" }}>
            Every player pays the same. All packs rip back-to-back; the highest insured-value card takes all{" "}
            {battle.seatsTotal}. Unfilled battles auto-refund in 24h. Cards are locked from payment to settlement.
          </p>
        </>
      )}

      {/* ---- ARENA ---- */}
      {showArena && (
        <>
          {/* center stage */}
          <div className="bt-stage sc-panel">
            {activeReveal && battle.seats[activeReveal.seatIdx]?.card ? (
              <StageReveal seat={battle.seats[activeReveal.seatIdx]!} startAt={activeReveal.startAt} packFront={art.front} packBack={art.back} />
            ) : crowned ? (
              <div className="bt-crown">
                <div className="bt-crown-title">WINNER</div>
                <div className="bt-crown-wallet">{short(battle.winnerWallet)}</div>
                <div className="bt-crown-total">
                  takes {battle.seats.length} cards · ${money(battle.seats.reduce((s, x) => s + (x.card?.insuredUsd ?? 0), 0))} insured
                </div>
                {battle.tieBreak && <div className="dim" style={{ fontSize: 11, marginTop: 8 }}>{battle.tieBreak}</div>}
              </div>
            ) : (
              <StageWaiting battle={battle} packFront={art.front} revealedUpTo={revealedUpTo} />
            )}
          </div>

          {/* seat columns */}
          <div className="bt-cols" style={{ gridTemplateColumns: `repeat(${battle.seatsTotal}, 1fr)` }}>
            {battle.seats.map((s, i) => (
              <SeatColumn
                key={s.idx}
                seat={s}
                isYou={!!user.address && s.wallet.toLowerCase() === user.address.toLowerCase()}
                revealed={i < revealedUpTo}
                isRippingNow={battle.status === "ripping" && i === battle.ripCursor}
                isWinner={crowned && i === battle.winnerSeat}
                lostTo={crowned && i !== battle.winnerSeat ? short(battle.winnerWallet) : undefined}
              />
            ))}
          </div>
        </>
      )}

      {/* ---- terminal-but-not-pretty states ---- */}
      {["void", "expired", "cancelled"].includes(battle.status) && (
        <div className="sc-panel" style={{ padding: "18px 20px", marginTop: 16 }}>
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
  );
}

/** Map a battle card onto the Card-ish shape revealStages expects. */
function stagesFor(seat: BattleSeatView) {
  const c = seat.card!;
  return revealStages({ name: c.name, year: "", grade: "", rarity: (c.rarity as Rarity) ?? "Rare" } as Pick<Card, "name" | "year" | "grade" | "rarity">);
}

/** The live cinematic for one seat — the same stack as a solo rip, keyed so PixiBlast
 *  (empty dep array by design) remounts per reveal. */
function StageReveal({ seat, startAt, packFront, packBack }: { seat: BattleSeatView; startAt: number; packFront: string; packBack: string }) {
  const c = seat.card!;
  const stages = stagesFor(seat);
  return (
    <div className="bt-cinema" key={`reveal-${seat.idx}`}>
      <div className="bt-cinema-who">
        {short(seat.wallet)}’s pack
      </div>
      <PixiBlast key={`blast-${seat.idx}`} startAt={startAt} />
      <PackOpen3D
        key={`pack-${seat.idx}`}
        cardFront={c.image ?? "/card-back.svg"}
        cardBack={c.back}
        front={packFront}
        back={packBack}
        startAt={startAt}
        flipAt={flipAtSec(stages.length)}
      />
      <RevealStages stages={stages} startAt={startAt} />
    </div>
  );
}

/** Between reveals: the armed pack + honest progress copy for whichever seat is ripping. */
function StageWaiting({ battle, packFront, revealedUpTo }: { battle: BattleView; packFront: string; revealedUpTo: number }) {
  // A void battle must not show a live "Working…" stage — refunds are in flight, not rips.
  if (battle.status === "void") {
    return (
      <div className="bt-waiting">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={packFront} alt="" className="bt-waiting-foil" style={{ animation: "none", opacity: 0.35, filter: "grayscale(1)" }} />
        <div className="bt-waiting-copy">
          <div style={{ fontSize: 11.5, fontWeight: 800, letterSpacing: "0.1em", textTransform: "uppercase", color: "var(--sc-text-dim)" }}>
            Battle voided
          </div>
          <div className="dim" style={{ fontSize: 13, marginTop: 6 }}>Refunds and card returns are in flight — details below.</div>
        </div>
      </div>
    );
  }
  const current = battle.seats[battle.ripCursor];
  const queued = battle.seats.slice(revealedUpTo).filter((s) => s.card).length; // arrived, not yet played
  const copy =
    battle.status === "settling" || battle.status === "settled"
      ? queued > 0
        ? "Revealing…"
        : "Settling — delivering the pot…"
      : current
        ? RIP_COPY[current.ripState] ?? "Working…"
        : "Starting…";
  return (
    <div className="bt-waiting">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={packFront} alt="" className="bt-waiting-foil" />
      <div className="bt-waiting-copy">
        <div style={{ fontSize: 11.5, fontWeight: 800, letterSpacing: "0.1em", textTransform: "uppercase", color: "var(--sc-red)" }}>
          {battle.status === "ripping" ? `Opening pack ${Math.min(battle.ripCursor + 1, battle.seatsTotal)} of ${battle.seatsTotal}` : "Battle"}
        </div>
        <div className="dim" style={{ fontSize: 13, marginTop: 6 }}>{copy}</div>
      </div>
    </div>
  );
}

function SeatColumn({
  seat,
  isYou,
  revealed,
  isRippingNow,
  isWinner,
  lostTo,
}: {
  seat: BattleSeatView;
  isYou: boolean;
  revealed: boolean;
  isRippingNow: boolean;
  isWinner: boolean;
  lostTo?: string;
}) {
  const c = seat.card;
  return (
    <div className={`bt-col${isWinner ? " bt-col-win" : ""}${isRippingNow ? " bt-col-hot" : ""}`}>
      <div className="bt-col-head">
        <span style={{ fontWeight: 700 }}>{short(seat.wallet)}</span>
        {isYou && <span className="bt-you">YOU</span>}
        {isWinner && <span className="bt-winchip">WINNER</span>}
      </div>
      {revealed && c ? (
        <div className="bt-card">
          {c.image ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={proxied(c.image)} alt="" className="bt-card-img" />
          ) : (
            <div className="bt-card-img bt-card-blank" />
          )}
          <div className="bt-card-name">{c.name}</div>
          <div className={`bt-card-val${isWinner ? " is-win" : ""}`}>${money(c.insuredUsd)}</div>
          {lostTo && <div className="bt-lost">→ {lostTo}</div>}
        </div>
      ) : (
        <div className="bt-card bt-card-pending">
          <div className="bt-card-img bt-card-blank">{isRippingNow ? <span className="bt-dot" /> : null}</div>
          <div className="dim" style={{ fontSize: 12 }}>{revealed ? "—" : c ? "revealing…" : isRippingNow ? "opening…" : "waiting"}</div>
        </div>
      )}
    </div>
  );
}
