"use client";

import React, { useRef } from "react";
import type { Card } from "@/lib/types";
import { usd } from "@/lib/engine";

// Pointer-reactive holographic graded card with 3D tilt + foil shine.
export default function HoloCard({
  card,
  className = "",
  tilt = true,
}: {
  card: Card;
  className?: string;
  tilt?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);

  function onMove(e: React.MouseEvent) {
    if (!tilt) return;
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const px = (e.clientX - r.left) / r.width;
    const py = (e.clientY - r.top) / r.height;
    const rx = (py - 0.5) * -16;
    const ry = (px - 0.5) * 16;
    el.style.transform = `perspective(800px) rotateX(${rx}deg) rotateY(${ry}deg) scale(1.02)`;
    el.style.setProperty("--mx", `${px * 100}%`);
    el.style.setProperty("--my", `${py * 100}%`);
  }
  function onLeave() {
    const el = ref.current;
    if (!el) return;
    el.style.transform = "perspective(800px) rotateX(0) rotateY(0)";
  }

  return (
    <div
      ref={ref}
      className={`holo-card ${className}`}
      data-rarity={card.rarity}
      onMouseMove={onMove}
      onMouseLeave={onLeave}
    >
      <div className="holo-card-inner">
        <div className="holo-art" style={{ "--card-grad": card.grad } as React.CSSProperties} />
        <div className="holo-foil" />
        <div className="holo-shine" />
        <div
          style={{
            position: "absolute",
            inset: 0,
            display: "grid",
            placeItems: "center",
            fontSize: 60,
            opacity: 0.92,
            filter: "drop-shadow(0 6px 14px rgba(0,0,0,.45))",
          }}
        >
          {card.glyph}
        </div>
        <div className="holo-card-body">
          <span className="holo-grade">{card.grade}</span>
          <div>
            <div className="holo-name">{card.name}</div>
            <div className="holo-foot">
              <span className="holo-set">
                {card.set} · {card.year}
              </span>
              <span className="holo-val">{usd(card.valueUsd)}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
