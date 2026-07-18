"use client";

// Ambient life for the battle mat — pure 2D canvas, no WebGL, one rAF per layer.
//
//   layer="under"  sits BETWEEN the mat's back and front plates: rising green embers
//                  and a slow breathing glow over the art's energy core. No procedural
//                  lightning — canvas bolts couldn't match the painted art; if the core
//                  ever needs real electricity it should be a looping artist video
//                  screen-blended here, like the reveal's particle overlay.
//   layer="over"   sits ABOVE the front plate: a few big, soft, slow bokeh motes for
//                  foreground depth. Deliberately sparse — garnish, not weather.
//
// Geometry is expressed in fractions of the mat box, which IS the art (same canvas,
// cover-fit), so positions map 1:1 onto the painting.

import { useEffect, useRef } from "react";

type Ember = { x: number; y: number; r: number; vy: number; sway: number; phase: number; a: number };

// The energy core on the supplied art — centred just above the VS emblem.
const CORE = { x: 0.5, y: 0.42, rMax: 0.34 };

export default function BattleMatFX({ layer }: { layer: "under" | "over" }) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    let W = 0;
    let H = 0;
    const ro = new ResizeObserver(() => {
      const box = canvas.getBoundingClientRect();
      W = Math.max(1, Math.round(box.width * dpr));
      H = Math.max(1, Math.round(box.height * dpr));
      canvas.width = W;
      canvas.height = H;
    });
    ro.observe(canvas);

    const rnd = (a: number, b: number) => a + Math.random() * (b - a);
    const GREENS = ["#9aff00", "#6fe36a", "#c6ff4d", "#54d13e"];

    const isOver = layer === "over";
    const N = isOver ? 16 : 52;
    const embers: Ember[] = Array.from({ length: N }, () => ({
      x: Math.random(),
      y: Math.random(),
      r: isOver ? rnd(5, 13) : rnd(1.2, 4.2),
      vy: isOver ? rnd(0.004, 0.012) : rnd(0.012, 0.05),
      sway: rnd(0.004, 0.02),
      phase: rnd(0, Math.PI * 2),
      a: isOver ? rnd(0.08, 0.22) : rnd(0.25, 0.7),
    }));

    let raf = 0;
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      if (!W || !H) return;
      ctx.clearRect(0, 0, W, H);

      if (!isOver) {
        // breathing core glow — a slow swell with a faint flicker riding on it, so the
        // painted energy reads as powered-on rather than printed
        const breathe = 0.07 + 0.04 * Math.sin(now * 0.0012) + 0.015 * Math.sin(now * 0.0071);
        const gx = CORE.x * W;
        const gy = CORE.y * H;
        const gr = CORE.rMax * 1.1 * H;
        const g = ctx.createRadialGradient(gx, gy, gr * 0.04, gx, gy, gr);
        g.addColorStop(0, `rgba(170,255,60,${Math.max(0, breathe)})`);
        g.addColorStop(0.55, `rgba(90,200,40,${Math.max(0, breathe * 0.4)})`);
        g.addColorStop(1, "rgba(0,0,0,0)");
        ctx.save();
        ctx.globalCompositeOperation = "lighter";
        ctx.fillStyle = g;
        ctx.fillRect(gx - gr, gy - gr, gr * 2, gr * 2);
        ctx.restore();
      }

      for (const p of embers) {
        p.y -= p.vy * 0.016;
        p.x += Math.sin(now * 0.001 + p.phase) * p.sway * 0.016;
        if (p.y < -0.05) {
          p.y = 1.05;
          p.x = Math.random();
        }
        if (p.x < -0.05) p.x = 1.05;
        if (p.x > 1.05) p.x = -0.05;
        const px = p.x * W;
        const py = p.y * H;
        const pr = p.r * dpr;
        const tw = p.a * (0.75 + 0.25 * Math.sin(now * 0.003 + p.phase * 3));
        const g = ctx.createRadialGradient(px, py, 0, px, py, pr);
        const col = GREENS[Math.floor(p.phase * 1.4) % GREENS.length]!;
        g.addColorStop(0, `${col}${Math.round(tw * 255).toString(16).padStart(2, "0")}`);
        g.addColorStop(1, `${col}00`);
        ctx.save();
        ctx.globalCompositeOperation = "lighter";
        ctx.fillStyle = g;
        ctx.fillRect(px - pr, py - pr, pr * 2, pr * 2);
        ctx.restore();
      }
    };
    raf = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [layer]);

  return (
    <canvas
      ref={ref}
      className={layer === "under" ? "bt-fx-under" : "bt-fx-over"}
      style={{ position: "absolute", inset: 0, width: "100%", height: "100%", pointerEvents: "none", zIndex: layer === "under" ? 1 : 5 }}
    />
  );
}
