"use client";

import dynamic from "next/dynamic";
import { useEffect, useRef, useState } from "react";
import { useScalpers } from "./providers";
import RipBoot from "./RipBoot";
import SellConfirm from "./SellConfirm";
import RevealStages from "./RevealStages";
import { usd, packArt, buybackPayout } from "@/lib/engine";
import { revealStages, flipAtSec, STAGES_START, STAGE_DUR, STAGE_VALUE_DELAY, FLIP_DUR } from "@/lib/reveal-stages";

// three.js (pack + 3D card) and the PixiJS blast layer — client-only, lazy.
const PackOpen3D = dynamic(() => import("./PackOpen3D"), { ssr: false });
const PixiBlast = dynamic(() => import("./PixiBlast"), { ssr: false });

// Fallback card art only — used if a pull somehow lacks an image (e.g. the local
// offline fallback). Real rips carry their own CC images on result.card.
const FALLBACK_FRONT = "https://d1xpxki1g4htqu.cloudfront.net/T6F5gwbBiGdkxefZ-KMHzsJRaEbYUMK4dMfjHZh8idw";
const FALLBACK_BACK = "https://d1xpxki1g4htqu.cloudfront.net/K6jxRZ7nZYfLFhtX2LYaT58zJPbBv7KfLkxUW-Rpj4c";
const short = (a: string) => (a && a.length > 9 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a || "—");

