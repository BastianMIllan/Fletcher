"use client";

// FLETCHPALS mint cinematic v4 — the NFT reveal. The page's own ADMIT ONE ticket (dark navy,
// lime trim) flies in spinning; the ART WINDOW on its top half slot-machines through real Pals
// fast with a glow pulse, decelerates, and LANDS ON THE MINTED TOKEN'S TRUE ART — fetched from
// the worker's reveal-on-mint gate (art exists only for ids <= totalSupply, so this can never
// show anyone an unminted Pal). Flash, ember burst, "PAL #N SECURED — <Type> · <Rarity>".
//
// If the art service is slow the window keeps rolling until it lands (up to ~9s), and if it is
// unreachable the window settles on the SEAL with "your art is waiting in your inventory" (the
// shelf keeps retrying). Multi-mints (<=3) fan tickets each with their OWN art + serial; bigger
// mints show one ticket whose window cycles through everything you just pulled.
//
// Kept from earlier versions: confirmed-receipt-only, translucent scrim, click skips ahead,
// prefers-reduced-motion jumps to the end state, dynamic three import, full disposal.

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { fetchMintedArt, fetchRevealedArt, type MintedArt } from "@/lib/pals";

type Phase = "rolling" | "revealed";

const LIME = 0x9aff00;

const loadImg = (src: string): Promise<HTMLImageElement | null> =>
  new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous"; // gateway art must stay canvas-safe
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });

// ---- the ticket face: the /mint hero ticket, hand-drawn. 1024x1424 (aspect 0.72) ----
function drawTicket(
  c: CanvasRenderingContext2D,
  W: number,
  H: number,
  id: number,
  art: HTMLImageElement | null,
  fallback: HTMLImageElement | null,
  mult: number | null,
  fam: string,
): void {
  c.clearRect(0, 0, W, H);

  // body
  const g = c.createLinearGradient(0, 0, W * 0.8, H);
  g.addColorStop(0, "#141a2c");
  g.addColorStop(0.52, "#0a0d17");
  g.addColorStop(1, "#0e1322");
  c.beginPath();
  c.roundRect(0, 0, W, H, 44);
  c.fillStyle = g;
  c.fill();
  c.strokeStyle = "rgba(154,255,0,0.45)";
  c.lineWidth = 5;
  c.stroke();

  // header: wordmark + PALS chip
  c.fillStyle = "#ffffff";
  c.font = "700 54px system-ui, sans-serif";
  c.textAlign = "left";
  c.fillText("F L E T C H P A L S", 64, 118);
  // the rarity multiplier — bare text, no chip
  if (mult !== null) {
    c.fillStyle = "#9aff00";
    c.font = "900 62px system-ui, sans-serif";
    c.textAlign = "right";
    c.shadowColor = "rgba(154,255,0,0.5)";
    c.shadowBlur = 26;
    c.fillText(`×${mult}`, W - 64, 122);
    c.shadowBlur = 0;
  }

  // THE ART WINDOW — the top half, where the reveal happens
  const ax = 64, ay = 168, as = W - 128;
  c.fillStyle = "#080a12";
  c.beginPath();
  c.roundRect(ax, ay, as, as, 26);
  c.fill();
  c.save();
  c.beginPath();
  c.roundRect(ax + 6, ay + 6, as - 12, as - 12, 20);
  c.clip();
  const img = art ?? fallback;
  if (img) {
    if (!art) c.globalAlpha = 0.85; // sealed placeholder sits slightly dimmed
    c.drawImage(img, ax + 6, ay + 6, as - 12, as - 12);
    c.globalAlpha = 1;
  }
  c.restore();
  c.strokeStyle = art ? "rgba(154,255,0,0.65)" : "rgba(154,255,0,0.3)";
  c.lineWidth = 4;
  c.beginPath();
  c.roundRect(ax, ay, as, as, 26);
  c.stroke();

  // the big wordmark — the logo's slanted attitude: site display font, italic shear, dark
  // outline under a lime glow
  c.textAlign = "center";
  c.save();
  c.translate(W / 2, ay + as + 142);
  c.transform(1, 0, -0.18, 1, 0, 0); // shear left like the FLETCHER wordmark
  c.font = `italic 900 116px ${fam}, system-ui, sans-serif`;
  c.lineWidth = 10;
  c.strokeStyle = "rgba(10,14,6,0.9)";
  c.strokeText("FLETCHPALS", 0, 0);
  c.fillStyle = "#9aff00";
  c.shadowColor = "rgba(154,255,0,0.6)";
  c.shadowBlur = 44;
  c.fillText("FLETCHPALS", 0, 0);
  c.shadowBlur = 0;
  c.restore();
  c.fillStyle = "rgba(255,255,255,0.72)";
  c.font = "700 33px system-ui, sans-serif";
  c.fillText("S L A B   D R A W   T I C K E T", W / 2, ay + as + 208);

  // perforation + notches
  const py = H - 168;
  c.setLineDash([14, 18]);
  c.strokeStyle = "rgba(154,255,0,0.28)";
  c.lineWidth = 4;
  c.beginPath();
  c.moveTo(48, py);
  c.lineTo(W - 48, py);
  c.stroke();
  c.setLineDash([]);
  c.fillStyle = "#06070d";
  for (const nx of [0, W]) {
    c.beginPath();
    c.arc(nx, py, 26, 0, Math.PI * 2);
    c.fill();
  }

  // stub — fully symmetric: serial centered, barcode centered beneath it
  c.textAlign = "center";
  c.fillStyle = "#ffffff";
  c.font = "700 38px ui-monospace, monospace";
  c.fillText(`Nº ${String(id).padStart(4, "0")} / 2222`, W / 2, py + 58);
  // deterministic bars, laid out first so the strip can be exactly centered
  let s = (id * 2654435761) % 2 ** 31;
  const bars: { w: number; gap: number }[] = [];
  let total = 0;
  for (let i = 0; i < 34; i++) {
    s = (s * 1103515245 + 12345) % 2 ** 31;
    const bw = 3 + (s % 8);
    const gap = 4 + (s % 6);
    bars.push({ w: bw, gap });
    total += bw + gap;
  }
  let bx = W / 2 - total / 2;
  c.fillStyle = "rgba(255,255,255,0.8)";
  for (const b of bars) {
    c.fillRect(bx, py + 78, b.w, 52);
    bx += b.w + b.gap;
  }
}

