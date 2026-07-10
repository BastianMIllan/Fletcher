"use client";

import { useEffect, useRef } from "react";
import { Application, Container, Sprite, Texture } from "pixi.js";
import { AdvancedBloomFilter } from "pixi-filters";
import { renderDpr, isMobileViewport } from "@/lib/mobile";

// Must match PackOpen3D's EXPLODE_AT — both mount together, clocks line up.
const EXPLODE_AT = 2.25;
const PI2 = Math.PI * 2;

const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);
const smoothstep = (e0: number, e1: number, x: number) => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};
const easeOut = (x: number) => 1 - Math.pow(1 - x, 3);

function radialTexture(size: number, stops: [number, string][]): Texture {
  const cv = document.createElement("canvas");
  cv.width = cv.height = size;
  const ctx = cv.getContext("2d")!;
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  for (const [pos, col] of stops) g.addColorStop(pos, col);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  return Texture.from(cv);
}

function lerpColor(a: number, b: number, t: number): number {
  const ar = (a >> 16) & 255, ag = (a >> 8) & 255, ab = a & 255;
  const br = (b >> 16) & 255, bg = (b >> 8) & 255, bb = b & 255;
  const r = Math.round(ar + (br - ar) * t);
  const g = Math.round(ag + (bg - ag) * t);
  const bl = Math.round(ab + (bb - ab) * t);
  return (r << 16) | (g << 8) | bl;
}

// spark color — a saturated green (the theme chartreuse read too gold/yellow on the sparks)
const GOLD = 0x9aff00;
const WHITE = 0xffffff;

// Depth model (camera at z=0, card sits at z=Z_CARD).
const Z_NEAR = 0.7; // spawn depth — close to camera = BIG
const Z_CARD = 4.2; // the card — far = small, particles get absorbed here
const SIZE = 0.03; // world size; on-screen size = SIZE * F / z

type S = {
  s: Sprite;
  x: number; // fixed world lateral position
  y: number;
  z: number; // depth (animates Z_NEAR -> Z_CARD)
  vz: number;
  psx: number; // previous screen pos (for warp streak)
  psy: number;
  tint: number;
  // detonation:
  bx: number;
  by: number;
  age: number;
  life: number;
  col: number;
};

