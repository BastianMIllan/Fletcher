"use client";

// One post in the feed: author byline, text with linkified @mentions, tagged slab images,
// like + reply counts. Used by the global Feed and the profile Posts tab. Read-only render
// plus an optimistic like toggle; replies open the thread page.

import { useState } from "react";
import Link from "next/link";
import { ripLiveConfig, likePost, deletePost, type FeedPost } from "@/lib/rip-live";
import { useScalpers } from "@/components/providers";
import { usd } from "@/lib/engine";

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
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d`;
  return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** Render post text with @mention tokens turned into profile links. A token that matches a
 *  resolved mention (by handle or wallet) links to that user; anything else stays plain text. */
function renderText(text: string, mentions: FeedPost["mentions"]) {
  const parts: React.ReactNode[] = [];
  const re = /@(0x[0-9a-fA-F]{40}|[A-Za-z0-9_]{1,20})/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let key = 0;
  while ((m = re.exec(text)) !== null) {
    const token = m[1];
    if (!token) continue;
    const isWallet = /^0x[0-9a-fA-F]{40}$/.test(token);
    const hit = mentions.find((x) =>
      isWallet ? x.wallet.toLowerCase() === token.toLowerCase() : x.handle && x.handle.toLowerCase() === token.toLowerCase()
    );
    if (hit) {
      if (m.index > last) parts.push(text.slice(last, m.index));
      const label = hit.handle ? `@${hit.handle}` : `@${short(hit.wallet)}`;
      parts.push(
        <Link key={`m${key++}`} href={`/profile/${hit.wallet}`} className="post-mention" onClick={(e) => e.stopPropagation()}>
          {label}
        </Link>
      );
      last = m.index + m[0].length;
    }
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

export default function PostCard({ post, onOpen, onDelete }: { post: FeedPost; onOpen?: (id: string) => void; onDelete?: (removedIds: string[]) => void }) {
  const { user, walletConnected } = useScalpers();
  const [liked, setLiked] = useState(post.likedByMe);
  const [count, setCount] = useState(post.likeCount);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const isAuthor = walletConnected && !!user.address && user.address.toLowerCase() === post.author.wallet.toLowerCase();

  const handleDelete = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!isAuthor || !user.address || deleting) return;
    if (!window.confirm("Delete this post? This can't be undone.")) return;
    const cfg = ripLiveConfig();
    if (!cfg) return;
    setDeleting(true);
    const r = await deletePost(cfg.workerUrl, { wallet: user.address, postId: post.id });
    if (r?.ok) onDelete?.(r.removedIds.length ? r.removedIds : [post.id]);
    else setDeleting(false);
  };

  const toggleLike = async () => {
    if (!walletConnected || !user.address || busy) return;
    const cfg = ripLiveConfig();
    if (!cfg) return;
    setBusy(true);
    // optimistic
    const wasLiked = liked;
    setLiked(!wasLiked);
    setCount((c) => c + (wasLiked ? -1 : 1));
    const r = await likePost(cfg.workerUrl, { wallet: user.address, postId: post.id });
    if (r) {
      setLiked(r.liked);
      setCount(r.count);
    } else {
      // revert on failure
      setLiked(wasLiked);
      setCount((c) => c + (wasLiked ? 1 : -1));
    }
    setBusy(false);
  };

  const name = post.author.name ?? (post.author.handle ? `@${post.author.handle}` : short(post.author.wallet));

  return (
    <article className="post-card" onClick={() => onOpen?.(post.id)} role={onOpen ? "link" : undefined}>
      <Link href={`/profile/${post.author.wallet}`} className="post-avatar" onClick={(e) => e.stopPropagation()}>
        {post.author.avatar ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={post.author.avatar} alt="" />
        ) : (
          <span className="post-avatar-fallback">{name.replace("@", "").slice(0, 1).toUpperCase()}</span>
        )}
      </Link>
      <div className="post-body">
        <div className="post-head">
          <Link href={`/profile/${post.author.wallet}`} className="post-name" onClick={(e) => e.stopPropagation()}>
            {name}
          </Link>
          {post.author.handle && post.author.name && <span className="post-handle">@{post.author.handle}</span>}
          <span className="post-dot">·</span>
          <span className="post-time">{timeAgo(post.at)}</span>
          {isAuthor && (
            <button className="post-del" onClick={handleDelete} disabled={deleting} title="Delete post" aria-label="Delete post">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m2 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
              </svg>
            </button>
          )}
        </div>

        {post.text && <div className="post-text">{renderText(post.text, post.mentions)}</div>}

        {post.slabs.length > 0 && (
          <div className={`post-slabs n${Math.min(post.slabs.length, 4)}`}>
            {post.slabs.map((s) => (
              <Link key={s.mint} href={`/card/${s.mint}`} className="post-slab" title={s.name} onClick={(e) => e.stopPropagation()}>
                {s.image ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={s.image} alt={s.name} loading="lazy" />
                ) : (
                  <span className="post-slab-noart">?</span>
                )}
                <span className="post-slab-meta">
                  {s.grade && <span className="post-slab-grade">{s.grade}</span>}
                  {typeof s.insuredUsd === "number" && s.insuredUsd > 0 && <span className="post-slab-val">{usd(s.insuredUsd)}</span>}
                </span>
              </Link>
            ))}
          </div>
        )}

        <div className="post-actions">
          <button
            className="post-reply"
            onClick={(e) => {
              e.stopPropagation();
              onOpen?.(post.id);
            }}
            aria-label="Replies"
          >
            <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M21 11.5a8.38 8.38 0 0 1-8.5 8.5 8.5 8.5 0 0 1-3.8-.9L3 21l1.9-5.7A8.38 8.38 0 0 1 4 11.5 8.5 8.5 0 0 1 12.5 3 8.38 8.38 0 0 1 21 11.5z" />
            </svg>
            {post.replyCount > 0 && <span>{post.replyCount}</span>}
          </button>
          <button className={`post-like ${liked ? "on" : ""}`} onClick={(e) => { e.stopPropagation(); void toggleLike(); }} disabled={!walletConnected} aria-pressed={liked} aria-label="Like">
            <svg viewBox="0 0 24 24" width="17" height="17" fill={liked ? "currentColor" : "none"} stroke="currentColor" strokeWidth="2">
              <path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1-1.1a5.5 5.5 0 0 0-7.8 7.8l1.1 1L12 21l7.7-7.6 1.1-1a5.5 5.5 0 0 0 0-7.8z" />
            </svg>
            {count > 0 && <span>{count}</span>}
          </button>
        </div>
      </div>
    </article>
  );
}