export default function RevealOverlay() {
  const { result, ripMachine, phase, revealStartAt, bootHold, ripError, ripNoticeOk, startReveal, closeReveal } = useScalpers();
  const cinemaRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  // REAL instant sell from the reveal — hands off to the same SellConfirm flow the inventory
  // uses (live quote -> explicit confirm -> real sell saga). Never the mock.
  const [showSell, setShowSell] = useState(false);

  // One shared timestamp per rip — set in the provider when the BOOT sequence ends, so the
  // pack (three.js) + blast (pixi) play from frame 0 (not pre-expired from the boot screen).
  const startAt = revealStartAt;

  // Hold the particle video paused at frame 0, then START it (from the beginning,
  // not mid-clip) ≈0.2s before the reveal — so you actually see it from the top.
  // Keyed on startAt (not just result): in the fallback rip, result is set during the BOOT
  // phase while the video isn't mounted yet — re-running when the cinematic clock starts
  // (startAt changes on the same commit that mounts the video) is what schedules the play.
  useEffect(() => {
    if (!result || !startAt) return;
    const v = videoRef.current;
    if (!v) return;
    v.pause();
    try {
      v.currentTime = 0;
    } catch {
      /* ignore */
    }
    v.style.opacity = "0";
    const id = window.setTimeout(() => {
      try {
        v.currentTime = 0;
      } catch {
        /* ignore */
      }
      v.play().catch(() => {});
      v.style.opacity = "0.3"; // CSS transition fades it in
    }, 2600);
    return () => {
      clearTimeout(id);
      const vv = videoRef.current;
      if (vv) {
        vv.pause();
        vv.style.opacity = "0";
      }
    };
  }, [result, startAt]);

  // JS-driven camera shake on the whole cinema frame (both canvases + the video).
  // It BUILDS with the pack's spin (pow ~2 -> gentle then aggressive) and lands a
  // hard decaying impulse at the detonation (EXPLODE = 2.25s), then settles.
  useEffect(() => {
    if (!result) return;
    const el = cinemaRef.current;
    if (!el) return;
    const EXPLODE = 2.25;
    const start = startAt; // same clock as the pack + blast
    let raf = 0;
    const tick = () => {
      const t = (performance.now() - start) / 1000;
      let amp: number;
      if (t < EXPLODE) {
        const cp = t / EXPLODE;
        amp = 8.5 * cp * cp; // wind-up: more aggressive the closer to the blast
      } else {
        // settle after the blast — the STRONG detonation shake is on the PARTICLES
        // (see PixiBlast), not the card. The card just eases back to rest.
        const k = Math.max(0, 1 - (t - EXPLODE) / 0.3);
        amp = 8.5 * k;
      }
      if (t > EXPLODE + 0.32) {
        el.style.transform = "";
        return; // done — settle
      }
      const rx = (Math.random() * 2 - 1) * amp;
      const ry = (Math.random() * 2 - 1) * amp;
      const rot = (Math.random() * 2 - 1) * amp * 0.05;
      el.style.transform = `translate3d(${rx.toFixed(2)}px, ${ry.toFixed(2)}px, 0) rotate(${rot.toFixed(3)}deg)`;
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      const e = cinemaRef.current;
      if (e) e.style.transform = "";
    };
  }, [result, startAt]);

  // SUSPENSE KICKS: a decaying camera impulse each time a teaser value SLAMS in
  // (label fades first — the hit lands with the value), and a harder one the moment
  // the flip finishes and the card shows its face. Runs on the same cinematic clock;
  // starts AFTER the blast shake above has fully settled, so the two never fight
  // over the element's transform.
  useEffect(() => {
    if (!result || !startAt) return;
    const el = cinemaRef.current;
    if (!el) return;
    const n = revealStages(result.card).length;
    const hits: Array<{ at: number; amp: number }> = [];
    for (let i = 0; i < n; i++) hits.push({ at: STAGES_START + i * STAGE_DUR + STAGE_VALUE_DELAY, amp: 6.5 });
    hits.push({ at: flipAtSec(n) + FLIP_DUR, amp: 11 }); // the card slams front — biggest hit
    const KICK = 0.4; // seconds each impulse takes to decay
    const begin = hits[0].at - 0.05;
    const end = hits[hits.length - 1].at + KICK + 0.1;
    let raf = 0;
    const tick = () => {
      const t = (performance.now() - startAt) / 1000;
      if (t > end) {
        el.style.transform = "";
        return; // done
      }
      if (t >= begin) {
        let amp = 0;
        for (const h of hits) {
          const d = t - h.at;
          if (d >= 0 && d < KICK) {
            const k = 1 - d / KICK;
            amp = Math.max(amp, h.amp * k * k);
          }
        }
        if (amp > 0.05) {
          const rx = (Math.random() * 2 - 1) * amp;
          const ry = (Math.random() * 2 - 1) * amp;
          el.style.transform = `translate3d(${rx.toFixed(2)}px, ${ry.toFixed(2)}px, 0) rotate(${((Math.random() * 2 - 1) * amp * 0.04).toFixed(3)}deg) scale(${(1 + amp * 0.0022).toFixed(4)})`;
        } else {
          el.style.transform = "";
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      const e = cinemaRef.current;
      if (e) e.style.transform = "";
    };
  }, [result, startAt]);

  // PRELOAD THE CINEMATIC while the boot/terminal animation runs, so the second act starts
  // HOT instead of lagging on a slow connection: the three.js + pixi chunks (the big ones),
  // the particle video, and the pack foil art all fetch during the boot screen. Without this,
  // everything started loading the instant the terminal ended — on slow internet you missed
  // the first seconds of the rip.
  useEffect(() => {
    if (phase !== "booting") return;
    void import("./PackOpen3D");
    void import("./PixiBlast");
    const p = packArt(ripMachine?.slug ?? "pokemon_1000");
    for (const src of [p.front, p.back]) {
      const img = new window.Image();
      img.src = src;
    }
  }, [phase, ripMachine]);

  // The pulled card's art arrives mid-boot (when the worker finishes) — prime it immediately
  // so the 3D card's textures hit the browser cache, not the network, at reveal time.
  useEffect(() => {
    const c = result?.card;
    if (!c) return;
    for (const src of [c.image, c.back]) {
      if (!src) continue;
      const img = new window.Image();
      img.src = src;
    }
  }, [result]);

  // ORDER MATTERS: during a LIVE rip there is NO result yet (it arrives when the backend
  // finishes), so the boot/error overlays must render BEFORE the result gate or the user
  // stares at a frozen page for the whole 30-60s bridge+buy.
  if (phase === "booting") {
    return (
      <>
        <RipBoot onDone={startReveal} hold={bootHold} />
        {/* invisible media warm-up: buffers the particle clip during the terminal so the
            cinematic's copy plays instantly from the browser cache */}
        <video src="/particles-overlay.mp4" muted playsInline preload="auto" style={{ display: "none" }} />
      </>
    );
  }
  if (phase === "error") {
    return (
      <div className="boot-overlay">
        <span className="boot-grid" />
        <div className="boot-panel">
          <div className="boot-head">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/scalper-logo.png" alt="" className="boot-logo" />
            <span className="boot-title">
              FLETCHER<span className="boot-sub" style={ripNoticeOk ? { color: "#34d399" } : undefined}>{ripNoticeOk ? "RESULT" : "NOTICE"}</span>
            </span>
          </div>
          <h3 style={{ margin: "4px 0 10px", fontSize: 17 }}>
            {ripNoticeOk ? "Common — instantly sold 💸" : "This rip didn’t complete"}
          </h3>
          <p className="dim" style={{ fontSize: 13.5, lineHeight: 1.55, margin: 0 }}>
            {ripError ?? "Something went wrong. Your funds are safe."}
          </p>
          <button className="sc-btn-primary" style={{ width: "100%", marginTop: 18 }} onClick={closeReveal}>
            {ripNoticeOk ? "Rip again" : "Close"}
          </button>
        </div>
      </div>
    );
  }
  if (phase === "idle" || !result) return null;
  const revealed = phase === "revealed";
  const pack = packArt(ripMachine?.slug ?? "pokemon_1000"); // foil art for the ripped pack

  // the REAL pulled card drives the whole reveal now
  const card = result.card;
  const front = card.image || FALLBACK_FRONT;
  const back = card.back || FALLBACK_BACK;
  const subtitle = [card.set, card.num ? `#${card.num}` : ""].filter(Boolean).join(" · ") || card.year || "Collector Crypt";
  const onchainUrl = card.mint ? `https://solscan.io/token/${card.mint}` : "https://solscan.io";
  const sellUsd = buybackPayout(card.valueUsd, ripMachine?.buybackPct ?? 85);
  // STAGED REVEAL: the card lands back-first + dimmed while these build the pull up
  // (year → grade → tier), then the 3D flip lands and the panel slides in.
  const stages = revealStages(card);
  const flipAt = flipAtSec(stages.length);

  return (
    // Backdrop click closes the reveal — but never while the sell modal is up (a stray click
    // mid-sale would unmount the status UI; the sale itself would still settle server-side).
    <div className="reveal-overlay" onClick={revealed && !showSell ? closeReveal : undefined}>
      {/* the cinema shakes (JS, see effect above); info floats absolutely outside it */}
      <div className={`reveal-cinema${revealed ? " is-revealed" : ""}`} ref={cinemaRef} onClick={(e) => e.stopPropagation()}>
        {/* ambient particles behind the card — buffered on mount, then played
            from frame 0 at 2.6s (≈0.2s before the reveal) via the effect above */}
        <video ref={videoRef} className="particles-overlay" src="/particles-overlay.mp4" muted loop playsInline preload="auto" />
        <PixiBlast startAt={startAt} />
        <PackOpen3D cardFront={front} cardBack={back} front={pack.front} back={pack.back} startAt={startAt} flipAt={flipAt} />
        {!revealed && <RevealStages stages={stages} startAt={startAt} />}
      </div>

      {revealed && (
        <aside className="reveal-info reveal-side" onClick={(e) => e.stopPropagation()}>
          {/* PHONE-ONLY "ticket" presentation (the X-bot card typography: mono kicker,
              big uppercase name, giant value). Desktop keeps the field rows below —
              CSS swaps which block shows, all the same data either way. */}
          <div className="reveal-ticket">
            <div className="rt-kicker">{`// ${result.rarity} · pulled on FLETCHER`}</div>
            <div className="rt-name">{card.name}</div>
            <div className="rt-spec">
              {[card.grade, subtitle, card.cert ? `Cert ${card.cert}` : ""].filter(Boolean).join(" · ")}
            </div>
            <div className="rt-value">
              <span className="rt-cur">$</span>
              {Math.round(card.valueUsd).toLocaleString("en-US")}
            </div>
            <div className="rt-line">
              {card.autoSoldUsd
                ? `Instantly sold · ${usd(card.autoSoldUsd, 2)} paid in USDG`
                : ripMachine?.noBuyback
                  ? "No instant buyback on this pack · sell by listing on the marketplace"
                  : `Instant buyback ${usd(sellUsd, 2)} · ${ripMachine?.buybackPct ?? 85}% · paid in USDG`}
            </div>
            {!card.autoSoldUsd && (
              <div className="rt-hold">
                <span>Robinhood mirror NFT · Collector Crypt Vault · {short(card.mint)}</span>
                <a href={onchainUrl} target="_blank" rel="noreferrer">
                  View on-chain ↗
                </a>
              </div>
            )}
          </div>

          <div className={`rarity-tag rarity-${result.rarity}`}>{result.rarity}</div>
          <h3>{card.name}</h3>
          <div className="reveal-sub">{subtitle}</div>

          <dl className="reveal-fields">
            <div className="rf">
              <dt>Insured value</dt>
              <dd>{usd(card.valueUsd)}</dd>
            </div>
            <div className="rf">
              <dt>Grade</dt>
              <dd>{card.grade || "—"}</dd>
            </div>
            {card.cert && (
              <div className="rf">
                <dt>Cert #</dt>
                <dd className="mono">{card.cert}</dd>
              </div>
            )}
            {/* Ownership rows only for a KEPT card. An auto-sold card went back to CC — the user
                holds nothing, so showing network/mint/token would be misleading. */}
            {!card.autoSoldUsd && (
              <>
                <div className="rf">
                  <dt>You hold</dt>
                  <dd>Robinhood · Mirror NFT</dd>
                </div>
                <div className="rf">
                  <dt>Backed by</dt>
                  <dd>Collector Crypt Vault</dd>
                </div>
                <div className="rf">
                  <dt>Card mint</dt>
                  <dd className="mono">{short(card.mint)}</dd>
                </div>
              </>
            )}
          </dl>

          {!card.autoSoldUsd && (
            <a className="reveal-link" href={onchainUrl} target="_blank" rel="noreferrer">
              View backing card on-chain ↗
            </a>
          )}

          {card.autoSoldUsd ? (
            // TURBO auto-sell outcome: this card was instantly sold back to CC; the user is paid
            // the exact buyback in USDG, credited to their balance shortly after settlement.
            <div className="reveal-actions" style={{ flexDirection: "column", alignItems: "stretch", gap: 10 }}>
              <div
                style={{
                  background: "rgba(47,226,160,0.07)",
                  border: "1px solid rgba(47,226,160,0.26)",
                  borderRadius: 12,
                  padding: "13px 15px",
                }}
              >
                <div
                  style={{
                    fontWeight: 800,
                    fontSize: 11,
                    letterSpacing: 1,
                    textTransform: "uppercase",
                    color: "var(--sc-green)",
                    marginBottom: 6,
                  }}
                >
                  Instantly sold
                </div>
                <p style={{ margin: 0, fontSize: 13, lineHeight: 1.55, color: "#c7ccd6" }}>
                  Sold back to Collector Crypt — <b style={{ color: "#fff" }}>{usd(card.autoSoldUsd)}</b> in USDG lands in
                  your balance in about a minute.
                </p>
              </div>
              <button className="sc-btn-primary" onClick={closeReveal}>
                Done
              </button>
            </div>
          ) : (
            <div className="reveal-actions">
              <button
                className="sc-btn"
                disabled={!card.mirrorTokenId}
                title={card.mirrorTokenId ? undefined : "Mirror still minting — sell from your inventory in a minute"}
                onClick={() => setShowSell(true)}
              >
                Instant sell · ~{usd(sellUsd)}
              </button>
              <button className="sc-btn-primary" onClick={closeReveal}>
                Keep in vault →
              </button>
            </div>
          )}
        </aside>
      )}

      {/* SIBLING of the aside on purpose: .reveal-side has a transform, which would trap the
          fixed-position modal inside the panel. The overlay itself is full-viewport. */}
      {showSell && (
        <div onClick={(e) => e.stopPropagation()}>
          <SellConfirm
            card={card}
            onClose={() => setShowSell(false)}
            onSold={() => {
              setShowSell(false);
              closeReveal();
            }}
          />
        </div>
      )}
    </div>
  );
}
