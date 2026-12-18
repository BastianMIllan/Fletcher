"use client";

import type { Machine } from "@/lib/types";
import { useScalpers } from "./providers";
import { usd } from "@/lib/engine";

export default function CapsuleMachine({
  m,
  tier,
  label,
  mid = false,
}: {
  m: Machine;
  tier: "red" | "blue" | "gold";
  label: string;
  mid?: boolean;
}) {
  const { rip, phase, user, mounted, launched, walletConnected } = useScalpers();
  const broke = mounted && walletConnected && user.balanceUsdc < m.priceUsd;
  return (
    <button
      className={`capsule cap-${tier}${mid ? " mid" : ""}`}
      disabled={!launched || phase !== "idle" || !walletConnected || broke}
      onClick={() => rip(m)}
      title={!launched ? "Launching soon" : !walletConnected ? "Connect your wallet to rip" : undefined}
      aria-label={`Rip ${m.name}`}
    >
      <div className="capsule-machine">
        <div className="capsule-dome">
          <div className="capsule-tier">
            {label}
            <small>CAPSULE</small>
          </div>
          <div className="capsule-balls">
            {Array.from({ length: 11 }).map((_, i) => (
              <span key={i} className="capsule-ball" />
            ))}
          </div>
        </div>
        <div className="capsule-neck">
          <div className="capsule-slot" />
        </div>
      </div>
      <div className="capsule-price">{!launched ? "SOON" : usd(m.priceUsd)}</div>
    </button>
  );
}
