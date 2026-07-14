"use client";

// HYPER PACK — pay a small entry for a posted-odds chance at a full pack. Five tiers map
// 1:1 to the real CC machines ($25/$50/$100/$250/$1000). Every ticket's odds are frozen
// on-chain at purchase and rolled from a FUTURE BLOCK HASH after payment; a win locks the pack's
// full cost in the contract before the roll even happens (lock-before-roll solvency), and
// the worker delivers it as a REAL pack rip to the winner's wallet.
//
// Layout mirrors /grail: full-bleed three.js stage (the five tier packs orbiting a dais —
// HyperCarousel3D) with the tier panel floating over it on the right. Before the contract
// is deployed the page renders the launch tiers as a clearly-marked PREVIEW.

import { useCallback, useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useAccount, usePublicClient, useWriteContract } from "wagmi";
import { ROBINHOOD_CHAIN_ID } from "@/lib/chain";
import { parseEventLogs } from "viem";
import UsdcLogo from "@/components/UsdcLogo";
import { getMachine, packArt } from "@/lib/engine";
import {
  fetchHyper,
  fetchHyperEntries,
  hyperWorkerUrl,
  oddsIn,
  shortAddr,
  usdcAddress,
  usdcWhole,
  winPct,
  HYPERPACK_ABI,
  HYPER_STATUS,
  USDC_ABI,
  type HyperEntry,
  type HyperSnapshot,
  type HyperTier,
} from "@/lib/hyperpack";
import styles from "./hyper.module.css";

const HyperCarousel3D = dynamic(() => import("@/components/HyperCarousel3D"), { ssr: false });
const PackSpin3D = dynamic(() => import("@/components/PackSpin3D"), { ssr: false });

type Phase = "idle" | "approving" | "entering" | "rolling";
type Result = { entry: HyperEntry; tier: HyperTier } | null;

const ROLL_TIMEOUT_MS = 120_000; // the roll normally lands in seconds; stop spinning after 2 min

// Launch tiers — the PREVIEW model until the contract is live (then the chain's numbers
// replace these). MUST match scripts/deploy-hyperpack.cjs.
const PREVIEW_TIERS: HyperTier[] = [
  { id: 1, entryCostUsdc: "5000000", packCostUsdc: "25000000", winChancePpm: 160_000, maxEntriesPerWalletDay: 0, paused: false, open: false, closedReason: "preview", machineSlug: "pokemon_25" },
  { id: 2, entryCostUsdc: "20000000", packCostUsdc: "50000000", winChancePpm: 280_000, maxEntriesPerWalletDay: 0, paused: false, open: false, closedReason: "preview", machineSlug: "pokemon_50" },
  { id: 3, entryCostUsdc: "50000000", packCostUsdc: "100000000", winChancePpm: 350_000, maxEntriesPerWalletDay: 0, paused: false, open: false, closedReason: "preview", machineSlug: "firegrass_100" },
  { id: 4, entryCostUsdc: "100000000", packCostUsdc: "250000000", winChancePpm: 280_000, maxEntriesPerWalletDay: 0, paused: false, open: false, closedReason: "preview", machineSlug: "pokemon_250" },
  { id: 5, entryCostUsdc: "300000000", packCostUsdc: "1000000000", winChancePpm: 210_000, maxEntriesPerWalletDay: 0, paused: false, open: false, closedReason: "preview", machineSlug: "pokemon_1000" },
];

// Which tiers are actually launched — every other tier renders "Coming soon" (visible but unplayable),
// so we open tiers one at a time as the pool grows. Comma-separated ids via env; default: tier 1 only.
// Keep this in sync with the on-chain paused state (deploy: HYPER_OPEN_TIERS).
const LAUNCHED_TIERS = new Set(
  (process.env.NEXT_PUBLIC_HYPER_LIVE_TIERS || "1,2")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0),
);

