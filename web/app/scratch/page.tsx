"use client";

// SCRATCH — the scratcher. Pay a flat $10 USDC for a ticket that plays for the front
// card of the prize rack: a REAL vaulted slab (~$150 max) escrowed in the PrizeVault
// before the ticket exists. Chainlink VRF resolves the ticket AFTER payment; the
// three.js scratch-off (ScratchTicket3D — the FLETCHER logo as the coin, foil over a
// 3x3 grid) is the reveal theater over that roll: three Pikachu OR three Charizard
// stickers = the slab is yours, claimable straight from the vault.
//
// Layout mirrors /grail and /hyper: full-bleed three.js stage with the play panel
// floating over it on the right. Before the contract is deployed the page renders a
// clearly-marked PREVIEW: a real CC card in the prize panel and test tickets so the
// scratcher is playable end-to-end.

import { useCallback, useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useAccount, usePublicClient, useWriteContract } from "wagmi";
import { ROBINHOOD_CHAIN_ID } from "@/lib/chain";
import { parseEventLogs } from "viem";
import UsdcLogo from "@/components/UsdcLogo";
import { fetchPrizeMeta, metaTrait, type PrizeMeta } from "@/lib/grail";
import { oddsIn, shortAddr, usdcAddress, usdcWhole, winPct, USDC_ABI } from "@/lib/hyperpack";
import {
  fetchSlabz,
  fetchSlabzTickets,
  slabzWorkerUrl,
  SLABZ_ABI,
  SLABZ_STATUS,
  type SlabzSnapshot,
  type SlabzTicket,
} from "@/lib/slabz";
import type { ScratchSession } from "@/components/ScratchTicket3D";
import styles from "./scratch.module.css";

const ScratchTicket3D = dynamic(() => import("@/components/ScratchTicket3D"), { ssr: false });

type Phase = "idle" | "approving" | "buying" | "rolling" | "claiming";

const ROLL_TIMEOUT_MS = 120_000; // VRF normally lands in seconds; stop waiting after 2 min

// Launch terms — the PREVIEW model until the contract is live (then the chain's numbers
// replace these). MUST match scripts/deploy-slabz.cjs: $10 ticket, ~$150 prize card,
// 50000 ppm = 5% = 1 in 20 (~75% RTP at $150).
const PREVIEW_TERMS = { ticketPriceUsdc: "10000000", winChancePpm: 50_000, valueUsd: 150 };

// Fallback prize card if CC is unreachable in PREVIEW.
const DEMO = { name: "2023 #199 Charizard ex Special Art", valueUsd: 150, grade: "PSA 10", set: "Pokémon", year: "2023", cardNo: "199" };

