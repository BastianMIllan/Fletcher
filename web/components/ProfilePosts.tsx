"use client";

// The profile "Posts" tab: the owner's composer (when you're viewing your own profile) + this
// wallet's posts, newest first, paginated. Same PostCard as the global feed.

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { ripLiveConfig, fetchProfilePosts, type FeedPost } from "@/lib/rip-live";
import { useScalpers } from "@/components/providers";
import PostCard from "@/components/PostCard";
import PostComposer from "@/components/PostComposer";

export default function ProfilePosts({ wallet, isOwner }: { wallet: string; isOwner: boolean }) {
  const { user } = useScalpers();
  const router = useRouter();
  const [posts, setPosts] = useState<FeedPost[]>([]);
  const [nextBefore, setNextBefore] = useState<number | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);

  const load = useCallback(
    async (before?: number) => {
      const cfg = ripLiveConfig();
      if (!cfg) return;
      const r = await fetchProfilePosts(cfg.workerUrl, wallet, { viewer: user.address, before, limit: 25 });
      // Replace on the initial/refresh load (idempotent under StrictMode's double effect);
      // append+dedup only when paginating.
      setPosts((cur) => {
        if (!before) return r.posts;
        const have = new Set(cur.map((p) => p.id));
        return [...cur, ...r.posts.filter((p) => !have.has(p.id))];
      });
      setNextBefore(r.nextBefore);
      setLoading(false);
      setMore(false);
    },
    [wallet, user.address]
  );

  useEffect(() => {
    setLoading(true);
    void load();
  }, [load]);

  return (
    <div className="pf-posts">
      {isOwner && (
        <div className="feed-compose">
          <PostComposer
            placeholder="Post to your profile…"
            onPosted={(p) => setPosts((cur) => (cur.some((x) => x.id === p.id) ? cur : [p, ...cur]))}
          />
        </div>
      )}
      {loading ? (
        <div className="feed-empty">Loading posts…</div>
      ) : posts.length === 0 ? (
        <div className="feed-empty">{isOwner ? "You haven't posted yet." : "No posts yet."}</div>
      ) : (
        <div className="feed-list">
          {posts.map((p) => (
            <PostCard
              key={p.id}
              post={p}
              onOpen={(id) => router.push(`/post/${id}`)}
              onDelete={(ids) => setPosts((cur) => cur.filter((x) => !ids.includes(x.id)))}
            />
          ))}
          {nextBefore && (
            <button className="feed-more" onClick={() => { setMore(true); void load(nextBefore); }} disabled={more}>
              {more ? "Loading…" : "Load more"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
