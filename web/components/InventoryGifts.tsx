"use client";

import { useCallback, useEffect, useState } from "react";
import { useScalpers } from "./providers";
import { GiftIcon } from "./GiftButton";
import UsdcLogo from "./UsdcLogo";
import { getMachine, packArt, usd } from "@/lib/engine";
import { ripLiveConfig, fetchGiftsForUser, type GiftSummary } from "@/lib/rip-live";

/** Inventory strip — the user's UNOPENED gifts, openable right here. Hidden when there are none. */
export default function InventoryGifts() {
  const { walletConnected, user, openGift, phase } = useScalpers();
  const [gifts, setGifts] = useState<GiftSummary[]>([]);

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
    const t = setInterval(() => void refresh(), 20_000);
    return () => clearInterval(t);
  }, [refresh]);

  if (!gifts.length) return null;

  return (
    <div className="inv-gifts">
      <div className="inv-gifts-head">
        <GiftIcon size={14} /> Unopened gifts
      </div>
      <div className="inv-gifts-row">
        {gifts.map((g) => (
          <div className="inv-gift" key={g.token}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={packArt(g.machineSlug).front} alt="" className="inv-gift-art" />
            <div className="inv-gift-body">
              <div className="inv-gift-name">{getMachine(g.machineSlug)?.name ?? g.name ?? "Gift pack"}</div>
              <div className="inv-gift-val">
                <UsdcLogo size={11} /> {usd(g.amountUsd, 0)}
              </div>
            </div>
            <button className="inv-gift-open" disabled={phase !== "idle"} onClick={() => void openGift(g.token, g.machineSlug).then(refresh)}>
              Open
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
