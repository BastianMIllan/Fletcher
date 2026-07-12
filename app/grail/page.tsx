"use client";

// GRAIL BREAK — founder-funded burn arena. One vaulted prize per round; every hit burns a
// round-fixed amount of $FLETCHER and rolls verifiable randomness. The showcase is a
// three.js glass case (GrailShowcase3D) with the slab spinning inside — cracks grow with
// damage, and the panes only blow out after the chain emits SlabBroken. With no live
// round, the page renders a PREVIEW round so the showcase is visible end-to-end.

import { useCallback, useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useAccount, usePublicClient, useWriteContract } from "wagmi";
import { ROBINHOOD_CHAIN_ID } from "@/lib/chain";
import UsdcLogo from "@/components/UsdcLogo";
import GrailWinOverlay from "@/components/GrailWinOverlay";
import {
  fetchGrail,
  fetchPrizeMeta,
  formatTokens,
  grailWorkerUrl,
  metaTrait,
  oddsLabel,
  shortAddr,
  GRAIL_GAME_ABI,
  FLETCHER_TOKEN_ABI,
  type GrailSnapshot,
  type PrizeMeta,
} from "@/lib/grail";
import styles from "./grail.module.css";
import "./grail-cinema.css"; // global win-cinema rules (CSS modules reject :global-only selectors)

const GrailShowcase3D = dynamic(() => import("@/components/GrailShowcase3D"), { ssr: false });

const HIT_USD = process.env.NEXT_PUBLIC_GRAIL_HIT_USD || "5";
type Phase = "idle" | "approving" | "hitting" | "resolving" | "claiming";

// What the first round is planned to look like — shown as a clearly-marked PREVIEW until
// a real round is vaulted + opened on-chain (then everything below comes from the chain).
const DEMO = {
  name: "2025 #118 Monkey D. Luffy",
  valueUsd: 2300,
  grade: "GEM-MT 10",
  year: "2025",
  set: "One Piece",
  cardNo: "118",
  cert: "132998418",
  hitTokens: "1000000000000000000000", // 1,000 $FLETCHER (=$5 @ $0.005)
  ppm: 2000,
  maxHits: 1000,
  totalHits: 247,
};

