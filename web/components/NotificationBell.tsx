"use client";

// Notification bell in the nav: unread badge + a dropdown of recent activity (follows, likes,
// replies, mentions, and posts from people whose bell you turned on). Opening marks all read.

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ripLiveConfig, fetchNotifications, markNotificationsRead, type NotificationView } from "@/lib/rip-live";
import { useScalpers } from "@/components/providers";

function short(w: string): string {
  return `${w.slice(0, 6)}…${w.slice(-4)}`;
}
function timeAgo(at: number): string {
  const s = Math.max(0, Math.floor((Date.now() - at) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}
const VERB: Record<NotificationView["type"], string> = {
  follow: "followed you",
  like: "liked your post",
  reply: "replied to your post",
  mention: "mentioned you",
  post: "posted",
};
function hrefFor(n: NotificationView): string {
  return n.type === "follow" ? `/profile/${n.from}` : n.postId ? `/post/${n.postId}` : `/profile/${n.from}`;
}

export default function NotificationBell() {
  const { user, walletConnected } = useScalpers();
  const [items, setItems] = useState<NotificationView[]>([]);
  const [unread, setUnread] = useState(0);
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    const cfg = ripLiveConfig();
    if (!cfg || !user.address) return;
    const r = await fetchNotifications(cfg.workerUrl, user.address);
    setItems(r.notifications);
    setUnread(r.unread);
  }, [user.address]);

  // Poll while connected (and immediately on connect).
  useEffect(() => {
    if (!walletConnected || !user.address) {
      setItems([]);
      setUnread(0);
      return;
    }
    void load();
    const t = setInterval(() => void load(), 30_000);
    return () => clearInterval(t);
  }, [walletConnected, user.address, load]);

  // Close on outside click.
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  const toggle = async () => {
    const next = !open;
    setOpen(next);
    if (next && unread > 0) {
      const cfg = ripLiveConfig();
      if (cfg && user.address) void markNotificationsRead(cfg.workerUrl, user.address);
      setUnread(0);
      setItems((cur) => cur.map((n) => ({ ...n, read: true })));
    }
  };

  if (!walletConnected) return null;

  return (
    <div className="notif" ref={boxRef}>
      <button className="sc-nav-social notif-btn" onClick={() => void toggle()} title="Notifications" aria-label="Notifications">
        <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
          <path d="M13.7 21a2 2 0 0 1-3.4 0" />
        </svg>
        {unread > 0 && <span className="notif-badge">{unread > 9 ? "9+" : unread}</span>}
      </button>
      {open && (
        <div className="notif-panel">
          <div className="notif-head">Notifications</div>
          {items.length === 0 ? (
            <div className="notif-empty">Nothing yet. Follow collectors to see their activity.</div>
          ) : (
            <div className="notif-list">
              {items.map((n) => {
                const name = n.actor.name ?? (n.actor.handle ? `@${n.actor.handle}` : short(n.actor.wallet));
                return (
                  <Link key={n.id} href={hrefFor(n)} className={`notif-row ${n.read ? "" : "unread"}`} onClick={() => setOpen(false)}>
                    {n.actor.avatar ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={n.actor.avatar} alt="" className="notif-av" />
                    ) : (
                      <span className="notif-av notif-av-fallback">{name.replace("@", "").slice(0, 1).toUpperCase()}</span>
                    )}
                    <span className="notif-text">
                      <b>{name}</b> {VERB[n.type]}
                    </span>
                    <span className="notif-time">{timeAgo(n.at)}</span>
                  </Link>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
