"use client";

import { useEffect, useRef, useState } from "react";

// Pre-rip "engine boot" sequence. Plays while the backend does its work; the copy is
// deliberately opaque about the mechanics (no chains/bridges/sources named — that's the
// moat). In production this paces to the real backend latency; in the demo it's a tight
// scripted run, then hands off to the pack-opening cinematic via onDone().
const STEPS = [
  "Booting SCALPERS engine",
  "Establishing secure session",
  "Spinning up the vault link",
  "Reserving your pack",
  "Aligning the machine",
  "Calibrating the pull",
  "Authorizing on-chain",
  "Pack locked — opening",
];
const STEP_MS = 520;

export default function RipBoot({ onDone, hold = false }: { onDone: () => void; hold?: boolean }) {
  const [done, setDone] = useState(0);
  const fired = useRef(false);
  // Pin onDone so an identity change (e.g. wallet address flips mid-boot, recreating the
  // provider callbacks) doesn't clear + restart all the step timers.
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  useEffect(() => {
    const ts: ReturnType<typeof setTimeout>[] = [];
    // In hold mode (a real rip: pay -> bridge -> buy -> mint, ~30-60s) pace the steps across
    // ~30s and keep the LAST step spinning — the parent transitions to the reveal when the
    // real card actually arrives (or to the error panel if it doesn't).
    const stepMs = hold ? 4200 : STEP_MS;
    STEPS.forEach((_, i) => {
      if (hold && i === STEPS.length - 1) return;
      ts.push(setTimeout(() => setDone(i + 1), stepMs * (i + 1)));
    });
    if (!hold) {
      ts.push(
        setTimeout(() => {
          if (!fired.current) {
            fired.current = true;
            onDoneRef.current();
          }
        }, stepMs * STEPS.length + 480)
      );
    }
    return () => ts.forEach(clearTimeout);
  }, [hold]);

  const pct = Math.round((done / STEPS.length) * 100);

  return (
    <div className="boot-overlay">
      <span className="boot-grid" />
      <div className="boot-panel">
        <div className="boot-head">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/scalper-logo.png" alt="" className="boot-logo" />
          <span className="boot-title">
            SCALPERS<span className="boot-sub">ENGINE</span>
          </span>
          <span className="boot-pct">{pct}%</span>
        </div>

        <div className="boot-lines">
          {STEPS.map((s, i) => {
            if (i > done) return null; // appear one-by-one
            const state = i < done ? "ok" : "run";
            return (
              <div className={`boot-line ${state}`} key={i}>
                <span className="boot-ic">{state === "ok" ? "✓" : <span className="boot-spin" />}</span>
                <span className="boot-txt">{s}</span>
              </div>
            );
          })}
        </div>

        <div className="boot-bar">
          <span style={{ width: `${pct}%` }} />
        </div>
      </div>
    </div>
  );
}
