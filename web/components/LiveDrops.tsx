"use client";

import { useScalpers } from "./providers";
import { shortAddr } from "@/lib/engine";
import { ccThumb } from "@/lib/cc-market";

const FIXED = 1780440800000; // SSR-stable reference; swapped for the live clock once mounted
function ago(ts: number, now: number): string {
  const s = Math.floor((now - ts) / 1000);
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.floor(m / 60)}h ago`;
}

export default function LiveDrops() {
  const { winners, mounted } = useScalpers();
  const now = mounted ? Date.now() : FIXED; // avoid hydration drift, then go live
  return (
    <div className="cc-panel">
      <div className="cc-panel-head">
        <span className="cc-reddot" />
        <h3>Live Drops</h3>
        <span className="more">View all</span>
      </div>
      <div>
        {winners.slice(0, 4).map((w, i) => (
          <div className="cc-drop" key={`${w.card.mint}-${w.ts}-${i}`}>
            <div className="cc-drop-av">
              {w.card.image ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={ccThumb(w.card.image, 72)} alt="" loading="lazy" decoding="async" />
              ) : (
                w.card.glyph
              )}
            </div>
            <div className="cc-drop-body">
              <div className="cc-drop-name">{shortAddr(w.winner)}</div>
              <div className="cc-drop-sub">
                pulled a <b>{w.card.name}</b>
              </div>
              <div className="cc-drop-time">{ago(w.ts, now)}</div>
            </div>
            <div className="cc-drop-thumb" style={{ ["--thumb" as string]: w.card.grad } as React.CSSProperties}>
              {w.card.image ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={ccThumb(w.card.image, 96)} alt="" loading="lazy" decoding="async" />
              ) : (
                w.card.glyph
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
