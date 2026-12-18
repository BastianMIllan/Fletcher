// SOCIAL SIGNATURE TIER — opt-in wallet verification for the social layer (posts, likes,
// follows, notifications). The frictionless wallet-claim tier is untouched: a wallet that has
// never signed keeps posting / deleting / reading notifications exactly as before. A wallet
// becomes VERIFIED the first time it creates a post with a valid EIP-191 signature; from then
// on, destructive/private actions on that wallet (post deletes, notification reads) REQUIRE a
// signature — closing impersonated deletes and the world-readable inbox for wallets that opted
// in, with zero behavior change for everyone else. Signed posts render verified:true in feeds.
//
// Byte-exact message templates (EIP-191 personal_sign; ts = Date.now() in ms, +-10 min —
// the same policy as every other verifySig route on this worker):
//   post           "FLETCHER: post <keccak256-hex-of-content> ts <ts>"
//                  content = the exact `text` string sent in the request body ("" when absent),
//                  hashed as UTF-8 bytes; hex is 0x-prefixed lowercase (ethers id(text)).
//                  MUST be pre-sanitized: the worker stores/renders cleanPostText(text) and
//                  rejects (400) a signed post whose text sanitization would alter, so the
//                  verified badge always attests to the exact displayed bytes.
//   like           "FLETCHER: social like <postId> ts <ts>"
//   follow         "FLETCHER: social follow <targetWallet> ts <ts>"     (target lowercased)
//   unfollow       "FLETCHER: social unfollow <targetWallet> ts <ts>"   (target lowercased)
//   delete         "FLETCHER: social delete <postId> ts <ts>"
//   notifications  "FLETCHER: notifications <wallet> ts <ts>"           (wallet lowercased)
//
// Persistence: a small sidecar (social-auth.json in DATA_DIR) — the Post row shape in posts.ts
// is deliberately untouched. Atomic tmp+rename writes, best-effort, same pattern as the other
// social stores. The verified-post set is capped to match posts.json's own 20k ring buffer.

import { join, resolve } from "node:path";

/** Unverified (unsigned) posters: stricter anti-spam interval than the original 10s. */
export const UNSIGNED_POST_COOLDOWN_MS = 30_000;
/** Signed posters keep the original per-wallet interval. */
export const SIGNED_POST_COOLDOWN_MS = 10_000;

export function postSigMessage(contentHash: string, ts: number | undefined): string {
  return `FLETCHER: post ${contentHash} ts ${ts}`;
}
export function socialActionMessage(action: "like" | "follow" | "unfollow" | "delete", target: string, ts: number | undefined): string {
  return `FLETCHER: social ${action} ${target} ts ${ts}`;
}
export function notificationsSigMessage(wallet: string, ts: number | undefined): string {
  return `FLETCHER: notifications ${wallet} ts ${ts}`;
}

export type SocialAuthStore = {
  /** Has this wallet EVER created a post with a valid signature? (Locks deletes + notification reads.) */
  isVerifiedWallet(wallet: string): boolean;
  /** Was this specific post created with a valid signature? (Feeds render verified:true.) */
  isVerifiedPost(postId: string): boolean;
  /** Record a signed post: the post shows verified and the wallet is verified from now on. */
  markVerifiedPost(postId: string, wallet: string): void;
  /** Drop deleted posts from the sidecar (the wallet stays verified forever). */
  forgetPosts(postIds: string[]): void;
};

const POSTS_CAP = 20_000; // matches the posts.json ring buffer bound

let instance: SocialAuthStore | undefined;

/** Lazy singleton; dataDir resolved the same way as referral.ts / maintenance.ts (DATA_DIR env). */
export function socialAuth(): SocialAuthStore {
  if (instance) return instance;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("node:fs") as typeof import("node:fs");
  const dir = resolve(process.env.DATA_DIR || join(__dirname, "..", ".saga-state"));
  const path = join(dir, "social-auth.json");
  let wallets = new Set<string>();
  let posts = new Map<string, true>();
  try {
    if (fs.existsSync(path)) {
      const raw = JSON.parse(fs.readFileSync(path, "utf8")) as { wallets?: string[]; posts?: string[] };
      wallets = new Set((raw.wallets ?? []).map((w) => String(w).toLowerCase()));
      posts = new Map((raw.posts ?? []).map((id) => [String(id), true as const]));
    }
  } catch {
    wallets = new Set();
    posts = new Map(); // unreadable -> start clean (a badge is not money)
  }
  const persist = () => {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${path}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ wallets: [...wallets], posts: [...posts.keys()] }));
      fs.renameSync(tmp, path);
    } catch {
      /* best effort */
    }
  };
  instance = {
    isVerifiedWallet: (wallet) => wallets.has(wallet.toLowerCase()),
    isVerifiedPost: (postId) => posts.has(postId),
    markVerifiedPost(postId, wallet) {
      wallets.add(wallet.toLowerCase());
      posts.set(postId, true);
      // Bounded retention (oldest first — Map preserves insertion order).
      while (posts.size > POSTS_CAP) {
        const oldest = posts.keys().next().value;
        if (oldest === undefined) break;
        posts.delete(oldest);
      }
      persist();
    },
    forgetPosts(postIds) {
      let changed = false;
      for (const id of postIds) if (posts.delete(id)) changed = true;
      if (changed) persist();
    },
  };
  return instance;
}