export default function GrailPage() {
  const { address } = useAccount();
  const publicClient = usePublicClient({ chainId: ROBINHOOD_CHAIN_ID });
  const { writeContractAsync } = useWriteContract();

  const [snap, setSnap] = useState<GrailSnapshot | null>(null);
  const [meta, setMeta] = useState<PrizeMeta | null>(null);
  const [demoCard, setDemoCard] = useState<{ name: string; image: string; back?: string; grade: string; valueUsd: number } | null>(null);
  const [balance, setBalance] = useState<bigint | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showInfo, setShowInfo] = useState(false);
  // preview-only animation test rig: fake a break locally + remount the scene to reset
  const [testBroken, setTestBroken] = useState(false);
  const [sceneKey, setSceneKey] = useState(0);
  const [showWin, setShowWin] = useState(false); // the full-screen card reveal after the blowout
  const [broken, setBroken] = useState(false);
  const [flashKey, setFlashKey] = useState(0);

  const prevHits = useRef<number>(-1);
  const workerUrl = grailWorkerUrl();
  const game = snap?.game ?? null;
  const live = !!game && game.state !== "none";

  // ---- poll the on-chain snapshot (faster while a hit is resolving) ----
  useEffect(() => {
    if (!workerUrl) return;
    let alive = true;
    const tick = async () => {
      const s = await fetchGrail(workerUrl);
      if (!alive || !s) return;
      const g = s.game;
      if (g) {
        if (g.state === "broken") setBroken(true); // showcase animates only on the transition
        if (prevHits.current >= 0 && g.totalHits > prevHits.current) setFlashKey((k) => k + 1);
        prevHits.current = g.totalHits;
      }
      setSnap(s);
    };
    void tick();
    const fast = game?.pendingHit || phase === "resolving";
    const id = setInterval(tick, fast ? 2000 : 4500);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [workerUrl, game?.pendingHit, phase]);

  // ---- my hit resolved? ----
  useEffect(() => {
    if (phase !== "resolving" || !game) return;
    if (game.state === "broken") {
      setPhase("idle");
      setNotice(game.winner?.toLowerCase() === address?.toLowerCase() ? null : "The slab broke — someone else cracked it.");
    } else if (!game.pendingHit) {
      setPhase("idle");
      setNotice("Glass held. $FLETCHER burned. +1 Crack Shard earned.");
    }
  }, [game, phase, address]);

  // ---- prize art + my $FLETCHER balance ----
  useEffect(() => {
    if (!workerUrl || !live || !game?.prizeTokenId) return;
    void fetchPrizeMeta(workerUrl, game.prizeTokenId).then(setMeta);
  }, [workerUrl, live, game?.prizeTokenId]);

  // After the blowout has played (crack-up 0.6s + flash + shards starting), bring up the
  // full-screen card reveal — the same cinema as a pack rip.
  useEffect(() => {
    const isBroken = (live && broken) || testBroken;
    if (!isBroken) {
      setShowWin(false);
      return;
    }
    const id = setTimeout(() => setShowWin(true), 2100);
    return () => clearTimeout(id);
  }, [live, broken, testBroken]);

  // PREVIEW mockup: borrow a REAL slab from CC's live One Piece listings (a Luffy, the
  // priciest one we can find) so the case shows an actual card photo, not a placeholder.
  useEffect(() => {
    if (live || demoCard) return;
    let alive = true;
    (async () => {
      try {
        const r = await fetch(`/api/cc-market?category=${encodeURIComponent("One Piece")}&search=luffy`, { cache: "force-cache" });
        if (!r.ok) return;
        const d = (await r.json()) as { listings?: { name: string; image: string; back?: string; grade: string; priceUsd: number; insuredUsd?: number }[] };
        const best = [...(d.listings ?? [])].filter((l) => l.image).sort((a, b) => (b.insuredUsd ?? b.priceUsd) - (a.insuredUsd ?? a.priceUsd))[0];
        if (alive && best) {
          setDemoCard({ name: best.name, image: best.image, back: best.back, grade: best.grade, valueUsd: Math.round(best.insuredUsd ?? best.priceUsd) });
        }
      } catch {
        /* CC unreachable — the stylized stand-in slab stays */
      }
    })();
    return () => {
      alive = false;
    };
  }, [live, demoCard]);

  const refreshBalance = useCallback(async () => {
    if (!address || !publicClient || !snap?.tokenAddress) return;
    try {
      const b = (await publicClient.readContract({
        address: snap.tokenAddress,
        abi: FLETCHER_TOKEN_ABI,
        functionName: "balanceOf",
        args: [address],
      })) as bigint;
      setBalance(b);
    } catch {
      /* RPC blip — keep the stale number */
    }
  }, [address, publicClient, snap?.tokenAddress]);
  useEffect(() => void refreshBalance(), [refreshBalance, game?.totalHits]);

  // ---- HIT THE GLASS ----
  const hit = useCallback(async () => {
    if (!snap || !game || !address || !publicClient || !snap.tokenAddress) return;
    setError(null);
    setNotice(null);
    const cost = BigInt(game.hitCostTokens);
    try {
      // 1) one-time infinite approval of $FLETCHER -> GrailBreak (burnFrom is allowance-gated)
      setPhase("approving");
      const readAllowance = async () =>
        (await publicClient.readContract({
          address: snap.tokenAddress!,
          abi: FLETCHER_TOKEN_ABI,
          functionName: "allowance",
          args: [address, snap.gameAddress],
        })) as bigint;
      if ((await readAllowance()) < cost) {
        const approveHash = await writeContractAsync({
          address: snap.tokenAddress,
          abi: FLETCHER_TOKEN_ABI,
          functionName: "approve",
          args: [snap.gameAddress, (1n << 256n) - 1n],
          chainId: ROBINHOOD_CHAIN_ID,
        });
        await publicClient.waitForTransactionReceipt({ hash: approveHash });
        // stale-node guard (same as the USDC rail): wait until the allowance reflects
        for (let i = 0; i < 15 && (await readAllowance()) < cost; i++) {
          await new Promise((r) => setTimeout(r, 1500));
        }
      }

      // 2) the hit itself — burns the tokens + requests randomness in one tx
      setPhase("hitting");
      const hash = await writeContractAsync({
        address: snap.gameAddress,
        abi: GRAIL_GAME_ABI,
        functionName: "hit",
        args: [BigInt(game.id)],
        chainId: ROBINHOOD_CHAIN_ID,
      });
      await publicClient.waitForTransactionReceipt({ hash });
      setFlashKey((k) => k + 1);
      setPhase("resolving"); // randomness is in flight; polling shows the verdict
      void refreshBalance();
    } catch (e) {
      setPhase("idle");
      const msg = e instanceof Error ? e.message : String(e);
      if (/user rejected|user denied|rejected the request/i.test(msg)) return;
      if (/hit pending/i.test(msg)) setError("Another hit is resolving — try again in a few seconds.");
      else if (/wallet hit limit/i.test(msg)) setError("This round has a per-wallet hit limit and you've reached it.");
      else if (/insufficient|exceeds balance|burn amount/i.test(msg)) setError("Not enough $FLETCHER for a hit.");
      else setError(msg.slice(0, 200));
    }
  }, [snap, game, address, publicClient, writeContractAsync, refreshBalance]);

  // ---- claim ----
  const claim = useCallback(async () => {
    if (!snap || !game || !publicClient) return;
    setError(null);
    try {
      setPhase("claiming");
      const hash = await writeContractAsync({
        address: snap.gameAddress,
        abi: GRAIL_GAME_ABI,
        functionName: "claimPrize",
        args: [BigInt(game.id)],
        chainId: ROBINHOOD_CHAIN_ID,
      });
      await publicClient.waitForTransactionReceipt({ hash });
      setPhase("idle");
      setNotice("Prize claimed — the mirror card is yours. Hold it, sell it, or redeem the real card.");
    } catch (e) {
      setPhase("idle");
      const msg = e instanceof Error ? e.message : String(e);
      if (!/user rejected|user denied/i.test(msg)) setError(msg.slice(0, 200));
    }
  }, [snap, game, publicClient, writeContractAsync]);

  // ---- display model: live round when there is one, PREVIEW otherwise ----
  const show = live
    ? {
        preview: false,
        name: meta?.name ?? `Mirror #${game!.prizeTokenId}`,
        image: meta?.image ?? null,
        back: meta?.back ?? null,
        valueUsd: Number(metaTrait(meta, /insured/i) ?? 0) || null,
        grade: metaTrait(meta, /grade/i),
        year: metaTrait(meta, /year|date/i),
        set: metaTrait(meta, /^set$/i),
        cardNo: metaTrait(meta, /card.*(#|number)/i),
        cert: metaTrait(meta, /cert/i),
        hitTokens: game!.hitCostTokens,
        ppm: game!.breakChancePpm,
        maxHits: game!.maxHits,
        totalHits: game!.totalHits,
        burned: game!.totalTokensBurned,
      }
    : {
        preview: true,
        name: demoCard?.name ?? DEMO.name,
        image: demoCard?.image ?? null,
        back: demoCard?.back ?? null,
        valueUsd: demoCard?.valueUsd ?? DEMO.valueUsd,
        grade: demoCard?.grade ?? DEMO.grade,
        year: demoCard ? (demoCard.name.match(/\b(19|20)\d{2}\b/)?.[0] ?? null) : DEMO.year,
        set: DEMO.set,
        cardNo: demoCard ? (demoCard.name.match(/#(\w+)/)?.[1] ?? null) : DEMO.cardNo,
        cert: demoCard ? null : DEMO.cert,
        hitTokens: DEMO.hitTokens,
        ppm: DEMO.ppm,
        maxHits: DEMO.maxHits,
        totalHits: DEMO.totalHits,
        burned: (BigInt(DEMO.hitTokens) * BigInt(DEMO.totalHits)).toString(),
      };

  const damage = show.maxHits > 0 ? Math.min(1, show.totalHits / show.maxHits) : 0;
  const cost = BigInt(show.hitTokens);
  // notional USD destroyed: each hit's burn is "$HIT_USD worth", frozen for the round
  const hitUsd = Number(HIT_USD) || 5;
  const hitTok = Number(BigInt(show.hitTokens) / 10n ** 18n) || 1;
  const burnedUsd = Math.round((Number(BigInt(show.burned) / 10n ** 18n) / hitTok) * hitUsd);
  const iAmWinner = !!game?.winner && game.winner.toLowerCase() === address?.toLowerCase();
  const canHit =
    live && game!.state === "active" && !game!.paused && !game!.pendingHit &&
    game!.totalHits < game!.maxHits && !!address && phase === "idle" &&
    (balance === null || balance >= cost);

  const busyLabel =
    phase === "approving" ? "APPROVING $FLETCHER…"
    : phase === "hitting" ? "SWINGING…"
    : phase === "resolving" ? "GLASS CRACKING…"
    : phase === "claiming" ? "CLAIMING…"
    : null;

  if (!workerUrl) {
    return (
      <div className="sc-container">
        <section className="sc-hero"><h1>Grail <span className="grad">Break</span></h1>
          <p className="sub">Worker not configured (NEXT_PUBLIC_WORKER_URL).</p></section>
      </div>
    );
  }

  const specRows: [string, string | null][] = [
    ["Grade", show.grade],
    ["Year", show.year],
    ["Set", show.set],
    ["Card #", show.cardNo],
    ["Cert #", show.cert],
  ];

  return (
    <>
      {/* ---- the stage: full-bleed three.js scene with the panel floating over it ---- */}
      <div className={styles.fullStage}>
        <div className={styles.canvasFill}>
          <GrailShowcase3D
            key={sceneKey}
            front={show.image}
            back={show.back}
            demoName={show.name}
            demoGrade={show.grade ?? "GEM-MT 10"}
            damage={damage}
            broken={(live && broken) || testBroken}
            flashKey={flashKey}
          />
          <div className={styles.vignette} />
        </div>

        <div className={styles.panel}>
          <div className={styles.gameTag}>Grail Break</div>
          <h1 className={styles.panelTitle}>
            Break The Grail
            <button className={styles.infoBtn} aria-label="How it works" onClick={() => setShowInfo(true)}>?</button>
          </h1>

          <div className={styles.card}>
            <div className={styles.valueLabel}>Current Slab Value</div>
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

          <div className={styles.cta}>
            {show.preview && testBroken && (
              <div className={styles.winnerBanner}>
                <b style={{ fontSize: 18 }}>YOU CRACKED IT.</b>
                <p style={{ margin: "8px 0 0" }}>The glass is gone — the grail is yours. Claim it from the vault. <span className="sub">(test mode)</span></p>
              </div>
            )}
            {!testBroken && (!live || game!.state === "active") && (
              <>
                <button className={styles.hitBtn} disabled={!canHit} onClick={() => void hit()}>
                  <span className={styles.hitIcon}>✦</span>
                  <span className={styles.hitText}>
                    <b>{busyLabel ?? (live && game!.pendingHit ? "GLASS CRACKING…" : "HIT THE GLASS")}</b>
                    <i>Burns ~${HIT_USD} of $FLETCHER</i>
                  </span>
                </button>
                {live && !address && <p className="sub" style={{ marginTop: 10 }}>Connect your wallet to swing.</p>}
                {live && address && balance !== null && balance < cost && (
                  <p className="sub" style={{ marginTop: 10 }}>
                    You need {formatTokens(show.hitTokens)} $FLETCHER per hit — you hold {formatTokens(balance.toString())}.
                  </p>
                )}
                {live && game!.paused && <p className="sub" style={{ marginTop: 10 }}>Round paused — hits are temporarily disabled.</p>}
                {live && game!.pendingHit && (
                  <p className="sub" style={{ marginTop: 10 }}>
                    {shortAddr(game!.pendingHit.hitter)} just swung — randomness resolving on-chain…
                  </p>
                )}
              </>
            )}

            {live && game!.state === "broken" && game!.winner && (
              <div className={styles.winnerBanner}>
                <b style={{ fontSize: 18 }}>{iAmWinner ? "YOU CRACKED IT." : "THE SLAB IS BROKEN."}</b>
                <p style={{ margin: "8px 0 0" }}>
                  Winner: <span className="mono">{shortAddr(game!.winner)}</span>
                  {game!.prizeClaimed ? " — prize claimed." : iAmWinner ? " — your prize is waiting in the vault." : " — prize unclaimed."}
                </p>
                {iAmWinner && !game!.prizeClaimed && (
                  <button className="sc-btn-primary" style={{ marginTop: 14 }} disabled={phase !== "idle"} onClick={() => void claim()}>
                    {phase === "claiming" ? "Claiming…" : "Claim the card"}
                  </button>
                )}
              </div>
            )}

            {live && game!.state === "cancelled" && (
              <div className="sc-surface" style={{ padding: 18, borderRadius: 12 }}>
                This round was cancelled before any hits — the prize went back to its sponsor.
              </div>
            )}
          </div>

          {notice && <p style={{ marginTop: 12, color: "#6ee7a0", fontSize: 13 }}>{notice}</p>}
          {error && <p style={{ marginTop: 12, color: "#f87171", fontSize: 13 }}>{error}</p>}

          <div className={styles.card}>
            <div className={styles.damageHead}>
              <span>Glass Damage</span>
              <b>{show.totalHits.toLocaleString()} <i>/ {show.maxHits.toLocaleString()} hits</i></b>
            </div>
            <div className={styles.damageBar}><div className={styles.damageFill} style={{ width: `${damage * 100}%` }} /></div>
          </div>

          <div className={styles.card}>
            <div className={styles.damageHead}>
              <span>$FLETCHER Burned</span>
              <b>{formatTokens(show.burned)}</b>
            </div>
            <div className={styles.burnedUsd}>≈ ${burnedUsd.toLocaleString()} USD — destroyed forever 🔥</div>
          </div>

          {show.preview && (
            <div className={styles.testRow}>
              <button className={styles.testBtn} onClick={() => setFlashKey((k) => k + 1)}>⚡ Test hit</button>
              {!testBroken ? (
                <button className={styles.testBtn} onClick={() => setTestBroken(true)}>💥 Test break</button>
              ) : (
                <button className={styles.testBtn} onClick={() => { setTestBroken(false); setSceneKey((k) => k + 1); }}>↺ Reset</button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* ---- the win: full-screen card reveal, same cinema as a pack rip ---- */}
      {showWin && (
        <GrailWinOverlay
          name={show.name}
          image={show.image}
          back={show.back}
          grade={show.grade}
          set={show.set}
          cert={show.cert}
          valueUsd={show.valueUsd}
          winner={game?.winner ?? null}
          iAmWinner={iAmWinner}
          claimed={!!game?.prizeClaimed}
          claiming={phase === "claiming"}
          testMode={testBroken && show.preview}
          onClaim={iAmWinner && !game?.prizeClaimed ? () => void claim() : undefined}
          onClose={() => setShowWin(false)}
        />
      )}

      {/* ---- how it works ---- */}
      {showInfo && (
        <div className={styles.infoOverlay} onClick={() => setShowInfo(false)}>
          <div className={styles.infoModal} onClick={(e) => e.stopPropagation()}>
            <div className={styles.infoHead}>
              <b>How Grail Break works</b>
              <button className={styles.infoClose} aria-label="Close" onClick={() => setShowInfo(false)}>✕</button>
            </div>

            <ol className={styles.infoSteps}>
              <li>A real vaulted card is locked in the prize vault <b>before</b> the round opens.</li>
              <li>Every hit burns ~${HIT_USD} of $FLETCHER — 100% destroyed, no house cut.</li>
              <li>Each hit rolls verifiable on-chain randomness against the round&apos;s odds. Crack the glass and the card is yours.</li>
              <li>If nobody cracks it by the hard cap, the same randomness picks one previous hit as the winner — every hit stays a live ticket.</li>
              <li>The winner claims the mirror card: hold it, sell it, or redeem the real slab.</li>
            </ol>

            <div className={styles.stats}>
              <div className={styles.stat}><b>{formatTokens(show.hitTokens)} $FLETCHER</b><span>Burn per hit</span></div>
              <div className={styles.stat}><b>{oddsLabel(show.ppm)}</b><span>Natural crack chance</span></div>
              <div className={styles.stat}><b>{show.maxHits.toLocaleString()} hits</b><span>Hard cap</span></div>
              <div className={styles.stat}><b>{formatTokens(show.burned)}</b><span>$FLETCHER burned</span></div>
            </div>

            {live && game!.maxHitsPerWallet > 0 && (
              <p className="sub" style={{ fontSize: 12, marginTop: 12 }}>
                Spend limit: max {game!.maxHitsPerWallet} hits per wallet this round.
              </p>
            )}

            {live && game!.recentHitters.length > 0 && (
              <ul className={styles.history}>
                {[...game!.recentHitters].reverse().map((h, i) => {
                  const idx = game!.totalHits - 1 - i;
                  return (
                    <li key={`${h}-${idx}`}>
                      <span className="mono">{shortAddr(h)}</span>
                      <span className="sub">hit #{idx + 1}{game!.state === "broken" && game!.winner?.toLowerCase() === h.toLowerCase() && idx + 1 === game!.totalHits ? " — CRACK" : ""}</span>
                    </li>
                  );
                })}
              </ul>
            )}

            <p className={styles.legal}>
              Odds, hit costs, entries, and randomness are enforced and verifiable on-chain (GrailBreak on Robinhood Chain);
              the prize is escrowed in the PrizeVault contract before a round opens and cannot be withdrawn by
              anyone after the first hit. Burned $FLETCHER is destroyed, not collected. 18+ only. Void where
              prohibited; a free-entry route is available where required. Play responsibly.
            </p>
          </div>
        </div>
      )}

    </>
  );
}
