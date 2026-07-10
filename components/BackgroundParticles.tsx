"use client";

import { useEffect, useRef } from "react";

/**
 * Ambient acid-green particle field behind the whole app. Fixed full-screen
 * canvas at z-0 (below .sc-shell). Cheap: ~90 particles max, throttled to ~40fps,
 * pauses when the tab is hidden, and renders a single static frame when the user
 * prefers reduced motion.
 */
export default function BackgroundParticles() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    let w = 0;
    let h = 0;
    let raf = 0;
    let last = 0;

    type P = { x: number; y: number; r: number; vx: number; vy: number; a: number; tw: number; tp: number };
    let parts: P[] = [];

    const spawn = (): P => ({
      x: Math.random() * w,
      y: Math.random() * h,
      r: Math.random() * 1.7 + 0.4,
      vx: (Math.random() - 0.5) * 0.12,
      vy: -(Math.random() * 0.26 + 0.05), // drift gently upward
      a: Math.random() * 0.4 + 0.1,
      tw: Math.random() * 0.018 + 0.004, // twinkle speed
      tp: Math.random() * Math.PI * 2, // twinkle phase
    });

    const resize = () => {
      w = canvas.clientWidth;
      h = canvas.clientHeight;
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const count = Math.max(24, Math.min(90, Math.round((w * h) / 22000)));
      parts = Array.from({ length: count }, spawn);
    };

    const paintStatic = () => {
      ctx.clearRect(0, 0, w, h);
      for (const p of parts) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(154, 255, 0,${p.a.toFixed(3)})`;
        ctx.fill();
      }
    };

    const draw = (t: number) => {
      raf = requestAnimationFrame(draw);
      if (t - last < 25) return; // ~40fps cap
      last = t;
      ctx.clearRect(0, 0, w, h);
      for (const p of parts) {
        p.x += p.vx;
        p.y += p.vy;
        p.tp += p.tw;
        if (p.y < -4) {
          p.y = h + 4;
          p.x = Math.random() * w;
        }
        if (p.x < -4) p.x = w + 4;
        else if (p.x > w + 4) p.x = -4;
        const alpha = p.a * (0.55 + 0.45 * Math.sin(p.tp));
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(154, 255, 0,${alpha.toFixed(3)})`;
        ctx.fill();
      }
    };

    resize();
    window.addEventListener("resize", resize);

    if (reduce) {
      paintStatic();
    } else {
      raf = requestAnimationFrame(draw);
    }

    const onVis = () => {
      if (document.hidden) {
        cancelAnimationFrame(raf);
        raf = 0;
      } else if (!reduce && !raf) {
        last = 0;
        raf = requestAnimationFrame(draw);
      }
    };
    document.addEventListener("visibilitychange", onVis);

    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", resize);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, []);

  return <canvas ref={ref} className="sc-bg-particles" aria-hidden="true" />;
}
