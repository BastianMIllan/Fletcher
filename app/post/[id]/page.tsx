"use client";

// A POST THREAD — the post up top, a reply box, then its replies (oldest first).

import { useCallback, useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { ripLiveConfig, fetchThread, type FeedPost } from "@/lib/rip-live";
import { useScalpers } from "@/components/providers";
import PostCard from "@/components/PostCard";
import PostComposer from "@/components/PostComposer";

export default function ThreadPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const { user } = useScalpers();
  const [post, setPost] = useState<FeedPost | null>(null);
  const [replies, setReplies] = useState<FeedPost[]>([]);
  const [state, setState] = useState<"loading" | "ready" | "missing">("loading");

  const load = useCallback(async () => {
    const cfg = ripLiveConfig();
    if (!cfg || !id) return;
    const r = await fetchThread(cfg.workerUrl, id, user.address);
    if (!r) {
      setState("missing");
      return;
    }
    setPost(r.post);
    setReplies(r.replies);
    setState("ready");
  }, [id, user.address]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="feed-page">
      <header className="feed-head thread-head">
        <button className="thread-back" onClick={() => router.push("/feed")} aria-label="Back to feed">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2"><path d="M15 18l-6-6 6-6" /></svg>
        </button>
        <h1>Post</h1>
      </header>

      {state === "loading" && <div className="feed-empty">Loading…</div>}
      {state === "missing" && <div className="feed-empty">This post no longer exists.</div>}
      {state === "ready" && post && (
        <>
          <div className="feed-list">
            <PostCard post={post} onDelete={() => router.push("/feed")} />
          </div>
          <div className="feed-compose thread-reply">
            <PostComposer
              parentId={post.id}
              placeholder="Post your reply…"
              onPosted={(r) => {
                setReplies((cur) => [...cur, r]);
                setPost((p) => (p ? { ...p, replyCount: p.replyCount + 1 } : p));
              }}
            />
          </div>
          {replies.length > 0 && (
            <div className="feed-list thread-replies">
              {replies.map((r) => (
                <PostCard
                  key={r.id}
                  post={r}
                  onOpen={(rid) => router.push(`/post/${rid}`)}
                  onDelete={(ids) => {
                    setReplies((cur) => cur.filter((x) => !ids.includes(x.id)));
                    setPost((p) => (p ? { ...p, replyCount: Math.max(0, p.replyCount - 1) } : p));
                  }}
                />
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
