"use client";

// THE FEED — the global social timeline. Compose at the top, everyone's posts below (newest
// first, paginated). Clicking a post opens its thread. Real data, no seeds.

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { ripLiveConfig, fetchFeed, type FeedPost } from "@/lib/rip-live";
import { useScalpers } from "@/components/providers";
import PostCard from "@/components/PostCard";
import PostComposer from "@/components/PostComposer";
import WhoToFollow from "@/components/WhoToFollow";

export default function FeedPage() {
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
      const r = await fetchFeed(cfg.workerUrl, { viewer: user.address, before, limit: 25 });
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
    [user.address]
  );

  useEffect(() => {
    setLoading(true);
    void load();
    // refresh when the viewer changes (like state is viewer-aware)
  }, [load]);

  const onPosted = (p: FeedPost) => setPosts((cur) => (cur.some((x) => x.id === p.id) ? cur : [p, ...cur]));

  return (
    <div className="feed-shell">
      <main className="feed-col">
        <header className="feed-head-sticky">
          <h1>Feed</h1>
          <p>What the community is pulling, collecting, and saying.</p>
        </header>

        <div className="feed-compose">
          <PostComposer onPosted={onPosted} />
        </div>

        {loading ? (
          <div className="feed-empty">Loading the feed…</div>
        ) : posts.length === 0 ? (
          <div className="feed-empty">No posts yet. Be the first — say something or tag a slab.</div>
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
              <button
                className="feed-more"
                onClick={() => {
                  setMore(true);
                  void load(nextBefore);
                }}
                disabled={more}
              >
                {more ? "Loading…" : "Load more"}
              </button>
            )}
          </div>
        )}
      </main>

      <div className="feed-rail">
        <WhoToFollow />
      </div>
    </div>
  );
}
