"use client";

// THE FEED — the global social timeline. Compose at the top, everyone's posts below (newest
// first, paginated). Clicking a post opens its thread. Real data, no seeds.

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ripLiveConfig, fetchFeed, type FeedPost } from "@/lib/rip-live";
import { useScalpers } from "@/components/providers";
import PostCard from "@/components/PostCard";
import PostComposer from "@/components/PostComposer";

export default function FeedPage() {
  const { user } = useScalpers();
  const router = useRouter();
  const [posts, setPosts] = useState<FeedPost[]>([]);
  const [nextBefore, setNextBefore] = useState<number | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const seen = useRef<Set<string>>(new Set());

  const load = useCallback(
    async (before?: number) => {
      const cfg = ripLiveConfig();
      if (!cfg) return;
      const r = await fetchFeed(cfg.workerUrl, { viewer: user.address, before, limit: 25 });
      const fresh = r.posts.filter((p) => !seen.current.has(p.id));
      fresh.forEach((p) => seen.current.add(p.id));
      setPosts((cur) => (before ? [...cur, ...fresh] : fresh));
      setNextBefore(r.nextBefore);
      setLoading(false);
      setMore(false);
    },
    [user.address]
  );

  useEffect(() => {
    setLoading(true);
    seen.current = new Set();
    void load();
    // refresh when the viewer changes (like state is viewer-aware)
  }, [load]);

  const onPosted = (p: FeedPost) => {
    if (seen.current.has(p.id)) return;
    seen.current.add(p.id);
    setPosts((cur) => [p, ...cur]);
  };

  return (
    <div className="feed-page">
      <header className="feed-head">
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
            <PostCard key={p.id} post={p} onOpen={(id) => router.push(`/post/${id}`)} />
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
    </div>
  );
}
