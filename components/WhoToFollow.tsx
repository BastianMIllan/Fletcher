"use client";

// The feed's right-rail "Who to follow" card: top collectors (by holdings value), each with a
// Follow button. A light social-graph on-ramp so the feed never feels empty.

import { useEffect, useState } from "react";
import Link from "next/link";
import { ripLiveConfig, fetchHolders, type HolderRow } from "@/lib/rip-live";
import { useScalpers } from "@/components/providers";
import FollowButton from "@/components/FollowButton";

function short(w: string): string {
  return `${w.slice(0, 6)}…${w.slice(-4)}`;
}

export default function WhoToFollow() {
  const { user } = useScalpers();
  const [rows, setRows] = useState<HolderRow[]>([]);

  useEffect(() => {
    const cfg = ripLiveConfig();
    if (!cfg) return;
    void fetchHolders(cfg.workerUrl).then((hs) => {
      const me = user.address?.toLowerCase();
      // Prefer collectors with a real identity (handle/name), then by holdings value.
      const picks = hs
        .filter((h) => h.wallet.toLowerCase() !== me)
        .sort((a, z) => Number(!!(z.handle || z.name)) - Number(!!(a.handle || a.name)) || z.valueUsd - a.valueUsd)
        .slice(0, 5);
      setRows(picks);
    });
  }, [user.address]);

  if (rows.length === 0) return null;

  return (
    <aside className="wtf">
      <div className="wtf-head">Who to follow</div>
      {rows.map((h) => {
        const name = h.name ?? (h.handle ? `@${h.handle}` : short(h.wallet));
        return (
          <div key={h.wallet} className="wtf-row">
            <Link href={`/profile/${h.wallet}`} className="wtf-user">
              {h.avatar ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={h.avatar} alt="" className="wtf-av" />
              ) : (
                <span className="wtf-av wtf-av-fallback">{name.replace("@", "").slice(0, 1).toUpperCase()}</span>
              )}
              <span className="wtf-who">
                <span className="wtf-name">{name}</span>
                {h.handle && h.name && <span className="wtf-handle">@{h.handle}</span>}
                <span className="wtf-slabs">{h.slabs} slab{h.slabs === 1 ? "" : "s"}</span>
              </span>
            </Link>
            <FollowButton target={h.wallet} initialFollowing={false} initialNotify={false} />
          </div>
        );
      })}
    </aside>
  );
}