export default function MintRevealFX({
  ids,
  onClose,
  testArt,
}: {
  ids: number[];
  onClose: () => void;
  /** dev-only (?fxtest): fake art rows so the cinematic can play with no chain, no worker */
  testArt?: Map<number, MintedArt>;
}) {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const skipRef = useRef<() => void>(() => {});
  const [phase, setPhase] = useState<Phase>("rolling");
  const [flash, setFlash] = useState(false);
  // the data panel's content: one entry per minted id (row null while that art is unsealed)
  const [landed, setLanded] = useState<{ id: number; row: MintedArt | null }[] | null>(null);
  const [artMissed, setArtMissed] = useState(false);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    let disposed = false;
    let raf = 0;
    let cleanupScene: (() => void) | null = null;

    void (async () => {
      const THREE = await import("three");
      const sealImg = await loadImg("/mint/pal-sealed.jpg");
      // the ticket wordmark uses the SITE's display font — resolve the real family name from
      // the CSS var and wait for it to be loaded so the canvas doesn't rasterize a fallback
      const fam =
        getComputedStyle(document.documentElement).getPropertyValue("--font-display").split(",")[0]?.trim() ||
        "system-ui";
      await document.fonts.ready.catch(() => undefined);
      if (disposed || !mountRef.current) return;

      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const W = () => mount.clientWidth;
      const H = () => mount.clientHeight;

      const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
      renderer.setSize(W(), H());
      renderer.domElement.style.position = "absolute";
      renderer.domElement.style.inset = "0";
      mount.appendChild(renderer.domElement);
      const maxAniso = renderer.capabilities.getMaxAnisotropy();

      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(45, W() / H(), 0.1, 60);
      camera.position.set(0, 0, 7.6);

      scene.add(new THREE.AmbientLight(0xffffff, 0.62));
      const key = new THREE.PointLight(0xffffff, 55, 40);
      key.position.set(2.5, 3, 5);
      scene.add(key);
      const rim = new THREE.PointLight(LIME, 30, 40);
      rim.position.set(-4, -2.5, 3.5);
      scene.add(rim);
      const glint = new THREE.PointLight(0xeaffc0, 0, 8);
      glint.position.set(0, 0.6, 2.4);
      scene.add(glint);

      // ---- roll pool (the fast montage) + the REAL art for these ids ----
      const rollPool: HTMLImageElement[] = [];
      void Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          loadImg(`/mint/preview/p${String(i + 1).padStart(2, "0")}.jpg`).then((img) => {
            if (img) rollPool.push(img);
          }),
        ),
      );

      // Real art arrives async: fetch rows (worker gate; supply cache can lag a fresh mint by
      // ~10s, so poll), then load each image. testArt short-circuits everything in dev.
      const realArt = new Map<number, { row: MintedArt; img: HTMLImageElement | null }>();
      let artDone = false;
      void (async () => {
        let rows = testArt ?? new Map<number, MintedArt>();
        for (let attempt = 0; attempt < 6 && !testArt; attempt++) {
          // TWO SOURCES, same as the inventory shelf. The worker's gate is the richer one, but it
          // only exists once the worker is deployed and armed; the token's own metadata carries
          // the same traits and needs nothing but an RPC and a gateway. Asking only the worker
          // meant a fully revealed collection still played the "unsealing" cinematic on every
          // mint whenever the worker was absent.
          const [fromWorker, fromChain] = await Promise.all([fetchMintedArt(ids), fetchRevealedArt(ids)]);
          const merged = new Map<number, MintedArt>();
          for (const [id, row] of fromChain) {
            // Only a COMPLETE row can drive the reveal: a missing ticket count would render as a
            // confident number that is not the token's, which is worse than showing the seal.
            if (row.rarity && row.type && typeof row.tickets === "number") {
              merged.set(id, { image: row.image, rarity: row.rarity, tickets: row.tickets, type: row.type });
            }
          }
          for (const [id, row] of fromWorker) merged.set(id, row); // worker wins where both answer
          rows = merged;
          if (ids.every((i) => rows.has(i))) break;
          await new Promise((r) => setTimeout(r, 1800));
          if (disposed) return;
        }
        await Promise.all(
          [...rows].map(async ([id, row]) => {
            realArt.set(id, { row, img: await loadImg(row.image) });
          }),
        );
        artDone = true;
      })();

      // ---- the tickets ----
      const count = Math.min(ids.length, 3);
      const ticketGeo = new THREE.BoxGeometry(2.35, 3.27, 0.05);
      const edgeMat = new THREE.MeshStandardMaterial({ color: 0x1c2a10, metalness: 0.6, roughness: 0.4 });
      const ticketRoot = new THREE.Group();
      scene.add(ticketRoot);
      type Bits = { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; tex: InstanceType<typeof THREE.CanvasTexture>; id: number };
      const bits: Bits[] = [];
      const mats: InstanceType<typeof THREE.Material>[] = [];
      for (let i = 0; i < count; i++) {
        const canvas = document.createElement("canvas");
        canvas.width = 1024;
        canvas.height = 1424;
        const ctx = canvas.getContext("2d")!;
        drawTicket(ctx, canvas.width, canvas.height, ids[i], null, sealImg, null, fam);
        const tex = new THREE.CanvasTexture(canvas);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.anisotropy = maxAniso;
        const face = new THREE.MeshStandardMaterial({ map: tex, metalness: 0.15, roughness: 0.6 });
        const mesh = new THREE.Mesh(ticketGeo, [edgeMat, edgeMat, edgeMat, edgeMat, face, face]);
        const off = count === 1 ? 0 : i - (count - 1) / 2;
        mesh.position.set(off * 1.5, Math.abs(off) * -0.25, -Math.abs(off) * 0.55);
        mesh.userData.tiltZ = off * -0.12;
        ticketRoot.add(mesh);
        bits.push({ canvas, ctx, tex, id: ids[i] });
        mats.push(face);
      }

      // ---- embers: constant lime-gold drift + a burst saved for the landing ----
      const emberN = 320;
      const emberPos = new Float32Array(emberN * 3);
      for (let i = 0; i < emberN; i++) {
        emberPos[i * 3] = (Math.random() - 0.5) * 13;
        emberPos[i * 3 + 1] = -4.5 + Math.random() * 9;
        emberPos[i * 3 + 2] = -2 + Math.random() * 3;
      }
      const emberGeo = new THREE.BufferGeometry();
      emberGeo.setAttribute("position", new THREE.BufferAttribute(emberPos, 3));
      const emberMat = new THREE.PointsMaterial({ color: LIME, size: 0.032, transparent: true, opacity: 0.55, blending: THREE.AdditiveBlending, depthWrite: false });
      scene.add(new THREE.Points(emberGeo, emberMat));

      const burstN = 700;
      const burstVel = new Float32Array(burstN * 3);
      for (let i = 0; i < burstN; i++) {
        const th = Math.random() * Math.PI * 2;
        const ph = Math.acos(2 * Math.random() - 1);
        const sp = 2.2 + Math.random() * 5;
        burstVel[i * 3] = Math.sin(ph) * Math.cos(th) * sp;
        burstVel[i * 3 + 1] = Math.sin(ph) * Math.sin(th) * sp;
        burstVel[i * 3 + 2] = Math.cos(ph) * sp * 0.6;
      }
      const burstGeo = new THREE.BufferGeometry();
      burstGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(burstN * 3), 3));
      const burstMat = new THREE.PointsMaterial({ color: 0xd8ffa0, size: 0.05, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false });
      scene.add(new THREE.Points(burstGeo, burstMat));

      // ---- timeline ----
      // 0-1.1 fly-in spin · window rolls from 0.5, decelerating · >=3.4 land on REAL art the
      // moment it's loaded (rolling extends while the fetch lags, capped at ~9s -> seal fallback)
      const LAND_MIN = 3.4;
      const ART_DEADLINE = 9.0;
      const clock = new THREE.Clock();
      let skewed = 0;
      let burstAt = -1;
      let rollStep = -1;
      let done = false;
      let xOff = 0;
      let yOff = 0;
      let shrink = 1;

      const easeOutCubic = (x: number) => 1 - Math.pow(1 - x, 3);
      const easeOutBack = (x: number) => 1 + 2.3 * Math.pow(x - 1, 3) + 1.3 * Math.pow(x - 1, 2);

      skipRef.current = () => {
        const t = clock.getElapsedTime() + skewed;
        if (t < LAND_MIN) skewed += LAND_MIN - t;
      };
      if (reduced) skewed = LAND_MIN;

      // roll cadence: frantic (80ms) easing to deliberate (~340ms)
      const swapAt = (step: number) => 0.5 + step * 0.08 + Math.pow(step, 1.9) * 0.012;

      const land = (t: number) => {
        done = true;
        burstAt = t;
        for (const b of bits) {
          const real = realArt.get(b.id);
          drawTicket(b.ctx, b.canvas.width, b.canvas.height, b.id, real?.img ?? null, sealImg, real?.row.tickets ?? null, fam);
          b.tex.needsUpdate = true;
        }
        setFlash(true);
        window.setTimeout(() => setFlash(false), 280);
        const rows = ids.map((id) => ({ id, row: realArt.get(id)?.row ?? null }));
        setLanded(rows);
        if (!rows.some((r) => r.row)) setArtMissed(true);
        setPhase("revealed");
      };

      const tick = () => {
        if (disposed) return;
        const t = clock.getElapsedTime() + skewed;

        // fly-in: rises from below, 2.5 spins, lands center with a slight overshoot
        const fi = Math.min(t / 1.1, 1);
        const e = easeOutBack(easeOutCubic(fi));
        // once revealed the card yields room to the data panel: wide viewports slide it LEFT
        // (panel sits right), narrow ones lift it UP and shrink it (panel stacks below)
        const wide = camera.aspect > 0.95;
        xOff += ((done && wide ? -Math.min(2.1, 1.1 * camera.aspect) * 0.9 : 0) - xOff) * 0.07;
        yOff += ((done && !wide ? 1.25 : 0) - yOff) * 0.07;
        shrink += ((done && !wide ? 0.78 : 1) - shrink) * 0.07;
        ticketRoot.position.x = xOff;
        ticketRoot.position.y = (1 - e) * -3.2 + yOff + (done ? Math.sin(t * 1.3) * 0.09 : Math.sin(t * 2.2) * 0.04);
        ticketRoot.rotation.y = (1 - easeOutCubic(fi)) * Math.PI * 5 + (done ? Math.sin(t * 0.5) * 0.1 : 0);
        ticketRoot.scale.setScalar((0.25 + 0.75 * e) * shrink);
        for (const m of ticketRoot.children) {
          (m as InstanceType<typeof THREE.Mesh>).rotation.z = ((m.userData.tiltZ as number) ?? 0) * e;
        }

        // the roll: swap the window art on a decelerating cadence + pulse the rim light
        if (!done && t >= 0.5) {
          let step = 0;
          while (swapAt(step + 1) <= t) step++;
          if (step !== rollStep && rollPool.length > 0) {
            rollStep = step;
            for (const [i, b] of bits.entries()) {
              // the multiplier flickers x1/x2/x3 with the roll — it locks with the art
              drawTicket(b.ctx, b.canvas.width, b.canvas.height, b.id, rollPool[(step + i * 3) % rollPool.length], sealImg, (step % 3) + 1, fam);
              b.tex.needsUpdate = true;
            }
            rim.intensity = 55; // pulse, decays below
          }
          // land: minimum showmanship reached AND the art is in — or we hit the deadline
          const ready = artDone && ids.slice(0, count).every((id) => realArt.get(id)?.img);
          if ((t >= LAND_MIN && ready) || t >= ART_DEADLINE) land(t);
        }
        rim.intensity = Math.max(30, rim.intensity * 0.94);

        // landing burst
        if (burstAt >= 0) {
          const bt = t - burstAt;
          const bp = burstGeo.getAttribute("position") as InstanceType<typeof THREE.BufferAttribute>;
          for (let i = 0; i < burstN; i++) {
            bp.setXYZ(i, burstVel[i * 3] * bt, burstVel[i * 3 + 1] * bt - 1.2 * bt * bt, burstVel[i * 3 + 2] * bt);
          }
          bp.needsUpdate = true;
          burstMat.opacity = Math.max(0, 0.95 - bt / 1.3);
        }

        // settled glint sweep
        if (done) {
          const sweep = ((t - burstAt) % 3) / 3;
          glint.position.x = -3 + sweep * 6;
          glint.intensity = Math.sin(sweep * Math.PI) * 20;
        }

        // ember drift
        const ep = emberGeo.getAttribute("position") as InstanceType<typeof THREE.BufferAttribute>;
        for (let i = 0; i < emberN; i++) {
          let y = ep.getY(i) + 0.004 + (i % 5) * 0.0006;
          if (y > 5) y = -4.5;
          ep.setY(i, y);
        }
        ep.needsUpdate = true;

        camera.position.z = 7.6 - 0.6 * easeOutCubic(Math.min(t / 1.2, 1));
        renderer.render(scene, camera);
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);

      const onResize = () => {
        camera.aspect = W() / H();
        camera.updateProjectionMatrix();
        renderer.setSize(W(), H());
      };
      window.addEventListener("resize", onResize);

      cleanupScene = () => {
        window.removeEventListener("resize", onResize);
        cancelAnimationFrame(raf);
        [ticketGeo, emberGeo, burstGeo].forEach((g) => g.dispose());
        [edgeMat, emberMat, burstMat, ...mats].forEach((m) => m.dispose());
        bits.forEach((b) => b.tex.dispose());
        renderer.dispose();
        renderer.domElement.remove();
      };
    })();

    return () => {
      disposed = true;
      cleanupScene?.();
    };
    // ids/testArt are stable for the lifetime of one overlay instance
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const many = ids.length > 3;
  const shown = ids.slice(0, 8);

  return (
    <div
      className="fx-overlay"
      onClick={() => (phase === "revealed" ? onClose() : skipRef.current())}
      role="dialog"
      aria-label="Mint successful"
    >
      <style>{`
        .fx-overlay { position: fixed; inset: 0; z-index: 300; background: rgba(4,6,12,0.86); cursor: pointer; }
        .fx-canvas { position: absolute; inset: 0; }
        .fx-flash { position: absolute; inset: 0; background: radial-gradient(circle at 50% 44%, rgba(220,255,170,0.9), rgba(154,255,0,0.28) 45%, transparent 75%); animation: fxFlash 0.28s ease-out forwards; pointer-events: none; }
        @keyframes fxFlash { from { opacity: 1; } to { opacity: 0; } }
        .fx-data { position: absolute; top: 50%; left: 54%; right: clamp(20px, 6vw, 96px); transform: translateY(-50%) translateX(24px); display: flex; flex-direction: column; gap: 12px; text-align: left; pointer-events: none; opacity: 0; transition: opacity .55s ease .1s, transform .55s ease .1s; max-width: 420px; }
        .fx-on.fx-data { opacity: 1; transform: translateY(-50%); pointer-events: auto; }
        .fx-d-eyebrow { font-size: 11px; font-weight: 800; letter-spacing: 2.6px; text-transform: uppercase; color: var(--sc-gold); }
        .fx-d-title { font-family: var(--font-display), system-ui, sans-serif; font-weight: 700; font-size: clamp(28px, 3.6vw, 44px); letter-spacing: 0.5px; color: var(--sc-text-hi); text-shadow: 0 0 40px rgba(154,255,0,0.35); line-height: 1.05; }
        .fx-rows { display: flex; flex-direction: column; gap: 8px; margin-top: 4px; }
        .fx-row { display: flex; justify-content: space-between; align-items: baseline; gap: 16px; background: rgba(13,15,26,0.78); border: 1px solid var(--sc-border-hi); border-radius: 12px; padding: 10px 14px; }
        .fx-row-k { font-size: 10px; font-weight: 800; letter-spacing: 1.8px; text-transform: uppercase; color: var(--sc-text-mute); white-space: nowrap; }
        .fx-row-v { font-family: var(--font-mono), ui-monospace, monospace; font-size: 15px; font-weight: 700; color: var(--sc-text-hi); text-align: right; overflow-wrap: anywhere; }
        .fx-row-v.fx-lime { color: var(--sc-gold); }
        .fx-sub { font-size: 12px; color: var(--sc-text-dim); max-width: 420px; }
        .fx-ctas { display: flex; gap: 10px; margin-top: 6px; pointer-events: auto; }
        @media (max-width: 760px) {
          .fx-data { top: auto; left: 0; right: 0; bottom: 3vh; transform: none; max-width: none; padding: 0 18px; align-items: center; text-align: center; }
          .fx-on.fx-data { transform: none; }
          .fx-rows { width: 100%; max-width: 420px; }
          .fx-ctas { justify-content: center; }
        }
        /* over the dark scrim the global secondary hover (translucent + blue border) reads as a
           black hole — keep the surface solid and flip the border to the brand lime instead */
        .fx-ctas .sc-btn:not(.sc-btn-primary):hover { background: var(--sc-surface-solid); border-color: var(--sc-gold); color: var(--sc-text-hi); }
        .fx-on .fx-ctas { opacity: 1; }
        .fx-count { position: absolute; top: 11vh; right: 10vw; font-family: var(--font-display), system-ui, sans-serif; font-size: clamp(38px, 7vw, 84px); font-weight: 700; color: var(--sc-gold); text-shadow: 0 0 50px rgba(154,255,0,0.5); pointer-events: none; }
        .fx-skip { position: absolute; top: 18px; right: 22px; font-size: 11px; letter-spacing: 1.6px; text-transform: uppercase; color: var(--sc-text-mute); pointer-events: none; }
      `}</style>

      <div ref={mountRef} className="fx-canvas" />
      {flash && <div className="fx-flash" />}
      {many && phase === "revealed" && <div className="fx-count">×{ids.length}</div>}
      {phase === "rolling" && <div className="fx-skip">click to skip</div>}

      {(() => {
        const single = ids.length === 1 ? (landed?.[0] ?? null) : null;
        const totalTickets =
          landed && landed.every((r) => r.row) ? landed.reduce((s, r) => s + (r.row?.tickets ?? 0), 0) : null;
        return (
          <div className={`fx-data${phase === "revealed" ? " fx-on" : ""}`} onClick={(e) => e.stopPropagation()}>
            <div className="fx-d-eyebrow">Mint confirmed</div>
            <div className="fx-d-title">{ids.length === 1 ? `PAL #${ids[0]}` : `${ids.length} PALS SECURED`}</div>
            <div className="fx-rows">
              {single ? (
                <>
                  <div className="fx-row">
                    <span className="fx-row-k">Type</span>
                    <span className="fx-row-v">{single.row?.type ?? "Unsealing…"}</span>
                  </div>
                  <div className="fx-row">
                    <span className="fx-row-k">Rarity</span>
                    <span className="fx-row-v">{single.row?.rarity ?? "Unsealing…"}</span>
                  </div>
                  <div className="fx-row">
                    <span className="fx-row-k">Tickets per hourly draw</span>
                    <span className="fx-row-v fx-lime">{single.row ? `×${single.row.tickets}` : "—"}</span>
                  </div>
                  <div className="fx-row">
                    <span className="fx-row-k">Serial</span>
                    <span className="fx-row-v">Nº {single.id} / 2222</span>
                  </div>
                </>
              ) : (
                <>
                  <div className="fx-row">
                    <span className="fx-row-k">Pals minted</span>
                    <span className="fx-row-v">{ids.length}</span>
                  </div>
                  <div className="fx-row">
                    <span className="fx-row-k">Tickets per hourly draw</span>
                    <span className="fx-row-v fx-lime">{totalTickets !== null ? `×${totalTickets}` : "unsealing…"}</span>
                  </div>
                  <div className="fx-row">
                    <span className="fx-row-k">Serials</span>
                    <span className="fx-row-v">
                      {shown.map((i) => `#${i}`).join(" ")}
                      {ids.length > shown.length ? ` +${ids.length - shown.length}` : ""}
                    </span>
                  </div>
                </>
              )}
            </div>
            <div className="fx-sub">
              {artMissed
                ? "Your art is unsealing — it will be waiting in your inventory in a moment. Every Pal already counts in every hourly draw."
                : "Yours forever — counting in every hourly draw from the next snapshot on."}
            </div>
            <div className="fx-ctas">
              <Link href="/inventory" className="sc-btn sc-btn-primary" style={{ padding: "10px 18px", fontSize: 13 }}>
                View in Inventory
              </Link>
              <button className="sc-btn" style={{ padding: "10px 18px", fontSize: 13 }} onClick={onClose}>
                Keep minting
              </button>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