export default function ScratchPage() {
  const { address } = useAccount();
  const publicClient = usePublicClient({ chainId: ROBINHOOD_CHAIN_ID });
  const { writeContractAsync } = useWriteContract();

  const [snap, setSnap] = useState<SlabzSnapshot | null>(null);
  const [meta, setMeta] = useState<PrizeMeta | null>(null);
  const [demoCard, setDemoCard] = useState<{ name: string; grade: string; valueUsd: number; year: string | null; cardNo: string | null } | null>(null);
  const [mine, setMine] = useState<SlabzTicket[]>([]);
  const [phase, setPhase] = useState<Phase>("idle");
  const [session, setSession] = useState<ScratchSession | null>(null);
  const [liveTicket, setLiveTicket] = useState<SlabzTicket | null>(null); // the on-chain ticket behind the current session
  const [outcome, setOutcome] = useState<{ won: boolean; test: boolean } | null>(null);
  const [claimed, setClaimed] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showInfo, setShowInfo] = useState(false);
  const sessionKey = useRef(0);

  const workerUrl = slabzWorkerUrl();
  const live = !!snap && snap.prize.exists;

  // ---- poll the snapshot (front-of-rack prize + recent wins) ----
  useEffect(() => {
    if (!workerUrl) return;
    let alive = true;
    const tick = async () => {
      const s = await fetchSlabz(workerUrl);
      if (alive && s) setSnap(s);
    };
    void tick();
    const id = setInterval(tick, 5000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [workerUrl]);

  // ---- live prize art/meta ----
  useEffect(() => {
    if (!workerUrl || !live || !snap?.prize.tokenId) return;
    void fetchPrizeMeta(workerUrl, snap.prize.tokenId).then(setMeta);
  }, [workerUrl, live, snap?.prize.tokenId]);

  // PREVIEW mockup: borrow a REAL slab near the $150 prize cap from CC's live Pokémon
  // listings so the prize panel shows an actual card, not a placeholder.
  useEffect(() => {
    if (live || demoCard) return;
    let alive = true;
    (async () => {
      try {
        const r = await fetch(`/api/cc-market?category=Pokemon`, { cache: "force-cache" });
        if (!r.ok) return;
        const d = (await r.json()) as { listings?: { name: string; image: string; grade: string; priceUsd: number; insuredUsd?: number }[] };
        const best = [...(d.listings ?? [])]
          .filter((l) => l.image && (l.insuredUsd ?? l.priceUsd) <= 160)
          .sort((a, b) => Math.abs((a.insuredUsd ?? a.priceUsd) - 150) - Math.abs((b.insuredUsd ?? b.priceUsd) - 150))[0];
        if (alive && best) {
          setDemoCard({
            name: best.name,
            grade: best.grade,
            valueUsd: Math.round(best.insuredUsd ?? best.priceUsd),
            year: best.name.match(/\b(19|20)\d{2}\b/)?.[0] ?? null,
            cardNo: best.name.match(/#(\w+)/)?.[1] ?? null,
          });
        }
      } catch {
        /* CC unreachable — the DEMO stand-in stays */
      }
    })();
    return () => {
      alive = false;
    };
  }, [live, demoCard]);

  // ---- my ticket history ----
  const refreshMine = useCallback(async () => {
    if (!workerUrl || !address || !live) return;
    setMine(await fetchSlabzTickets(workerUrl, address));
  }, [workerUrl, address, live]);
  useEffect(() => void refreshMine(), [refreshMine, phase]);

  const startSession = useCallback((seed: number, won: boolean, ticket: SlabzTicket | null) => {
    sessionKey.current += 1;
    setOutcome(null);
    setClaimed(false);
    setNotice(null);
    setLiveTicket(ticket);
    setSession({ key: sessionKey.current, seed, won });
  }, []);

  // ---- BUY A TICKET: approve USDC once, buy, wait for the roll, then hand the player the foil ----
  const buy = useCallback(async () => {
    if (!snap || !address || !publicClient) return;
    setError(null);
    const cost = BigInt(snap.ticketPriceUsdc);
    const usdc = usdcAddress();
    try {
      // 1) one-time infinite USDC approval -> SlabzScratch (same rail as HyperPack entries)
      setPhase("approving");
      const readAllowance = async () =>
        (await publicClient.readContract({
          address: usdc,
          abi: USDC_ABI,
          functionName: "allowance",
          args: [address, snap.gameAddress],
        })) as bigint;
      if ((await readAllowance()) < cost) {
        const approveHash = await writeContractAsync({
          address: usdc,
          abi: USDC_ABI,
          functionName: "approve",
          args: [snap.gameAddress, (1n << 256n) - 1n],
          chainId: ROBINHOOD_CHAIN_ID,
        });
        await publicClient.waitForTransactionReceipt({ hash: approveHash });
        for (let i = 0; i < 15 && (await readAllowance()) < cost; i++) {
          await new Promise((r) => setTimeout(r, 1500));
        }
      }

      // 2) the ticket — pulls the USDC, locks the front card of the rack, requests randomness
      setPhase("buying");
      const hash = await writeContractAsync({
        address: snap.gameAddress,
        abi: SLABZ_ABI,
        functionName: "buyTicket",
        chainId: ROBINHOOD_CHAIN_ID,
      });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      const bought = parseEventLogs({ abi: SLABZ_ABI, logs: receipt.logs, eventName: "TicketBought" })[0];
      const ticketId = bought ? Number(bought.args.ticketId) : null;

      // 3) VRF is in flight — the ticket is "printing"; poll until the chain settles it
      setPhase("rolling");
      if (ticketId !== null) {
        const start = Date.now();
        while (Date.now() - start < ROLL_TIMEOUT_MS) {
          const t = (await publicClient.readContract({
            address: snap.gameAddress,
            abi: SLABZ_ABI,
            functionName: "tickets",
            args: [BigInt(ticketId)],
          })) as readonly [string, bigint, bigint, number, number, bigint, bigint, bigint, bigint, number];
          const status = SLABZ_STATUS[t[9]] ?? "none";
          if (status === "won" || status === "lost") {
            const ticket: SlabzTicket = {
              id: ticketId,
              player: t[0],
              priceUsdc: String(t[1]),
              prizeValueUsdc: String(t[2]),
              winChancePpm: Number(t[3]),
              prizeIndex: Number(t[4]),
              requestedAt: Number(t[5]),
              resolvedAt: Number(t[6]),
              roll: Number(t[8]),
              status,
            };
            // the on-chain roll seeds the grid — same ticket, same layout, every reload
            startSession(ticket.roll * 9301 + ticketId, status === "won", ticket);
            break;
          }
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
      setPhase("idle");
      void refreshMine();
    } catch (e) {
      setPhase("idle");
      const msg = e instanceof Error ? e.message : String(e);
      if (/user rejected|user denied|rejected the request/i.test(msg)) return;
      if (/rack empty/i.test(msg)) setError("The rack is empty — new slabs are being vaulted. Check back soon.");
      else if (/daily limit/i.test(msg)) setError("You've hit the daily ticket limit. It resets at midnight UTC.");
      else if (/transfer amount exceeds|insufficient/i.test(msg)) setError("Not enough USDG on Robinhood Chain for a ticket.");
      else if (/paused/i.test(msg)) setError("Scratch is paused right now.");
      else setError(msg.slice(0, 200));
    }
  }, [snap, address, publicClient, writeContractAsync, refreshMine, startSession]);

  // ---- claim a won slab straight from the vault ----
  const claim = useCallback(async () => {
    if (!snap || !liveTicket || !publicClient) return;
    setError(null);
    try {
      setPhase("claiming");
      const hash = await writeContractAsync({
        address: snap.gameAddress,
        abi: SLABZ_ABI,
        functionName: "claimPrize",
        args: [BigInt(liveTicket.id)],
        chainId: ROBINHOOD_CHAIN_ID,
      });
      await publicClient.waitForTransactionReceipt({ hash });
      setPhase("idle");
      setClaimed(true);
      setNotice("Slab claimed — the mirror card is yours. Hold it, sell it, or redeem the real card.");
    } catch (e) {
      setPhase("idle");
      const msg = e instanceof Error ? e.message : String(e);
      if (!/user rejected|user denied/i.test(msg)) setError(msg.slice(0, 200));
    }
  }, [snap, liveTicket, publicClient, writeContractAsync]);

  if (!workerUrl) {
    return (
      <div className="sc-container">
        <section className="sc-hero"><h1>Scratch</h1>
          <p className="sub">Worker not configured (NEXT_PUBLIC_WORKER_URL).</p></section>
      </div>
    );
  }

  // ---- display model: live rack when there is one, PREVIEW otherwise ----
  const show = live
    ? {
        preview: false,
        name: meta?.name ?? `Mirror #${snap!.prize.tokenId}`,
        valueUsd: Number(BigInt(snap!.prize.valueUsdc)) / 1e6,
        grade: metaTrait(meta, /grade/i),
        year: metaTrait(meta, /year|date/i),
        set: metaTrait(meta, /^set$/i),
        cardNo: metaTrait(meta, /card.*(#|number)/i),
        ticketPriceUsdc: snap!.ticketPriceUsdc,
        ppm: snap!.prize.winChancePpm,
        rack: snap!.availableCount,
      }
    : {
        preview: true,
        name: demoCard?.name ?? DEMO.name,
        valueUsd: demoCard?.valueUsd ?? DEMO.valueUsd,
        grade: demoCard?.grade ?? DEMO.grade,
        year: demoCard?.year ?? DEMO.year,
        set: DEMO.set,
        cardNo: demoCard?.cardNo ?? DEMO.cardNo,
        ticketPriceUsdc: PREVIEW_TERMS.ticketPriceUsdc,
        ppm: PREVIEW_TERMS.winChancePpm,
        rack: 0,
      };

  const busyLabel =
    phase === "approving" ? "APPROVING USDC…"
    : phase === "buying" ? "BUYING TICKET…"
    : phase === "rolling" ? "PRINTING TICKET…"
    : phase === "claiming" ? "CLAIMING…"
    : null;

  const scratching = !!session && !outcome;
  const canBuy = live && snap!.open && !!address && phase === "idle" && !scratching;

  const specRows: [string, string | null][] = [
    ["Grade", show.grade],
    ["Year", show.year],
    ["Set", show.set],
    ["Card #", show.cardNo],
  ];

  const dealTest = (won: boolean) => startSession(Math.floor(Math.random() * 2 ** 31), won, null);

  return (
    <>
      {/* ---- the stage: full-bleed scratcher with the panel floating over it ---- */}
      <div className={styles.fullStage}>
        <div className={styles.canvasFill}>
          <ScratchTicket3D
            session={session}
            onOutcome={(won) => setOutcome({ won, test: !liveTicket })}
          />
          <div className={styles.vignette} />
        </div>

        <div className={styles.panel}>
          <div className={styles.gameTag}>Scratch</div>
          <h1 className={styles.panelTitle}>
            Scratch The Slab
            <button className={styles.infoBtn} aria-label="How it works" onClick={() => setShowInfo(true)}>?</button>
          </h1>

          <div className={styles.card}>
            <div className={styles.valueLabel}>Current Prize{show.preview && " (preview)"}</div>
            <div className={styles.valueRow}>
              <UsdcLogo size={34} />
              <span className={styles.valueNum}>{show.valueUsd ? show.valueUsd.toLocaleString() : "—"}</span>
            </div>

            <div className={styles.nameRow}>
              <div>
                <div className={styles.cardName}>{show.name}</div>
                {show.set && <div className={styles.cardSet}>{show.set}</div>}
              </div>
              {show.grade && <span className={styles.gradePill}>{show.grade}</span>}
            </div>

            <div className={styles.specs}>
              {specRows.filter(([, v]) => v).map(([k, v]) => (
                <div key={k} className={styles.specRow}><span>{k}</span><b>{v}</b></div>
              ))}
            </div>
          </div>

          <div className={styles.card}>
            <div className={styles.terms}>
              <div className={styles.term}><b>{usdcWhole(show.ticketPriceUsdc)}</b><span>Per ticket</span></div>
              <div className={styles.term}><b>{winPct(show.ppm)}</b><span>Win chance</span></div>
              <div className={styles.term}><b>{oddsIn(show.ppm)}</b><span>The odds</span></div>
            </div>
          </div>

          <div className={styles.cta}>
            <button className={styles.buyBtn} disabled={!canBuy} onClick={() => void buy()}>
              <span className={styles.buyIcon}>✦</span>
              <span className={styles.buyText}>
                <b>{busyLabel ?? (scratching ? "SCRATCH YOUR TICKET" : `BUY A TICKET — ${usdcWhole(show.ticketPriceUsdc)}`)}</b>
                <i>{scratching ? "Drag the logo across the foil." : "Match 3 Pikachu or 3 Charizard. Win the slab."}</i>
              </span>
            </button>
            {live && !address && <p className={styles.hint}>Connect your wallet to play.</p>}
            {live && !snap!.open && snap!.closedReason === "rack empty" && (
              <p className={styles.hint}>The rack is empty — new slabs are being vaulted.</p>
            )}
            {show.preview && <p className={styles.hint}>PREVIEW — the contract isn&apos;t live yet. These are the launch terms; deal a test ticket below to try the scratcher.</p>}
          </div>

          {outcome && (
            <div className={`${styles.resultBanner} ${outcome.won ? styles.resultWin : styles.resultLoss}`}>
              {outcome.won ? (
                <>
                  <b className={styles.resultHead}>THREE OF A KIND. THE SLAB IS YOURS.</b>
                  {outcome.test ? (
                    <p>The vault would release the card to your wallet. <span className="sub">(test mode)</span></p>
                  ) : claimed ? (
                    <p>Claimed — the mirror card is in your <a href="/inventory">Inventory</a>. Hold it, sell it, or redeem the real slab.</p>
                  ) : (
                    <>
                      <p>Your slab is waiting in the vault — it was escrowed before your ticket existed, so it can&apos;t go anywhere but your wallet.</p>
                      <button className={styles.claimBtn} disabled={phase !== "idle"} onClick={() => void claim()}>
                        {phase === "claiming" ? "CLAIMING…" : "CLAIM THE SLAB"}
                      </button>
                    </>
                  )}
                </>
              ) : (
                <>
                  <b className={styles.resultHead}>No match.</b>
                  <p>
                    {liveTicket ? (
                      <>Rolled <span className="mono">{liveTicket.roll.toLocaleString()}</span> — needed under{" "}
                      <span className="mono">{liveTicket.winChancePpm.toLocaleString()}</span> of 1,000,000. Chainlink VRF, verifiable on-chain.</>
                    ) : (
                      <>The card goes back to the rack for the next ticket. <span className="sub">(test mode)</span></>
                    )}
                  </p>
                </>
              )}
              <button className={styles.resultClose} aria-label="Dismiss" onClick={() => { setOutcome(null); setSession(null); setLiveTicket(null); }}>✕</button>
            </div>
          )}
          {notice && <p className={styles.notice}>{notice}</p>}
          {error && <p className={styles.error}>{error}</p>}

          {live && snap!.recentWins.length > 0 && (
            <div className={styles.card}>
              <div className={styles.feedHead}>Recent wins</div>
              <ul className={styles.feed}>
                {snap!.recentWins.slice(0, 4).map((w) => (
                  <li key={w.id}>
                    <span className="mono">{shortAddr(w.player)}</span>
                    <span>scratched a <b>{usdcWhole(w.prizeValueUsdc)}</b> slab for {usdcWhole(w.priceUsdc)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {show.preview && (
            <div className={styles.testRow}>
              <button className={styles.testBtn} onClick={() => dealTest(true)}>Deal a winner</button>
              <button className={styles.testBtn} onClick={() => dealTest(false)}>Deal a loser</button>
              {(session || outcome) && (
                <button className={styles.testBtn} onClick={() => { setSession(null); setOutcome(null); setLiveTicket(null); }}>Reset</button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* ---- how it works (+ your tickets) ---- */}
      {showInfo && (
        <div className={styles.infoOverlay} onClick={() => setShowInfo(false)}>
          <div className={styles.infoModal} onClick={(e) => e.stopPropagation()}>
            <div className={styles.infoHead}>
              <b>How SCRATCH works</b>
              <button className={styles.infoClose} aria-label="Close" onClick={() => setShowInfo(false)}>✕</button>
            </div>
            <ol className={styles.infoSteps}>
              <li>Every ticket plays for the front card of the rack — a REAL vaulted slab, escrowed in the PrizeVault contract <b>before</b> your ticket exists.</li>
              <li>Pay {usdcWhole(show.ticketPriceUsdc)} USDC. The card, its value and your odds are frozen onto your ticket on-chain — a re-stock never moves a live ticket.</li>
              <li>Chainlink VRF rolls your number AFTER payment. The scratch grid is the reveal: three matching stickers — Pikachu or Charizard — means the roll won. Nobody — us included — can see or steer a roll.</li>
              <li>Win and you claim the mirror card straight from the vault: hold it, sell it, or redeem the real slab. No fulfillment step — the card was already on Robinhood Chain, in escrow.</li>
              <li>Miss and the card goes back to the front of the rack for the next ticket.</li>
              <li>If the rack is empty, tickets are refused — never the other way around.</li>
            </ol>
            <div className={styles.stats}>
              <div className={styles.stat}><b>{usdcWhole(show.ticketPriceUsdc)}</b><span>Per ticket</span></div>
              <div className={styles.stat}><b>{winPct(show.ppm)} ({oddsIn(show.ppm)})</b><span>Win chance</span></div>
              <div className={styles.stat}><b>${show.valueUsd?.toLocaleString() ?? "—"}</b><span>Current prize</span></div>
              <div className={styles.stat}><b>{live ? snap!.availableCount.toLocaleString() : "—"}</b><span>Slabs in the rack</span></div>
            </div>

            {address && mine.length > 0 && (
              <>
                <div className={styles.feedHead} style={{ marginTop: 16 }}>Your tickets</div>
                <ul className={styles.feed}>
                  {mine.map((t) => (
                    <li key={t.id}>
                      <span>{usdcWhole(t.priceUsdc)} → {usdcWhole(t.prizeValueUsdc)} slab</span>
                      {t.status === "pending" ? (
                        <b className={styles.tagPending}>printing…</b>
                      ) : t.status === "lost" ? (
                        <span className="sub">no match ({t.roll.toLocaleString()} vs {t.winChancePpm.toLocaleString()})</span>
                      ) : (
                        <b className={styles.tagWin}>WON{t.status === "claimed" ? " — claimed" : " — in the vault"}</b>
                      )}
                    </li>
                  ))}
                </ul>
              </>
            )}

            <p className={styles.legal}>
              Odds, ticket prices, prize escrow, and randomness are enforced and verifiable on-chain (the SCRATCH
              game contract on Robinhood Chain, Chainlink VRF v2.5; prizes escrowed in PrizeVault before sale). The scratch surface is a reveal of
              an already-resolved roll — losing tickets receive nothing. 18+ only. Void where prohibited; a free-entry
              route is available where required. Play responsibly.
            </p>
          </div>
        </div>
      )}
    </>
  );
}