export default function HyperPackPage() {
  const { address } = useAccount();
  const publicClient = usePublicClient({ chainId: ROBINHOOD_CHAIN_ID });
  const { writeContractAsync } = useWriteContract();

  const [snap, setSnap] = useState<HyperSnapshot | null>(null);
  const [mine, setMine] = useState<HyperEntry[]>([]);
  const [phase, setPhase] = useState<Phase>("idle");
  const [activeTier, setActiveTier] = useState<number | null>(null);
  const [result, setResult] = useState<Result>(null);
  const [error, setError] = useState<string | null>(null);
  const [showInfo, setShowInfo] = useState(false);
  const [confirmTier, setConfirmTier] = useState<HyperTier | null>(null);

  const workerUrl = hyperWorkerUrl();
  const live = !!snap && snap.tiers.length > 0;
  const tiers = live ? snap!.tiers : PREVIEW_TIERS;

  // ---- poll the snapshot (pool + tiers + recent wins) ----
  useEffect(() => {
    if (!workerUrl) return;
    let alive = true;
    const tick = async () => {
      const s = await fetchHyper(workerUrl);
      if (alive && s) setSnap(s);
    };
    void tick();
    const id = setInterval(tick, 5000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [workerUrl]);

  // No entry gate on inventory: a player can ALWAYS enter. Low CC stock is handled at
  // fulfillment — a win rips as soon as the machine restocks (usually within the hour), and
  // if it stays down the contract/worker pays the full pack cost in USDG. A win is never lost.

  // ---- my ticket history ----
  const refreshMine = useCallback(async () => {
    if (!workerUrl || !address || !live) return;
    setMine(await fetchHyperEntries(workerUrl, address));
  }, [workerUrl, address, live]);
  useEffect(() => void refreshMine(), [refreshMine, phase]);

  // ---- ENTER a tier: approve USDC once, enter, then watch the roll resolve ----
  const enter = useCallback(
    async (tier: HyperTier) => {
      if (!snap || !address || !publicClient) return;
      setError(null);
      setResult(null);
      setActiveTier(tier.id);
      const cost = BigInt(tier.entryCostUsdc);
      const usdc = usdcAddress();
      try {
        // 1) one-time infinite USDC approval -> HyperPack (same rail as Intake deposits)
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

        // 2) the entry itself — pulls the USDC, locks the pack cost, requests randomness
        setPhase("entering");
        const hash = await writeContractAsync({
          address: snap.gameAddress,
          abi: HYPERPACK_ABI,
          functionName: "enter",
          args: [tier.id],
          chainId: ROBINHOOD_CHAIN_ID,
        });
        const receipt = await publicClient.waitForTransactionReceipt({ hash });
        const placed = parseEventLogs({ abi: HYPERPACK_ABI, logs: receipt.logs, eventName: "EntryPlaced" })[0];
        const entryId = placed ? Number(placed.args.entryId) : null;

        // 3) the roll is in flight — poll OUR entry until the chain says win/lose
        setPhase("rolling");
        if (entryId !== null) {
          const start = Date.now();
          while (Date.now() - start < ROLL_TIMEOUT_MS) {
            const e = (await publicClient.readContract({
              address: snap.gameAddress,
              abi: HYPERPACK_ABI,
              functionName: "entries",
              args: [BigInt(entryId)],
            })) as readonly [string, number, bigint, bigint, number, bigint, bigint, bigint, bigint, number];
            const status = HYPER_STATUS[e[9]] ?? "none";
            if (status !== "pending" && status !== "none") {
              setResult({
                entry: {
                  id: entryId,
                  player: e[0],
                  tierId: Number(e[1]),
                  entryCostUsdc: String(e[2]),
                  packCostUsdc: String(e[3]),
                  winChancePpm: Number(e[4]),
                  requestedAt: Number(e[5]),
                  resolvedAt: Number(e[6]),
                  roll: Number(e[8]),
                  status,
                },
                tier,
              });
              break;
            }
            await new Promise((r) => setTimeout(r, 2000));
          }
        }
        setPhase("idle");
        setActiveTier(null);
        void refreshMine();
      } catch (e) {
        setPhase("idle");
        setActiveTier(null);
        const msg = e instanceof Error ? e.message : String(e);
        if (/user rejected|user denied|rejected the request/i.test(msg)) return;
        if (/pool refilling/i.test(msg)) setError("This tier's prize pool is refilling — it re-opens as entries build it back up.");
        else if (/daily limit/i.test(msg)) setError("You've hit this tier's daily entry limit. It resets at midnight UTC.");
        else if (/transfer amount exceeds|insufficient/i.test(msg)) setError("Not enough USDG on Robinhood Chain for this entry.");
        else if (/paused/i.test(msg)) setError("This tier is paused right now.");
        else setError(msg.slice(0, 200));
      }
    },
    [snap, address, publicClient, writeContractAsync, refreshMine]
  );

  // ---- roll ceremony: ramp the pack-spin speed toward a target (via a ref — no per-frame re-render).
  // Idle spins soft (1); the wind-up nudges it; the roll blurs it fast; a win keeps it spinning; a
  // loss settles it back down.
  const spinRef = useRef(1);
  useEffect(() => {
    const resWon = result?.entry.status === "won" || result?.entry.status === "collected" || result?.entry.status === "cashed_out";
    const target = result ? (resWon ? 9 : 1.2) : phase === "rolling" ? 16 : phase === "entering" || phase === "approving" ? 3 : 1;
    let raf = 0;
    const step = () => {
      spinRef.current += (target - spinRef.current) * 0.05;
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [phase, result]);

  if (!workerUrl) {
    return (
      <div className="sc-container">
        <section className="sc-hero"><h1>Hyper <span className="grad">Pack</span></h1>
          <p className="sub">Worker not configured (NEXT_PUBLIC_WORKER_URL).</p></section>
      </div>
    );
  }

  const poolUsd = live ? Number(BigInt(snap!.pool.balanceUsdc)) / 1e6 : null;
  const won = result?.entry.status === "won" || result?.entry.status === "collected" || result?.entry.status === "cashed_out";

  const carouselPacks = tiers.map((t) => {
    const m = getMachine(t.machineSlug);
    const art = packArt(t.machineSlug);
    return {
      front: art.front,
      back: art.back,
      name: m?.name ?? t.machineSlug,
      deal: `WORTH ${usdcWhole(t.packCostUsdc)} · PLAY ${usdcWhole(t.entryCostUsdc)}`,
    };
  });

  return (
    <>
      {/* ---- the stage: full-bleed carousel with the panel floating over it ---- */}
      <div className={styles.fullStage}>
        <div className={styles.canvasFill}>
          <HyperCarousel3D packs={carouselPacks} />
          <div className={styles.vignette} />
        </div>

        <div className={styles.panel}>
          <div className={styles.gameTag}>Hyper Pack</div>
          <h1 className={styles.panelTitle}>
            Rip The Odds
            <button className={styles.infoBtn} aria-label="How it works" onClick={() => setShowInfo(true)}>?</button>
          </h1>

          <div className={styles.card}>
            <div className={styles.valueLabel}>Prize Pool — On-Chain{!live && " (preview)"}</div>
            <div className={styles.valueRow}>
              <UsdcLogo size={30} />
              <span className={styles.valueNum}>{poolUsd !== null ? poolUsd.toLocaleString("en-US", { maximumFractionDigits: 0 }) : "—"}</span>
            </div>
            <p className={styles.poolNote}>
              Every prize locks in the contract <b>before</b> your roll. The house can&apos;t owe what it can&apos;t pay.
            </p>
          </div>

          <div className={styles.card}>
            {tiers.map((t) => {
              const m = getMachine(t.machineSlug);
              const busy = activeTier === t.id && phase !== "idle";
              const comingSoon = !LAUNCHED_TIERS.has(t.id);
              const label =
                activeTier === t.id && phase === "approving" ? "APPROVING…"
                : activeTier === t.id && phase === "entering" ? "ENTERING…"
                : activeTier === t.id && phase === "rolling" ? "ROLLING…"
                : usdcWhole(t.entryCostUsdc);
              return (
                <div key={t.id} className={styles.tierRow} style={comingSoon ? { opacity: 0.5 } : undefined}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img className={styles.tierThumb} src={packArt(t.machineSlug).front} alt={m?.name ?? t.machineSlug} />
                  <span className={styles.tierInfo}>
                    <b>{m?.name ?? t.machineSlug}</b>
                    <i>{usdcWhole(t.packCostUsdc)} pack · {winPct(t.winChancePpm)} win ({oddsIn(t.winChancePpm)})</i>
                  </span>
                  <button
                    className={styles.tierBtn}
                    disabled={comingSoon || phase !== "idle"}
                    onClick={() => { if (!comingSoon) setConfirmTier(t); }}
                  >
                    {comingSoon ? "Coming soon" : busy ? label : usdcWhole(t.entryCostUsdc)}
                  </button>
                </div>
              );
            })}
            {live && !address && <p className={styles.hint}>Connect your wallet to play.</p>}
            {!live && <p className={styles.hint}>PREVIEW — the contract isn&apos;t live yet. These are the launch tiers and odds.</p>}
          </div>

          {error && <p className={styles.error}>{error}</p>}

          {live && snap!.recentWins.length > 0 && (
            <div className={styles.card}>
              <div className={styles.feedHead}>Recent hits</div>
              <ul className={styles.feed}>
                {snap!.recentWins.slice(0, 4).map((w) => (
                  <li key={w.id}>
                    <span className="mono">{shortAddr(w.player)}</span>
                    <span>hit the <b>{usdcWhole(w.packCostUsdc)}</b> pack for {usdcWhole(w.entryCostUsdc)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>

      {/* ---- the bet, spelled out: RIP IT or CANCEL ---- */}
      {confirmTier && (() => {
        const t = confirmTier;
        const m = getMachine(t.machineSlug);
        const art = packArt(t.machineSlug);
        const rolling = phase === "approving" || phase === "entering" || phase === "rolling";
        const showResult = !!result && result.tier.id === t.id;
        const blocked = !live ? "Launching soon — the contract isn't live yet."
          : !address ? "Connect your wallet first."
          : !t.open && t.closedReason === "pool refilling" ? "Pool refilling — this tier re-opens as entries rebuild it."
          : !t.open ? "This tier is closed right now."
          : null;
        // Money is committed once the roll is in flight — no dismiss until it lands.
        const dismiss = () => { if (!rolling) { setConfirmTier(null); setResult(null); setError(null); } };
        const rollLabel = phase === "approving" ? "Approving…" : phase === "entering" ? "Placing your entry…" : "Rolling…";
        return (
          <div className={styles.infoOverlay} onClick={dismiss}>
            <div className={styles.confirmModal} onClick={(e) => e.stopPropagation()}>
              <div className={`${styles.confirmStage} ${showResult ? (won ? styles.stageWin : styles.stageLoss) : ""}`}>
                <PackSpin3D front={art.front} back={art.back} spinRef={spinRef} />
              </div>
              <div className={styles.confirmBody}>
                <div className={styles.gameTag}>Hyper Pack</div>

                {showResult ? (
                  won ? (
                    <>
                      <h2 className={styles.winHead}>YOU HIT THE {usdcWhole(result.entry.packCostUsdc)} PACK</h2>
                      <p className={styles.confirmCopy}>
                        Your pack is ripping now — the graded card lands in your <a href="/inventory">Inventory</a> in
                        about a minute. If it ever stalls past 24h, you can withdraw the full pack cost in USDG yourself.
                      </p>
                      <button className={styles.ripBtn} onClick={dismiss}>NICE</button>
                    </>
                  ) : (
                    <>
                      <h2 className={styles.confirmName}>Better luck next time</h2>
                      <p className={styles.confirmCopy}>
                        Rolled <span className="mono">{result.entry.roll.toLocaleString()}</span> — needed under{" "}
                        <span className="mono">{result.entry.winChancePpm.toLocaleString()}</span> of 1,000,000. Drawn
                        from the block hash after your entry, verifiable on-chain.
                      </p>
                      <button className={styles.ripBtn} onClick={dismiss}>TRY AGAIN</button>
                    </>
                  )
                ) : rolling ? (
                  <>
                    <h2 className={styles.confirmName}>{rollLabel}</h2>
                    <p className={styles.confirmCopy}>
                      Your number is being drawn from the block hash after payment. Nobody, us included, can steer it.
                    </p>
                  </>
                ) : (
                  <>
                    <h2 className={styles.confirmName}>{m?.name ?? t.machineSlug}</h2>
                    <div className={styles.confirmSpecs}>
                      <div className={styles.confirmSpecRow}><span>You pay</span><b>{usdcWhole(t.entryCostUsdc)}</b></div>
                      <div className={styles.confirmSpecRow}><span>Win chance</span><b>{winPct(t.winChancePpm)} ({oddsIn(t.winChancePpm)})</b></div>
                      <div className={styles.confirmSpecRow}><span>Prize</span><b>{usdcWhole(t.packCostUsdc)} pack rip</b></div>
                      <div className={styles.confirmSpecRow}><span>You receive</span><b>Real graded card · Robinhood mirror</b></div>
                      <div className={styles.confirmSpecRow}><span>Randomness</span><b>On-chain block hash, after payment</b></div>
                    </div>
                    <p className={styles.confirmCopy}>
                      Hit and the pack rips automatically to your wallet, with the normal 72h instant-sell window.
                      Miss and you get nothing.
                    </p>
                    {blocked && <p className={styles.confirmBlocked}>{blocked}</p>}
                    <button className={styles.ripBtn} disabled={!!blocked} onClick={() => void enter(t)}>
                      RIP IT — {usdcWhole(t.entryCostUsdc)}
                    </button>
                    <button className={styles.cancelBtn} onClick={dismiss}>CANCEL</button>
                  </>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {/* ---- how it works (+ your tickets) ---- */}
      {showInfo && (
        <div className={styles.infoOverlay} onClick={() => setShowInfo(false)}>
          <div className={styles.infoModal} onClick={(e) => e.stopPropagation()}>
            <div className={styles.infoHead}>
              <b>How HYPER PACK works</b>
              <button className={styles.infoClose} aria-label="Close" onClick={() => setShowInfo(false)}>✕</button>
            </div>
            <ol className={styles.infoSteps}>
              <li>Pick a tier and pay the entry in USDG. The odds you see are frozen onto your ticket on-chain.</li>
              <li>Before your roll even starts, the contract locks the pack&apos;s <b>full cost</b> from the prize pool. If the pool can&apos;t cover a prize, entries are refused — never the other way around.</li>
              <li>Your number is rolled AFTER payment from the hash of the next block, which is unknown at entry. Under the threshold = you win the pack. Nobody, us included, can see or steer a roll.</li>
              <li>A win rips the real CC machine automatically with you as the recipient: full pack-opening, real graded card, normal 72h instant-sell window.</li>
              <li>You can always enter, even if a machine is briefly low at CC. If your pack hits while it&apos;s low, the rip lands the moment it restocks (usually within the hour); if it somehow stays down, your win pays out the full pack cost in USDG instead.</li>
              <li>If we ever fail to deliver within 24h, the contract lets you withdraw the locked pack cost in USDG yourself. A won prize cannot be stranded.</li>
            </ol>
            <div className={styles.oddsTable}>
              {tiers.map((t) => (
                <div key={t.id} className={styles.oddsRow}>
                  <span>{usdcWhole(t.entryCostUsdc)} → {usdcWhole(t.packCostUsdc)} pack ({getMachine(t.machineSlug)?.name ?? t.machineSlug})</span>
                  <b>{winPct(t.winChancePpm)} ({oddsIn(t.winChancePpm)})</b>
                </div>
              ))}
            </div>

            {address && mine.length > 0 && (
              <>
                <div className={styles.feedHead} style={{ marginTop: 16 }}>Your tickets</div>
                <ul className={styles.feed}>
                  {mine.map((e) => (
                    <li key={e.id}>
                      <span>{usdcWhole(e.entryCostUsdc)} → {usdcWhole(e.packCostUsdc)} pack</span>
                      {e.status === "pending" ? (
                        <b className={styles.tagPending}>rolling…</b>
                      ) : e.status === "lost" ? (
                        <span className="sub">no hit ({e.roll.toLocaleString()} vs {e.winChancePpm.toLocaleString()})</span>
                      ) : (
                        <b className={styles.tagWin}>
                          WON{e.status === "collected" ? " — pack ripped" : e.status === "cashed_out" ? " — cashed out" : " — fulfilling"}
                        </b>
                      )}
                    </li>
                  ))}
                </ul>
              </>
            )}

            <p className={styles.legal}>
              Odds, entries, prize locks, and randomness are enforced and verifiable on-chain (HyperPack on Robinhood Chain,
              block-hash randomness). Losing tickets receive nothing. Pack contents follow the machine&apos;s posted CC
              odds. 18+ only. Void where prohibited; a free-entry route is available where required. Play responsibly.
            </p>
          </div>
        </div>
      )}
    </>
  );
}
