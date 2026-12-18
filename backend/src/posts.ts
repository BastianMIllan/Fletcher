// COMMUNITY POSTS — the social feed. A post is a short message by a connected wallet, with up
// to a few tagged slabs whose image renders in the post. Replies are posts with a parentId;
// likes are the set of wallets that liked a post. Auth is the CONNECTED WALLET's claim — no
// signature, the same product decision as chat and profiles (connected = you). Persisted as
// one atomic JSON (tmp+rename), the same pattern as every other store.
//
// A tagged slab is SNAPSHOTTED (name + image) at post time, after the route verifies the
// author owns it — so the post keeps showing the card even after the author later sells it,
// and a viewer never needs an on-chain lookup to render the feed.

export type PostSlab = { mint: string; name: string; image?: string; grade?: string; insuredUsd?: number };

// A tagged user. RESOLVED at the route to the canonical identity (wallet), from whatever
// the author typed — an @x-handle, a 0x wallet, or a linked profile name — then snapshotted
// here so the feed renders the mention as a profile link with zero extra lookups.
export type PostMention = { wallet: string; handle?: string; name?: string };

export type Post = {
  id: string;
  author: string; // wallet, lowercased
  text: string;
  slabs: PostSlab[]; // tagged slabs (ownership verified at the route, snapshotted here)
  mentions: PostMention[]; // tagged users (resolved + snapshotted at the route)
  parentId?: string; // set => a reply to that post
  at: number;
  likes: string[]; // wallets (lowercased) that liked it; count = length
  replyCount: number; // direct replies, denormalized
};

export const POST_TEXT_MAX = 280;
export const POST_SLABS_MAX = 4;
export const POST_MENTIONS_MAX = 10;
export const POST_COOLDOWN_MS = 10_000; // per-wallet, between posts/replies (anti-spam)

/** Post-text hygiene: strip control chars (but keep newlines), collapse runs, cap. */
export function cleanPostText(v: unknown): string {
  if (typeof v !== "string") return "";
  let out = "";
  for (const ch of v) {
    const c = ch.codePointAt(0) ?? 0;
    if (c >= 0x20 && c !== 0x7f) out += ch; // printable only (drops all control chars, incl newlines + tabs)
  }
  return out.replace(/ +/g, " ").trim().slice(0, POST_TEXT_MAX);
}

/** Pull @-mention tokens from post text: `@0x<40 hex>` (a wallet) or `@handle` (1-20 word
 *  chars — an X handle or a profile name). Deduped, capped. The route resolves each token to a
 *  canonical wallet (via the X links + profiles), so an unresolvable @token just stays plain text. */
export function mentionTokens(text: string): string[] {
  const re = /@(0x[0-9a-fA-F]{40}|[A-Za-z0-9_]{1,20})/g;
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null && out.length < POST_MENTIONS_MAX * 2) {
    if (m[1]) out.push(m[1]);
  }
  return [...new Set(out)].slice(0, POST_MENTIONS_MAX);
}

export type PostStore = {
  create(input: { author: string; text: string; slabs: PostSlab[]; mentions: PostMention[]; parentId?: string }): Post;
  get(id: string): Post | undefined;
  feed(opts: { limit: number; before?: number }): Post[];
  byAuthor(author: string, opts: { limit: number; before?: number }): Post[];
  replies(parentId: string): Post[];
  toggleLike(id: string, wallet: string): { liked: boolean; count: number } | undefined;
  /** Delete a post (author only) and its whole reply subtree. undefined = not found / not author. */
  remove(id: string, byWallet: string): { removedIds: string[] } | undefined;
  lastPostAt(author: string): number;
};

export function postStore(dataDir: string): PostStore {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("node:fs") as typeof import("node:fs");
  const path = `${dataDir}/posts.json`;
  let posts: Post[] = [];
  try {
    if (fs.existsSync(path)) posts = JSON.parse(fs.readFileSync(path, "utf8")) as Post[];
  } catch {
    posts = []; // unreadable -> start clean (posts are not money)
  }
  const byId = new Map<string, Post>();
  for (const p of posts) byId.set(p.id, p);

  const persist = () => {
    try {
      const tmp = `${path}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(posts));
      fs.renameSync(tmp, path);
    } catch {
      /* best effort — a post is not money */
    }
  };

  const genId = () => `p_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

  return {
    create({ author, text, slabs, mentions, parentId }) {
      const p: Post = { id: genId(), author: author.toLowerCase(), text, slabs, mentions, at: Date.now(), likes: [], replyCount: 0 };
      if (parentId) {
        p.parentId = parentId;
        const parent = byId.get(parentId);
        if (parent) {
          parent.replyCount += 1;
        }
      }
      posts.push(p);
      byId.set(p.id, p);
      // Bounded retention (ring buffer, newest kept) so the file can't grow without limit.
      if (posts.length > 20000) {
        for (const d of posts.splice(0, posts.length - 20000)) byId.delete(d.id);
      }
      persist();
      return p;
    },
    get: (id) => byId.get(id),
    feed({ limit, before }) {
      const b = before || Infinity;
      return posts
        .filter((p) => !p.parentId && p.at < b)
        .sort((a, z) => z.at - a.at)
        .slice(0, Math.min(Math.max(1, limit), 50));
    },
    byAuthor(author, { limit, before }) {
      const a = author.toLowerCase();
      const b = before || Infinity;
      return posts
        .filter((p) => !p.parentId && p.author === a && p.at < b)
        .sort((x, z) => z.at - x.at)
        .slice(0, Math.min(Math.max(1, limit), 50));
    },
    replies(parentId) {
      return posts.filter((p) => p.parentId === parentId).sort((a, z) => a.at - z.at);
    },
    toggleLike(id, wallet) {
      const p = byId.get(id);
      if (!p) return undefined;
      const w = wallet.toLowerCase();
      const i = p.likes.indexOf(w);
      let liked: boolean;
      if (i >= 0) {
        p.likes.splice(i, 1);
        liked = false;
      } else {
        p.likes.push(w);
        liked = true;
      }
      persist();
      return { liked, count: p.likes.length };
    },
    remove(id, byWallet) {
      const p = byId.get(id);
      if (!p || p.author !== byWallet.toLowerCase()) return undefined; // gone, or not the author
      // Collect the post + every descendant (replies, replies-to-replies, …).
      const removed = new Set<string>([id]);
      for (let grew = true; grew; ) {
        grew = false;
        for (const x of posts) {
          if (x.parentId && removed.has(x.parentId) && !removed.has(x.id)) {
            removed.add(x.id);
            grew = true;
          }
        }
      }
      // If the deleted root was itself a reply, drop its parent's reply count.
      if (p.parentId) {
        const parent = byId.get(p.parentId);
        if (parent) parent.replyCount = Math.max(0, parent.replyCount - 1);
      }
      posts = posts.filter((x) => !removed.has(x.id));
      for (const rid of removed) byId.delete(rid);
      persist();
      return { removedIds: [...removed] };
    },
    lastPostAt(author) {
      const a = author.toLowerCase();
      let last = 0;
      for (const p of posts) if (p.author === a && p.at > last) last = p.at;
      return last;
    },
  };
}
