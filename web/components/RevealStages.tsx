"use client";

import { useEffect, useState } from "react";
import { STAGES_START, STAGE_DUR, type RevealStage } from "@/lib/reveal-stages";

/** The teaser badges over the back-facing card — ISSUED <year> → CERTIFIED <grade>
 *  (grading-company logo) → TIER <rarity>. Runs on the same cinematic clock as the
 *  3D scene (startAt), so the badges and the flip stay in lockstep. */
export default function RevealStages({ stages, startAt }: { stages: RevealStage[]; startAt: number }) {
  const [idx, setIdx] = useState(-1); // -1 = none yet; stages.length = done (flip running)
  // idx derives from the CLOCK, not one-shot timers — parent re-renders (context churn)
  // hand each effect run a fresh `stages` array, and timer-based stepping kept getting
  // cleared mid-flight (the first badge never showed). A polled derivation is remount-proof.
  const count = stages.length;
  useEffect(() => {
    const step = () => {
      const elapsed = (performance.now() - startAt) / 1000;
      const i = elapsed < STAGES_START ? -1 : Math.min(count, Math.floor((elapsed - STAGES_START) / STAGE_DUR));
      setIdx(i);
    };
    step();
    const iv = window.setInterval(step, 90);
    return () => clearInterval(iv);
  }, [count, startAt]);

  if (idx < 0 || idx >= stages.length) return null;
  const s = stages[idx];
  return (
    <div className="reveal-stage" aria-hidden>
      {/* keyed by stage so each badge re-runs its two-beat entrance: the kicker
          fades in first, then the value SLAMS (the camera impulse fires with it) */}
      <div className="reveal-stage-card" key={s.key}>
        <span className="reveal-stage-label">{s.label}</span>
        <div className="reveal-stage-strike">
          {s.logo && (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={s.logo} alt="" className="reveal-stage-logo" />
          )}
          <span className="reveal-stage-value" style={s.color ? { color: s.color } : undefined}>
            {s.value}
          </span>
        </div>
      </div>
    </div>
  );
}
