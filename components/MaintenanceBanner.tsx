"use client";

// The permanent BETA notice bar — always visible. Users are told up front that the
// webapp is still under development, rips can pause briefly, in-flight deposits are
// safe, and Support is the place for issues. It still watches worker health: during a
// real deploy window the copy sharpens to "updating right now". The bar publishes its
// measured height as --sc-banner-h so app-frame pages (battles hub/arena) can subtract
// it from their viewport math instead of overflowing by one banner.

import { useEffect, useRef, useState } from "react";
import { ripLiveConfig, workerHealth } from "@/lib/rip-live";

const ACCENT = "#9aff00";

export default function MaintenanceBanner() {
  const [down, setDown] = useState(false);
  const fails = useRef(0);
  const barRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const cfg = ripLiveConfig();
    if (!cfg) return; // not live yet — show the beta notice, skip the health watch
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

  // publish the bar's real height (it wraps on narrow screens) for viewport-frame pages
  useEffect(() => {
    const el = barRef.current;
    if (!el) return;
    const sync = () => document.documentElement.style.setProperty("--sc-banner-h", `${el.offsetHeight}px`);
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => {
      ro.disconnect();
      document.documentElement.style.setProperty("--sc-banner-h", "0px");
    };
  }, []);

  return (
    <div
      ref={barRef}
      className="sc-beta-bar"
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
        {down ? (
          <>
            <b style={{ color: ACCENT, fontWeight: 700 }}>Updating FLETCHER</b> — rips are paused for a minute or
            two. Any deposit already in flight is safe and completes automatically.
          </>
        ) : (
          <>
            <b style={{ color: ACCENT, fontWeight: 700 }}>FLETCHER is still under development</b> — you&apos;re part
            of the beta. Rips might pause for a minute or two; any deposit already in flight is safe and completes
            automatically. Having an issue? Head to the <b style={{ color: ACCENT, fontWeight: 700 }}>Support</b> tab.
          </>
        )}
      </span>
    </div>
  );
}
