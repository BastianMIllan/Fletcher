"use client";

// Follow / Following (+ Unfollow on hover) with a bell that toggles post notifications for
// someone you follow. Connected wallet = identity. Optimistic, reverts on failure.

import { useState } from "react";
import { ripLiveConfig, followUser, unfollowUser, setFollowNotify } from "@/lib/rip-live";
import { useScalpers } from "@/components/providers";

export default function FollowButton({
  target,
  initialFollowing,
  initialNotify,
  onChange,
}: {
  target: string;
  initialFollowing: boolean;
  initialNotify: boolean;
  onChange?: (following: boolean) => void;
}) {
  const { user, walletConnected } = useScalpers();
  const [following, setFollowing] = useState(initialFollowing);
  const [notify, setNotify] = useState(initialNotify);
  const [hover, setHover] = useState(false);
  const [busy, setBusy] = useState(false);

  const isSelf = walletConnected && !!user.address && user.address.toLowerCase() === target.toLowerCase();
  if (isSelf) return null; // no follow button on your own profile

  const toggleFollow = async () => {
    if (!walletConnected || !user.address || busy) return;
    const cfg = ripLiveConfig();
    if (!cfg) return;
    setBusy(true);
    const wasFollowing = following;
    // optimistic
    setFollowing(!wasFollowing);
    if (wasFollowing) setNotify(false);
    onChange?.(!wasFollowing);
    const r = wasFollowing
      ? await unfollowUser(cfg.workerUrl, { wallet: user.address, target })
      : await followUser(cfg.workerUrl, { wallet: user.address, target });
    if (r) {
      setFollowing(r.following);
      setNotify(r.notify);
      onChange?.(r.following);
    } else {
      setFollowing(wasFollowing); // revert
      onChange?.(wasFollowing);
    }
    setBusy(false);
  };

  const toggleBell = async () => {
    if (!walletConnected || !user.address || busy || !following) return;
    const cfg = ripLiveConfig();
    if (!cfg) return;
    setBusy(true);
    const next = !notify;
    setNotify(next);
    const r = await setFollowNotify(cfg.workerUrl, { wallet: user.address, target, notify: next });
    if (r) setNotify(r.notify);
    else setNotify(!next);
    setBusy(false);
  };

  return (
    <div className="follow-wrap">
      {following && (
        <button
          className={`bell-btn ${notify ? "on" : ""}`}
          onClick={toggleBell}
          disabled={busy}
          aria-pressed={notify}
          title={notify ? "Notifications on — click to mute their posts" : "Get notified when they post"}
        >
          <svg viewBox="0 0 24 24" width="16" height="16" fill={notify ? "currentColor" : "none"} stroke="currentColor" strokeWidth="2">
            <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
            <path d="M13.7 21a2 2 0 0 1-3.4 0" />
          </svg>
        </button>
      )}
      <button
        className={`follow-btn ${following ? "following" : ""}`}
        onClick={toggleFollow}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        disabled={busy || !walletConnected}
        title={!walletConnected ? "Connect your wallet to follow" : undefined}
      >
        {following ? (hover ? "Unfollow" : "Following") : "Follow"}
      </button>
    </div>
  );
}
