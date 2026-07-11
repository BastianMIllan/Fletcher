"use client";

// Shows a calm "we're updating" bar whenever the worker is unreachable (a deploy/restart window).
// During that window ripping is gated in useRipLive too, so no deposit can land in the gap — and
// even if one did, the worker's boot catch-up recovers it. This is the reassuring message users see.

import { useEffect, useRef, useState } from "react";
import { ripLiveConfig, workerHealth } from "@/lib/rip-live";

const ACCENT = "#9aff00";

export default function MaintenanceBanner() {
  const [down, setDown] = useState(false);
  const fails = useRef(0);

  useEffect(() => {
    const cfg = ripLiveConfig();
    if (!cfg) return; // not live yet — nothing to watch
    let alive = true;
    const check = async () => {
      const ok = await workerHealth(cfg.workerUrl);
      if (!alive) return;
      if (ok) {
        fails.current = 0;
        setDown(false);
      } else {
        fails.current += 1;
        if (fails.current >= 2) setDown(true); // two misses -> a real deploy window, not a single blip
      }
    };
    void check();
    const iv = setInterval(check, 15000);
    const onFocus = () => void check(); // re-check the moment the tab is focused, so it clears fast
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      alive = false;
      clearInterval(iv);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, []);

  if (!down) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        gap: 10,
        padding: "9px 16px",
        background: "linear-gradient(180deg, rgba(154,255,0,0.10), rgba(154,255,0,0.04))",
        borderBottom: `1px solid rgba(154,255,0,0.28)`,
        color: "#e8ffd0",
        fontSize: 13,
        lineHeight: 1.4,
        textAlign: "center",
      }}
    >
      <style>{`@keyframes mbpulse{0%,100%{opacity:.4}50%{opacity:1}}`}</style>
      <span style={{ width: 8, height: 8, borderRadius: 999, background: ACCENT, boxShadow: `0 0 8px ${ACCENT}`, flexShrink: 0, animation: "mbpulse 1.4s ease-in-out infinite" }} />
      <span>
        <b style={{ color: ACCENT, fontWeight: 700 }}>Updating FLETCHER</b> — ripping is paused for a minute or two. Any deposit already in flight is safe and completes automatically.
      </span>
    </div>
  );
}