export default function PixiBlast({ startAt }: { startAt: number }) {
  const mountRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    let disposed = false;
    let app: Application | null = null;

    (async () => {
      const a = new Application();
      await a.init({ backgroundAlpha: 0, antialias: true, resizeTo: mount, autoDensity: true, resolution: renderDpr() });
      if (disposed) {
        a.destroy(true, true);
        return;
      }
      app = a;
      mount.appendChild(a.canvas);

      const dotTex = radialTexture(64, [
        [0, "rgba(255,255,255,1)"],
        [0.4, "rgba(255,230,160,0.75)"],
        [1, "rgba(255,200,90,0)"],
      ]);
      const coreTex = radialTexture(256, [
        [0, "rgba(255,255,255,1)"],
        [0.35, "rgba(255,245,210,0.9)"],
        [1, "rgba(255,220,150,0)"],
      ]);

      const W = () => a.screen.width;
      const H = () => a.screen.height;
      const minDim = () => Math.min(W(), H());

      /* full-screen bloom is the priciest thing in the cinema — phones get the same
         look at lower kernel quality, plus a leaner particle pool */
      const mobile = isMobileViewport();
      a.stage.filters = [new AdvancedBloomFilter({ threshold: 0.3, bloomScale: 1.1, brightness: 1.25, blur: mobile ? 4 : 6, quality: mobile ? 3 : 6 })];
      a.stage.filterArea = a.screen;

      // particles + core live in a child container we can SHAKE on detonation,
      // independently of the card (which is a separate three.js canvas).
      const blast = new Container();
      a.stage.addChild(blast);

      const POOL = mobile ? 130 : 260;
      const pool: S[] = [];
      // Re-launch a particle at the near plane with a fresh lateral position.
      // `stagger` spreads initial depths so the field is full from frame 1.
      const seed = (p: S, F: number, cx: number, cy: number, stagger: boolean) => {
        const ang = Math.random() * PI2;
        const r0 = Math.hypot(W(), H()) * 0.5 * (0.3 + Math.random() * 0.6); // near-plane screen radius
        const rW = (r0 * Z_NEAR) / F; // fixed world radius -> straight radial path to center
        p.x = Math.cos(ang) * rW;
        p.y = Math.sin(ang) * rW;
        p.z = stagger ? Z_NEAR + Math.random() * (Z_CARD - Z_NEAR) : Z_NEAR + Math.random() * 0.3;
        p.vz = 3.4 + Math.random() * 3.4;
        p.tint = lerpColor(GOLD, WHITE, 0.45 + Math.random() * 0.55);
        const proj = F / p.z;
        p.psx = cx + p.x * proj;
        p.psy = cy + p.y * proj;
      };
      for (let i = 0; i < POOL; i++) {
        const s = new Sprite(dotTex);
        s.anchor.set(0.5);
        s.blendMode = "add";
        s.alpha = 0;
        blast.addChild(s);
        pool.push({ s, x: 0, y: 0, z: Z_NEAR, vz: 4, psx: 0, psy: 0, tint: WHITE, bx: 0, by: 0, age: 0, life: 0, col: GOLD });
      }

      // white-hot flash — ONLY for the detonation (no charge-up "circle core";
      // the pack itself does the charging glow over in PackOpen3D).
      const core = new Sprite(coreTex);
      core.anchor.set(0.5);
      core.blendMode = "add";
      core.alpha = 0;
      blast.addChild(core);

      {
        const cx = W() / 2, cy = H() / 2, F = minDim() * 1.1;
        for (const p of pool) seed(p, F, cx, cy, true);
      }

      let burst = false;

      a.ticker.add((ticker) => {
        const dt = Math.min(ticker.deltaMS / 1000, 0.05);
        // absolute clock shared with PackOpen3D so the blast fires on the SAME
        // frame the pack detonates — no drift between the two canvases.
        const elapsed = (performance.now() - startAt) / 1000;
        const cx = W() / 2, cy = H() / 2, md = minDim();
        const F = md * 1.1;

        if (elapsed < EXPLODE_AT) {
          // ── CHARGE: a 3D warp — particles rush from near-camera INTO the card ──
          blast.x = 0;
          blast.y = 0; // no shake while charging
          const cp = clamp01(elapsed / EXPLODE_AT);
          // particle speed is locked to the pack's spin ramp (pow 2.2 in PackOpen3D):
          // medium at the start, accelerating as the pack whips faster.
          const spinNorm = Math.pow(cp, 2.2);
          const speedMul = 0.5 + 1.2 * spinNorm; // ~medium -> fast
          const active = Math.floor(POOL * (0.34 + 0.66 * cp)); // density builds
          const maxLen = md * 0.2;
          // absorption zone — shaped like the pack (taller than wide). Particles
          // fade to nothing as they enter it, so they NEVER draw over the card.
          const arx = md * 0.17;
          const ary = md * 0.28;
          for (let i = 0; i < POOL; i++) {
            const p = pool[i];
            if (i >= active) {
              p.s.alpha = 0;
              continue;
            }
            p.z += p.vz * speedMul * dt;
            if (p.z >= Z_CARD) seed(p, F, cx, cy, false); // absorbed -> relaunch near
            const proj = F / p.z;
            const sx = cx + p.x * proj;
            const sy = cy + p.y * proj;
            const sizePx = (SIZE * F) / p.z; // 1/z -> big when near, small when far
            const dx = sx - p.psx, dy = sy - p.psy;
            let len = Math.hypot(dx, dy);
            if (len > maxLen) len = maxLen;
            const sc = sizePx / 64;
            p.s.rotation = Math.atan2(dy, dx);
            p.s.scale.set(sc + len / 64, sc * 0.55); // head + warp streak tail
            const jr = (p.z - Z_NEAR) / (Z_CARD - Z_NEAR);
            const nd = Math.hypot((sx - cx) / arx, (sy - cy) / ary);
            const absorb = smoothstep(0.6, 1.35, nd); // 0 inside the pack -> gone
            p.s.alpha = smoothstep(0, 0.08, jr) * absorb * (0.5 + 0.5 * cp);
            p.s.tint = p.tint;
            p.s.x = sx;
            p.s.y = sy;
            p.psx = sx;
            p.psy = sy;
          }
        } else {
          // ── DETONATE: ONE blast — the SAME 3D warp as the charge, REVERSED.
          // Particles erupt from inside the card and rush toward the viewer
          // (z: card -> camera), growing + fanning out, then fade as they fly past.
          if (!burst) {
            burst = true;
            const halfDiag = Math.hypot(W(), H()) * 0.5;
            for (const p of pool) {
              const ang = Math.random() * PI2;
              const exitR = halfDiag * (0.35 + Math.random() * 1.0); // spread when it reaches you
              const rW = (exitR * Z_NEAR) / F; // fixed world radius -> straight radial fan-out
              p.x = Math.cos(ang) * rW;
              p.y = Math.sin(ang) * rW;
              p.z = Z_CARD * (0.88 + Math.random() * 0.12); // start deep at the card (small)
              p.vz = 4.8 + Math.random() * 4.4; // forward speed (z decreasing) — eased back further
              p.age = 0;
              p.life = 0.45 + Math.random() * 0.45;
              p.tint = lerpColor(GOLD, WHITE, 0.55 + Math.random() * 0.45); // same energy as the charge
              const proj = F / p.z;
              p.psx = cx + p.x * proj;
              p.psy = cy + p.y * proj;
              p.s.alpha = 0;
            }
            core.x = cx;
            core.y = cy;
          }
          const maxLen = md * 0.28;
          for (const p of pool) {
            p.age += dt;
            p.z -= p.vz * dt; // rush toward the viewer
            if (p.z <= 0.16 || p.age >= p.life) {
              p.s.alpha = 0;
              continue; // flew past the camera / spent -> gone (one-shot, no relaunch)
            }
            const proj = F / p.z;
            const sx = cx + p.x * proj;
            const sy = cy + p.y * proj;
            const sizePx = (SIZE * F) / p.z; // 1/z -> grows as it approaches you
            const dx = sx - p.psx, dy = sy - p.psy;
            let len = Math.hypot(dx, dy);
            if (len > maxLen) len = maxLen;
            const sc = sizePx / 64;
            p.s.rotation = Math.atan2(dy, dx);
            p.s.scale.set(sc + len / 64, sc * 0.55); // head + warp streak tail
            p.s.tint = p.tint;
            const near = smoothstep(0.2, 1.0, p.z); // fade as it gets very close (passing)
            const lifeFade = Math.min(1, (1 - p.age / p.life) * 2.5);
            p.s.alpha = clamp01(near) * Math.max(0, lifeFade);
            p.s.x = sx;
            p.s.y = sy;
            p.psx = sx;
            p.psy = sy;
          }
          const age = elapsed - EXPLODE_AT;
          // STRONG shake — particles ONLY (the card canvas never sees this).
          // The envelope peaks just AFTER detonation, while the particles are big
          // and rushing at you, then decays — peaking AT t=0 wastes it on the tiny
          // just-emerging particles and reads as "no shake".
          const env = age < 0.05 ? age / 0.05 : Math.max(0, 1 - (age - 0.05) / 0.5);
          const shakeAmp = md * 0.065 * env;
          blast.x = (Math.random() * 2 - 1) * shakeAmp;
          blast.y = (Math.random() * 2 - 1) * shakeAmp;
          // white-hot flash at the instant of detonation
          core.scale.set(((md * 0.9) / 256) * (0.15 + 0.85 * easeOut(Math.min(1, age / 0.14))));
          core.alpha = Math.max(0, 1 - age / 0.32);
        }
      });
    })();

    return () => {
      disposed = true;
      if (app) {
        try {
          app.destroy(true, true);
        } catch {
          /* ignore */
        }
        app = null;
      }
    };
  }, []);

  return <div ref={mountRef} className="pixiblast" />;
}
