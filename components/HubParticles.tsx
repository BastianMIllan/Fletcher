"use client";

// Floating green orbs behind the battles hub — deliberately BRIGHTER and bigger than the
// site's ambient dust: a few large soft orbs, many small sparks, slow rise with sway and
// a twinkle. One 2D canvas, one rAF, additive blending so they read over the city.

import { useEffect, useRef } from "react";

export default function HubParticles() {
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
      const b = canvas.getBoundingClientRect();
      W = Math.max(1, Math.round(b.width * dpr));
      H = Math.max(1, Math.round(b.height * dpr));
      canvas.width = W;
      canvas.height = H;
    });
    ro.observe(canvas);

    const rnd = (a: number, b: number) => a + Math.random() * (b - a);
    const COLS = ["#9aff00", "#c6ff4d", "#6fe36a"];
    const ps = Array.from({ length: 42 }, () => ({
      x: Math.random(),
      y: Math.random(),
      r: Math.random() < 0.25 ? rnd(7, 14) : rnd(1.8, 5), // some big, most small — all visible
      vy: rnd(0.008, 0.035),
      sway: rnd(0.004, 0.018),
      ph: rnd(0, Math.PI * 2),
      a: rnd(0.35, 0.85),
      col: COLS[(Math.random() * COLS.length) | 0]!,
    }));

    let raf = 0;
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      if (!W || !H) return;
      ctx.clearRect(0, 0, W, H);
      for (const p of ps) {
        p.y -= p.vy * 0.016;
        p.x += Math.sin(now * 0.0008 + p.ph) * p.sway * 0.016;
        if (p.y < -0.06) {
          p.y = 1.06;
          p.x = Math.random();
        }
        if (p.x < -0.05) p.x = 1.05;
        if (p.x > 1.05) p.x = -0.05;
        const px = p.x * W;
        const py = p.y * H;
        const pr = p.r * dpr;
        const tw = p.a * (0.7 + 0.3 * Math.sin(now * 0.002 + p.ph * 3));
        const g = ctx.createRadialGradient(px, py, 0, px, py, pr);
        g.addColorStop(0, `${p.col}${Math.round(tw * 255).toString(16).padStart(2, "0")}`);
        g.addColorStop(1, `${p.col}00`);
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
  }, []);

  return <canvas ref={ref} style={{ position: "absolute", inset: 0, width: "100%", height: "100%", pointerEvents: "none", zIndex: 0 }} />;
}
