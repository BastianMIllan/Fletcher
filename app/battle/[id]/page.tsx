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
import { MACHINES, packArt, usd } from "@/lib/engine";
import { revealStages, flipAtSec, revealAtMs } from "@/lib/reveal-stages";
import type { Card, Rarity } from "@/lib/types";
import RevealStages from "@/components/RevealStages";
import type { ArenaPhase, ArenaSeat } from "@/components/BattleArena3D";
import {
  ripLiveConfig,
  fetchBattle,
  postBattleCancel,
  battleCancelMessage,
  type BattleView,
  type BattleSeatView,
} from "@/lib/rip-live";

const BattleArena3D = dynamic(() => import("@/components/BattleArena3D"), { ssr: false });
const PackOpen3D = dynamic(() => import("@/components/PackOpen3D"), { ssr: false });
const PixiBlast = dynamic(() => import("@/components/PixiBlast"), { ssr: false });

const short = (a?: string) => (a && a.length > 9 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a ?? "—");
const money = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 0 });
/** Same proxying PackOpen3D's SRC helper does — preloading the RAW url would warm the wrong
 *  cache entry and the 3D card face would still fetch cold at reveal time. */
const proxied = (u?: string) => (u && !u.startsWith("/") ? `/api/img?u=${encodeURIComponent(u)}` : u);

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

  // ---- reveal choreography state ----
  const [revealedUpTo, setRevealedUpTo] = useState(0); // seats whose cinematic has FINISHED locally
  const [activeReveal, setActiveReveal] = useState<{ seatIdx: number; startAt: number } | null>(null);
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

  // Advance the reveal queue. startedFor guards double-starts (poll re-renders + StrictMode).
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
      }, revealAtMs(stages.length) + 600);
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
  const allRevealed = revealedUpTo >= battle.seats.length;
  const crowned = battle.status === "settled" && allRevealed;
  const depositUsd = Number(battle.depositUsdc) / 1e6;

  // ---- what the 3D world sees ----
  const arenaSeats: ArenaSeat[] = battle.seats.map((s, i) => ({
    wallet: s.wallet,
    revealed: i < revealedUpTo && !!s.card,
    cardImage: s.card?.image,
    cardBack: s.card?.back,
    rarity: s.card?.rarity,
  }));
  const arenaPhase: ArenaPhase = activeReveal ? "revealing" : crowned ? "settled" : battle.status === "void" ? "void" : "waiting";
  const hotSeat = activeReveal ? activeReveal.seatIdx : battle.status === "ripping" ? battle.ripCursor : -1;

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
        {/* ---- header ---- */}
        <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 14, flexWrap: "wrap" }}>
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

        {err && <p style={{ color: "var(--sc-red)", fontSize: 13, margin: "0 0 12px", lineHeight: 1.5 }}>{err}</p>}

        {/* ---- THE STAGE ---- */}
        <div className="bt-main">
          <BattleArena3D
            seats={arenaSeats}
            seatsTotal={battle.seatsTotal}
            packFront={art.front}
            phase={arenaPhase}
            hotSeat={hotSeat}
            winnerSeat={battle.winnerSeat}
          />

          {/* per-seat reveal cinematic — full-bleed on top, world dims underneath */}
          {activeReveal && battle.seats[activeReveal.seatIdx]?.card && (
            <StageReveal
              seat={battle.seats[activeReveal.seatIdx]!}
              startAt={activeReveal.startAt}
              packFront={art.front}
              packBack={art.back}
            />
          )}

          {/* the crown — floats over the orbiting cards */}
          {crowned && !activeReveal && (
            <div className="bt-crown-overlay">
              <div className="bt-crown">
                <div className="bt-crown-title">WINNER</div>
                <div className="bt-crown-wallet">{short(battle.winnerWallet)}</div>
                <div className="bt-crown-total">
                  takes {battle.seats.length} cards · ${money(battle.seats.reduce((s, x) => s + (x.card?.insuredUsd ?? 0), 0))} insured
                </div>
                {battle.tieBreak && <div className="dim" style={{ fontSize: 11, marginTop: 8 }}>{battle.tieBreak}</div>}
              </div>
            </div>
          )}

          {/* status pill */}
          {pill && !activeReveal && <div className="bt-pill">{pill}</div>}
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
                    <img src={proxied(s.card.image)} alt="" className="bt-srow-thumb" />
                  ) : (
                    <div className="bt-srow-thumb bt-srow-thumb-blank">
                      {s ? (hotSeat === i ? <span className="bt-dot" /> : null) : "+"}
                    </div>
                  )}
                  <div className="bt-srow-body">
                    <div className="bt-srow-name">
                      {s ? short(s.wallet) : "Open seat"}
                      {isYou && <span className="bt-you">YOU</span>}
                      {isWinner && <span className="bt-winchip">WINNER</span>}
                    </div>
                    <div className="bt-srow-sub dim">
                      {!s
                        ? usd(battle.priceUsd)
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
              <p className="dim" style={{ fontSize: 11, margin: "8px 0 0", textAlign: "center" }}>
                = {usd(battle.priceUsd)} pack + bridge buffer, in USDG
              </p>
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

          {/* pinned to the panel's bottom — the rules, always visible, never floating */}
          <p className="dim" style={{ fontSize: 11, lineHeight: 1.55, margin: "auto 2px 0", paddingTop: 14 }}>
            Highest insured-value card takes all {battle.seatsTotal}. Cards are locked from payment to settlement.
            Unfilled battles auto-refund in 24h.
          </p>
        </aside>
    </div>
  );
}

/** Map a battle card onto the Card-ish shape revealStages expects. */
function stagesFor(seat: BattleSeatView) {
  const c = seat.card!;
  return revealStages({ name: c.name, year: "", grade: "", rarity: (c.rarity as Rarity) ?? "Rare" } as Pick<Card, "name" | "year" | "grade" | "rarity">);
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
