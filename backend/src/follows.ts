// FOLLOW GRAPH — who follows whom, and whether the follower wants post notifications (the
// "bell"). Connected wallet = identity, no signature (same as the rest of the social layer).
// Persisted as one atomic JSON, same pattern as every other store.
//
// Shape: follower -> (target -> { notify, at }). A reverse index (target -> set of followers)
// keeps follower counts + post fan-out O(1)-ish without scanning the whole graph.

export type FollowStore = {
  /** Follow (idempotent). Pass notify to also set the bell in the same call. */
  follow(follower: string, target: string, notify?: boolean): void;
  unfollow(follower: string, target: string): void;
  /** Toggle the bell for an existing follow (no-op if not following). */
  setNotify(follower: string, target: string, notify: boolean): void;
  status(follower: string, target: string): { following: boolean; notify: boolean };
  followerCount(target: string): number;
  followingCount(follower: string): number;
  followers(target: string): string[];
  following(follower: string): string[];
  /** Followers of `target` who turned the bell ON — the fan-out list when target posts. */
  notifiersOf(target: string): string[];
};

export function followStore(dataDir: string): FollowStore {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("node:fs") as typeof import("node:fs");
  const path = `${dataDir}/follows.json`;

  // follower -> { target -> { notify, at } }
  const out = new Map<string, Map<string, { notify: boolean; at: number }>>();
  // target -> set of followers (reverse index, rebuilt from `out` on load)
  const rev = new Map<string, Set<string>>();

  const link = (f: string, t: string) => {
    if (!rev.has(t)) rev.set(t, new Set());
    rev.get(t)!.add(f);
  };

  try {
    if (fs.existsSync(path)) {
      const raw = JSON.parse(fs.readFileSync(path, "utf8")) as Record<string, Record<string, { notify: boolean; at: number }>>;
      for (const [f, targets] of Object.entries(raw)) {
        const m = new Map<string, { notify: boolean; at: number }>();
        for (const [t, v] of Object.entries(targets)) {
          m.set(t, { notify: !!v.notify, at: Number(v.at) || 0 });
          link(f, t);
        }
        out.set(f, m);
      }
    }
  } catch {
    out.clear();
    rev.clear();
  }

  const persist = () => {
    try {
      const obj: Record<string, Record<string, { notify: boolean; at: number }>> = {};
      for (const [f, m] of out) obj[f] = Object.fromEntries(m);
      const tmp = `${path}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(obj));
      fs.renameSync(tmp, path);
    } catch {
      /* best effort — the graph is not money */
    }
  };

  return {
    follow(follower, target, notify) {
      const f = follower.toLowerCase();
      const t = target.toLowerCase();
      if (f === t) return; // can't follow yourself
      if (!out.has(f)) out.set(f, new Map());
      const existing = out.get(f)!.get(t);
      out.get(f)!.set(t, { notify: notify ?? existing?.notify ?? false, at: existing?.at ?? Date.now() });
      link(f, t);
      persist();
    },
    unfollow(follower, target) {
      const f = follower.toLowerCase();
      const t = target.toLowerCase();
      out.get(f)?.delete(t);
      rev.get(t)?.delete(f);
      persist();
    },
    setNotify(follower, target, notify) {
      const f = follower.toLowerCase();
      const t = target.toLowerCase();
      const v = out.get(f)?.get(t);
      if (!v) return;
      v.notify = notify;
      persist();
    },
    status(follower, target) {
      const v = out.get(follower.toLowerCase())?.get(target.toLowerCase());
      return { following: !!v, notify: !!v?.notify };
    },
    followerCount: (target) => rev.get(target.toLowerCase())?.size ?? 0,
    followingCount: (follower) => out.get(follower.toLowerCase())?.size ?? 0,
    followers: (target) => [...(rev.get(target.toLowerCase()) ?? [])],
    following: (follower) => [...(out.get(follower.toLowerCase())?.keys() ?? [])],
    notifiersOf: (target) => {
      const t = target.toLowerCase();
      const res: string[] = [];
      for (const f of rev.get(t) ?? []) {
        if (out.get(f)?.get(t)?.notify) res.push(f);
      }
      return res;
    },
  };
}
