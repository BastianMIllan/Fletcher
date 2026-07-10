"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useScalpers } from "./providers";
import { GiftIcon } from "./GiftButton";
import UsdcLogo from "./UsdcLogo";
import { getMachine, packArt, usd } from "@/lib/engine";
import { ripLiveConfig, fetchGiftsForUser, type GiftSummary } from "@/lib/rip-live";

/** Nav bell — a friend's UNOPENED gifts. Click to open them whenever. */
export default function GiftBell() {
  const { walletConnected, user, openGift, phase, mounted } = useScalpers();
  const [gifts, setGifts] = useState<GiftSummary[]>([]);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  const refresh = useCallback(async () => {
    const cfg = ripLiveConfig();
    if (!cfg || !walletConnected || !user.address) {
      setGifts([]);
      return;
    }
    setGifts(await fetchGiftsForUser(cfg.workerUrl, user.address as `0x${string}`));
  }, [walletConnected, user.address]);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 20_000); // a fresh gift shows within ~20s
    return () => clearInterval(t);
  }, [refresh]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  if (!mounted || !walletConnected) return null;
  const count = gifts.length;

  const onOpen = async (g: GiftSummary) => {
    setOpen(false);
    await openGift(g.token, g.machineSlug); // global reveal cinematic
    void refresh();
  };

  return (
    <div className="gift-bell-wrap" ref={ref}>
      <button className="gift-bell" onClick={() => setOpen((o) => !o)} title="Your gifts" aria-label="Your gifts">
        <GiftIcon size={17} />
        {count > 0 && <span className="gift-bell-badge">{count}</span>}
      </button>
      {open && (
        <div className="gift-dropdown">
          <div className="gift-dropdown-head">Your gifts</div>
          {count === 0 ? (
            <div className="gift-dropdown-empty">No unopened gifts yet. When a friend sends you one, it lands here.</div>
          ) : (
            gifts.map((g) => (
              <div className="gift-dropdown-row" key={g.token}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={packArt(g.machineSlug).front} alt="" className="gift-dropdown-art" />
                <div className="gift-dropdown-body">
                  <div className="gift-dropdown-name">{getMachine(g.machineSlug)?.name ?? g.name ?? "Gift pack"}</div>
                  <div className="gift-dropdown-val">
                    <UsdcLogo size={11} /> {usd(g.amountUsd, 0)}
                  </div>
                </div>
                <button className="gift-dropdown-open" disabled={phase !== "idle"} onClick={() => onOpen(g)}>
                  Open
                </button>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
