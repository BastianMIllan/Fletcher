"use client";

import { useEffect, useState } from "react";

export type AvailStatus = "checking" | "live" | "low" | "unknown";

// Polls CC's real-time turbo-off availability for a machine (via /api/available, which probes
// generatePack). CC's Common-tier stock fluctuates minute-to-minute; "low" means a turbo-off
// rip would currently be refused ("Machine is empty"). Refreshes on mount + every 25s, and
// when the tab regains focus (so a user coming back sees fresh state).
export function useAvailability(slug: string): { status: AvailStatus; reason?: string } {
  const [state, setState] = useState<{ status: AvailStatus; reason?: string }>({ status: "checking" });

  useEffect(() => {
    let alive = true;
    const check = async () => {
      try {
        const r = await fetch(`/api/available?slug=${encodeURIComponent(slug)}`, { cache: "no-store" });
        const j = (await r.json()) as { available: boolean; reason?: string; soft?: boolean };
        if (!alive) return;
        if (j.soft) setState({ status: "unknown" }); // our own probe couldn't reach CC — don't mislead
        else setState({ status: j.available ? "live" : "low", reason: j.reason });
      } catch {
        if (alive) setState({ status: "unknown" });
      }
    };
    setState({ status: "checking" });
    check();
    const id = setInterval(check, 25_000);
    const onFocus = () => check();
    window.addEventListener("focus", onFocus);
    return () => {
      alive = false;
      clearInterval(id);
      window.removeEventListener("focus", onFocus);
    };
  }, [slug]);

  return state;
}
