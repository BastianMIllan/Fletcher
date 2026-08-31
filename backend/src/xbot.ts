// FLETCHER X BOT — tweet-to-rip.
//
// A linked user tweets "@Fletcher_cards open a $25 gacha" and the bot runs a REAL rip on the
// existing saga rail:
//
//   mention -> Claude Haiku parses intent -> link lookup (X account <-> wallet) ->
//   CC availability probe (same turbo as the buy) -> live CC price -> balance + allowance
//   check -> worker.startRip (saga armed FIRST) -> XBotIntake.depositFor pulls the user's
//   USDC into the normal Intake -> saga sweeps/bridges/buys/mints exactly like a browser rip
//   -> bot replies with the card pulled.
//
// Money safety mirrors the browser flow: the saga is started BEFORE any money moves, the
// deposit is tagged by the sagaId, and a pre-purchase failure refunds to XBotIntake which
// forwardRefund()s back to the user's wallet (exactly-once, on-chain guarded).
//
// Linking lives in the durable XLinkStore (atomic JSON, same pattern as the saga stores):
// the Next.js app verifies X ownership via OAuth + the wallet via EIP-191 signature, then
// POSTs /xbot/link server-side (shared-secret gated).

import { createHmac, randomBytes } from "node:crypto";
import { Contract, type Signer } from "ethers";
import Anthropic from "@anthropic-ai/sdk";
import type { Worker } from "./worker";

type Hex = `0x${string}`;

// =============================================================================
// LINK STORE — X account <-> wallet, durable.
// =============================================================================

export type XLink = {
  xUserId: string; //  X's immutable numeric user id (handles can be renamed — never key on them)
  handle: string; //   current @handle, for replies + display
  wallet: Hex;
  linkedAt: number;
  hidden?: boolean; // user hid their X tag from the public leaderboard (default: shown)
};

export type XLinkStore = {
  byXUserId(id: string): XLink | undefined;
  byWallet(wallet: string): XLink | undefined;
  list(): XLink[];
  link(l: Omit<XLink, "linkedAt">): XLink;
  unlink(wallet: string): boolean;
  setHidden(wallet: string, hidden: boolean): boolean;
};

/** Durable handle<->wallet links (atomic write, same pattern as the saga stores).
 *  One wallet, one X account — relinking either side replaces the old pair. */
export function xLinkStore(dataDir: string): XLinkStore {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("node:fs") as typeof import("node:fs");
  const path = `${dataDir}/xbot-links.json`;
  let links: XLink[] = [];
  try {
    if (fs.existsSync(path)) links = JSON.parse(fs.readFileSync(path, "utf8")) as XLink[];
  } catch (e) {
    throw new Error(`xbot links ${path} unreadable — fix/remove before serving: ${String(e)}`);
  }
  const persist = () => {
    const tmp = `${path}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(links, null, 2));
    fs.renameSync(tmp, path);
  };
  return {
    byXUserId: (id) => links.find((l) => l.xUserId === id),
    byWallet: (w) => links.find((l) => l.wallet.toLowerCase() === w.toLowerCase()),
    list: () => links.slice(),
    link(l) {
      // Preserve the hidden preference across a relink of the same wallet.
      const prevHidden = links.find((x) => x.wallet.toLowerCase() === l.wallet.toLowerCase())?.hidden;
      links = links.filter((x) => x.xUserId !== l.xUserId && x.wallet.toLowerCase() !== l.wallet.toLowerCase());
      const full: XLink = { ...l, wallet: l.wallet.toLowerCase() as Hex, linkedAt: Date.now(), hidden: prevHidden };
      links.push(full);
      persist();
      return full;
    },
    unlink(w) {
      const before = links.length;
      links = links.filter((l) => l.wallet.toLowerCase() !== w.toLowerCase());
      if (links.length !== before) persist();
      return links.length !== before;
    },
    setHidden(w, hidden) {
      const l = links.find((x) => x.wallet.toLowerCase() === w.toLowerCase());
      if (!l) return false;
      l.hidden = hidden;
      persist();
      return true;
    },
  };
}

// Canonical link/unlink auth messages — MUST byte-match the FLETCHER frontend (QUIVER
// lib/x-oauth.ts + app/link + app/points; the wallet signs these, gasless, so nobody can
// claim someone else's wallet just by logging into X). Changing one side breaks linking.
export const xLinkMessage = (handle: string, wallet: string, ts: number) =>
  `FLETCHER: link X @${handle} to ${wallet.toLowerCase()} ts ${ts}`;
export const xUnlinkMessage = (wallet: string, ts: number) => `FLETCHER: unlink X from ${wallet.toLowerCase()} ts ${ts}`;
export const xTagVisibilityMessage = (hidden: boolean, wallet: string, ts: number) =>
  `FLETCHER: x-tag ${hidden ? "hide" : "show"} ${wallet.toLowerCase()} ts ${ts}`;

// =============================================================================
// X API — app-only reads (mentions) + OAuth 1.0a user-context writes (replies).
// =============================================================================

export type XCreds = {
  bearer: string; //       app-only bearer: GET mentions
  apiKey: string; //       OAuth 1.0a consumer + bot-account token: POST /2/tweets
  apiSecret: string;
  accessToken: string;
  accessSecret: string;
  botUserId: string; //    @Fletcher_cards' numeric id (GET /2/users/me once to find it)
  botHandle: string; //    without the @
};

const X_API = "https://api.x.com";

/** RFC 3986 percent-encoding (encodeURIComponent misses !'()* — OAuth1 requires them). */
const pct = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

/** OAuth 1.0a HMAC-SHA1 Authorization header. Body params are NOT signed for application/json or
 *  multipart (only the oauth params + any QUERY params, per spec). The signature base must use the
 *  base URL WITHOUT its query string and fold the query params into the parameter string, so a GET
 *  like media/upload?command=STATUS&media_id=... signs correctly (needed for chunked video upload).
 *  For a URL with no query this is byte-identical to the previous behavior. */
export function oauth1Header(method: string, url: string, creds: Pick<XCreds, "apiKey" | "apiSecret" | "accessToken" | "accessSecret">): string {
  const u = new URL(url);
  const baseUrl = `${u.origin}${u.pathname}`; // query stripped — it goes into the parameter string
  const oauth: Record<string, string> = {
    oauth_consumer_key: creds.apiKey,
    oauth_nonce: randomBytes(16).toString("hex"),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: Math.floor(Date.now() / 1000).toString(),
    oauth_token: creds.accessToken,
    oauth_version: "1.0",
  };
  // Parameter string = oauth params + query params, all sorted together (query values excluded from
  // the Authorization header itself, which only ever carries the oauth_* fields).
  const all: Record<string, string> = { ...oauth };
  u.searchParams.forEach((v, k) => { all[k] = v; });
  const paramStr = Object.keys(all).sort().map((k) => `${pct(k)}=${pct(all[k]!)}`).join("&");
  const base = [method.toUpperCase(), pct(baseUrl), pct(paramStr)].join("&");
  oauth.oauth_signature = createHmac("sha1", `${pct(creds.apiSecret)}&${pct(creds.accessSecret)}`).update(base).digest("base64");
  return "OAuth " + Object.keys(oauth).sort().map((k) => `${pct(k)}="${pct(oauth[k]!)}"`).join(", ");
}

// `replyTo` carries the ids of tweets THIS mention is a reply to — used to match a
// "sell"/"keep" reply back to the rip-result tweet it answers.
type Mention = { id: string; text: string; authorId: string; handle: string; replyTo: string[] };

async function fetchMentions(creds: XCreds, sinceId?: string): Promise<Mention[]> {
  const url = new URL(`${X_API}/2/users/${creds.botUserId}/mentions`);
  url.searchParams.set("max_results", "25");
  url.searchParams.set("tweet.fields", "author_id,referenced_tweets");
  url.searchParams.set("expansions", "author_id");
  url.searchParams.set("user.fields", "username");
  if (sinceId) url.searchParams.set("since_id", sinceId);
  const r = await fetch(url, { headers: { authorization: `Bearer ${creds.bearer}` } });
  if (r.status === 429) return []; // rate-limited — next tick picks up where since_id left off
  if (!r.ok) throw new Error(`X mentions ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j = (await r.json()) as {
    data?: { id: string; text: string; author_id: string; referenced_tweets?: { type: string; id: string }[] }[];
    includes?: { users?: { id: string; username: string }[] };
  };
  const users = new Map((j.includes?.users ?? []).map((u) => [u.id, u.username]));
  // Oldest first, so since_id advances in order and a crash mid-batch never skips a tweet.
  return (j.data ?? [])
    .map((t) => ({
      id: t.id,
      text: t.text,
      authorId: t.author_id,
      handle: users.get(t.author_id) ?? "",
      replyTo: (t.referenced_tweets ?? []).filter((r2) => r2.type === "replied_to").map((r2) => r2.id),
    }))
    .reverse();
}

/** Candidate origins to fetch a card image from: the given URL first, then the SAME path on a
 *  domain-independent fallback frontend (X_IMAGE_FALLBACK_BASE, default the always-up onrender app),
 *  deduped by host. The image is fetched server-side and re-uploaded to X as raw bytes, so the origin
 *  is never shown to anyone — this only guarantees the fetch can succeed even when the custom domain's
 *  DNS is down (as on 2026-08-29), which otherwise strips the image off every tweet. */
export function imageFetchCandidates(
  imageUrl: string,
  fallbackBase: string = process.env.X_IMAGE_FALLBACK_BASE || "https://fletcher.onrender.com",
  log?: (m: string) => void,
): string[] {
  const out = [imageUrl];
  try {
    const u = new URL(imageUrl); // absolute? (a relative/blank URL can't be origin-swapped)
    try {
      const fb = new URL(fallbackBase);
      if (u.host !== fb.host) out.push(`${fb.origin}${u.pathname}${u.search}`);
    } catch {
      // A malformed X_IMAGE_FALLBACK_BASE (e.g. missing scheme) must not silently drop the fallback
      // for a valid primary — log loudly so the misconfig is visible, and keep the primary candidate.
      log?.(`xbot: X_IMAGE_FALLBACK_BASE is not a valid URL (${String(fallbackBase).slice(0, 60)}) — no image fallback origin`);
    }
  } catch {
    /* relative/blank primary URL — nothing to swap */
  }
  return out;
}

/** Download an image and upload it to X; returns a media_id to attach to a tweet (null on any
 *  failure — a missing image must never block the result reply). Multipart body is excluded
 *  from the OAuth1 signature base, so only the oauth params are signed.
 *  Uses the v2 media endpoint — the v1.1 upload.x.com endpoint is SUNSET on current API tiers
 *  and fails silently, which would strip the card image from every result tweet. */
export async function uploadMedia(creds: XCreds, imageUrl: string, log?: (m: string) => void): Promise<string | null> {
  // RETRY + ORIGIN FALLBACK: a transient render/upload hiccup — OR a dead custom-domain DNS — used to
  // silently drop the image and post a text-only tweet (the "where's the slab" bug; on 2026-08-29 the
  // fletcher.cards DNS outage made EVERY slab-draw tweet imageless, so X auto-previewed the blockscout
  // link as a broken card). Retry with backoff AND fetch the image from whichever origin answers (custom
  // domain when up, onrender fallback when not) so a domain outage can never strip a tweet's art again.
  const candidates = imageFetchCandidates(imageUrl, undefined, log);
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      // Try each origin until one returns a REAL image. Falling through on a bad body (0 bytes, or a
      // 200 HTML error page from a half-recovered domain) — not just on !ok — is what lets the onrender
      // fallback rescue a primary that is "up but broken", not only one whose DNS is dead.
      let bytes: ArrayBuffer | null = null;
      let contentType = "image/png";
      for (const u of candidates) {
        // eslint-disable-next-line no-await-in-loop
        const res = await fetch(u, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
        if (!res?.ok) { if (res) log?.(`xbot: media fetch ${res.status} ${u.slice(0, 90)}`); continue; }
        const ct = res.headers.get("content-type") || "";
        // eslint-disable-next-line no-await-in-loop
        const buf = await res.arrayBuffer();
        if (buf.byteLength === 0) { log?.(`xbot: media fetch 0 bytes ${u.slice(0, 90)}`); continue; }
        if (ct && !/^image\//i.test(ct)) { log?.(`xbot: media fetch non-image (${ct}) ${u.slice(0, 90)}`); continue; }
        bytes = buf; contentType = ct || "image/png"; break;
      }
      if (!bytes) {
        log?.(`xbot: media fetch failed on all origins (attempt ${attempt}/3) ${imageUrl.slice(0, 90)}`);
        await new Promise((r) => setTimeout(r, 1500 * attempt));
        continue;
      }
      if (bytes.byteLength > 5_000_000) return null; // X image cap; skip oversized art rather than fail
      const uploadUrl = "https://api.x.com/2/media/upload";
      const form = new FormData();
      form.append("media", new Blob([bytes], { type: contentType }));
      form.append("media_category", "tweet_image"); // REQUIRED on v2 — omitting it is a 400 (seen live 2026-07-11)
      const r = await fetch(uploadUrl, { method: "POST", headers: { authorization: oauth1Header("POST", uploadUrl, creds) }, body: form, signal: AbortSignal.timeout(30_000) });
      if (!r.ok) {
        log?.(`xbot: media upload ${r.status}: ${(await r.text()).slice(0, 120)} (attempt ${attempt}/3)`);
        await new Promise((r) => setTimeout(r, 1500 * attempt));
        continue;
      }
      const j = (await r.json()) as { data?: { id?: string }; media_id_string?: string };
      return j.data?.id ?? j.media_id_string ?? null; // v2 shape, v1.1 kept as a fallback parse
    } catch (e) {
      log?.(`xbot: media attempt ${attempt}/3 error: ${String(e).slice(0, 100)}`);
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
  return null;
}

/** Upload a VIDEO to X and return a media_id to attach to a tweet (null on any failure — a missing
 *  video must never block the result reply; the caller falls back to the still image). Video needs the
 *  CHUNKED async flow (INIT -> APPEND chunks -> FINALIZE -> poll STATUS until transcode succeeds), which
 *  is entirely different from the single-shot image upload. `source` is the rendered MP4: either an https
 *  URL (fetched here) or raw bytes. Same OAuth1 discipline as uploadMedia (multipart body excluded from
 *  the signature base). Used by the rip-video pipeline; keep uploadMedia (PNG) as the instant fallback. */
export async function uploadVideo(creds: XCreds, source: string | ArrayBuffer, log?: (m: string) => void): Promise<string | null> {
  const UP = "https://api.x.com/2/media/upload";
  const CHUNK = 4_000_000; // 4MB per APPEND (X caps a chunk at 5MB; leave headroom)
  const MAX_BYTES = 512_000_000; // X tweet-video ceiling
  try {
    // 1) Get the MP4 bytes (fetch the render URL, or accept bytes directly).
    let buf: ArrayBuffer;
    if (typeof source === "string") {
      const r = await fetch(source, { signal: AbortSignal.timeout(60_000) });
      if (!r.ok) { log?.(`xbot: video fetch ${r.status} ${source.slice(0, 90)}`); return null; }
      buf = await r.arrayBuffer();
    } else {
      buf = source;
    }
    const total = buf.byteLength;
    if (total === 0) { log?.(`xbot: video is 0 bytes — skipping`); return null; }
    if (total > MAX_BYTES) { log?.(`xbot: video ${total} bytes over X's ${MAX_BYTES} cap — skipping`); return null; }

    // 2) INIT — declare size/type; get the media_id the rest of the flow appends to.
    const initForm = new FormData();
    initForm.append("command", "INIT");
    initForm.append("total_bytes", String(total));
    initForm.append("media_type", "video/mp4");
    initForm.append("media_category", "tweet_video");
    const initRes = await fetch(UP, { method: "POST", headers: { authorization: oauth1Header("POST", UP, creds) }, body: initForm });
    if (!initRes.ok) { log?.(`xbot: video INIT ${initRes.status}: ${(await initRes.text()).slice(0, 160)}`); return null; }
    const initJson = (await initRes.json()) as { data?: { id?: string }; media_id_string?: string };
    const mediaId = initJson.data?.id ?? initJson.media_id_string;
    if (!mediaId) { log?.(`xbot: video INIT returned no media_id`); return null; }

    // 3) APPEND — upload the bytes in ordered chunks.
    const bytes = new Uint8Array(buf);
    for (let seg = 0, off = 0; off < total; seg++, off += CHUNK) {
      const slice = bytes.subarray(off, Math.min(off + CHUNK, total));
      const form = new FormData();
      form.append("command", "APPEND");
      form.append("media_id", mediaId);
      form.append("segment_index", String(seg));
      form.append("media", new Blob([slice], { type: "application/octet-stream" }));
      // eslint-disable-next-line no-await-in-loop
      const ar = await fetch(UP, { method: "POST", headers: { authorization: oauth1Header("POST", UP, creds) }, body: form, signal: AbortSignal.timeout(60_000) });
      if (!ar.ok) { log?.(`xbot: video APPEND seg ${seg} ${ar.status}: ${(await ar.text()).slice(0, 120)}`); return null; }
    }

    // 4) FINALIZE — X begins async transcode; processing_info tells us to poll.
    const finForm = new FormData();
    finForm.append("command", "FINALIZE");
    finForm.append("media_id", mediaId);
    const finRes = await fetch(UP, { method: "POST", headers: { authorization: oauth1Header("POST", UP, creds) }, body: finForm });
    if (!finRes.ok) { log?.(`xbot: video FINALIZE ${finRes.status}: ${(await finRes.text()).slice(0, 160)}`); return null; }
    let proc = ((await finRes.json()) as { processing_info?: { state?: string; check_after_secs?: number } }).processing_info;

    // 5) STATUS — poll until transcode succeeds (or fails). No processing_info => already ready.
    const deadline = Date.now() + 180_000;
    while (proc && (proc.state === "pending" || proc.state === "in_progress")) {
      const wait = Math.min(15, Math.max(1, proc.check_after_secs ?? 3));
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, wait * 1000));
      if (Date.now() > deadline) { log?.(`xbot: video ${mediaId} transcode timed out`); return null; }
      const statusUrl = `${UP}?command=STATUS&media_id=${mediaId}`;
      // eslint-disable-next-line no-await-in-loop
      const sr = await fetch(statusUrl, { headers: { authorization: oauth1Header("GET", statusUrl, creds) } });
      if (!sr.ok) { log?.(`xbot: video STATUS ${sr.status}`); return null; }
      // eslint-disable-next-line no-await-in-loop
      proc = ((await sr.json()) as { processing_info?: { state?: string; check_after_secs?: number } }).processing_info;
    }
    if (proc && proc.state !== "succeeded") { log?.(`xbot: video ${mediaId} transcode state=${proc.state} (not succeeded)`); return null; }
    return mediaId;
  } catch (e) {
    log?.(`xbot: video upload error: ${String(e).slice(0, 140)}`);
    return null;
  }
}

/** X wraps every URL to 23 chars (t.co). Send the FULL raw text when X will accept it; only
 *  truncate when the X-computed length actually exceeds 280 — else a long explorer URL gets
 *  chopped mid-string (a latent bug in the sell-receipt reply, fixed here for all posts). */
export function fitTweetText(text: string): string {
  const weight = (t: string): number => t.replace(/https?:\/\/\S+/g, "x".repeat(23)).length;
  if (weight(text) <= 280) return text;
  // Over the limit (X counts every URL as 23 t.co chars). Trim from the END at WHITESPACE boundaries
  // so a URL is NEVER chopped mid-string — a raw slice() cut the blockscout tx hash in half and made
  // every slab-draw "On-chain:" link 422 (2026-08-29). Splitting on whitespace keeps each URL whole.
  const tokens = text.split(/(\s+)/); // whitespace kept as its own tokens
  let out = "";
  for (const tok of tokens) {
    if (weight(out + tok) > 279) break; // leave room for the ellipsis
    out += tok;
  }
  out = out.replace(/\s+$/, "");
  if (!out) return text.replace(/https?:\/\/\S+/g, "").slice(0, 279) + "…"; // degenerate: giant leading token
  return /https?:\/\/\S+$/.test(out) ? out : out + "…"; // never glue "…" onto a URL
}

/** Post a reply; returns the new tweet's id (null on failure). Optional media_ids attach art. */
async function postReply(creds: XCreds, text: string, inReplyTo: string, mediaIds?: string[]): Promise<string | null> {
  const url = `${X_API}/2/tweets`;
  const payload: Record<string, unknown> = { text: fitTweetText(text), reply: { in_reply_to_tweet_id: inReplyTo } };
  if (mediaIds && mediaIds.length) payload.media = { media_ids: mediaIds };
  const r = await fetch(url, {
    method: "POST",
    headers: { authorization: oauth1Header("POST", url, creds), "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!r.ok) throw new Error(`X reply ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j = (await r.json()) as { data?: { id?: string } };
  return j.data?.id ?? null;
}

/** Delete a tweet by id (X API v2 DELETE /2/tweets/:id). Used to remove a broken post before re-posting
 *  it fixed (e.g. an imageless slab-draw tweet from the domain outage). Throws on a non-2xx so the caller
 *  can decide whether to proceed; returns whether X reported it deleted. */
export async function deleteTweet(creds: XCreds, tweetId: string): Promise<boolean> {
  const url = `${X_API}/2/tweets/${tweetId}`;
  const r = await fetch(url, { method: "DELETE", headers: { authorization: oauth1Header("DELETE", url, creds) } });
  if (!r.ok) throw new Error(`X delete ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j = (await r.json()) as { data?: { deleted?: boolean } };
  return j.data?.deleted === true;
}

/** Post a STANDALONE tweet (no reply) with optional media — used by the holder giveaway engine. */
export async function postTweet(creds: XCreds, text: string, mediaIds?: string[]): Promise<string | null> {
  const url = `${X_API}/2/tweets`;
  const payload: Record<string, unknown> = { text: fitTweetText(text) };
  if (mediaIds && mediaIds.length) payload.media = { media_ids: mediaIds };
  const r = await fetch(url, {
    method: "POST",
    headers: { authorization: oauth1Header("POST", url, creds), "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!r.ok) throw new Error(`X tweet ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j = (await r.json()) as { data?: { id?: string } };
  return j.data?.id ?? null;
}

// =============================================================================
// INTENT PARSER — Claude Haiku turns a free-form tweet into {machineSlug, turbo}.
// =============================================================================

export type TweetIntent =
  | { action: "rip"; machineSlug: string; turbo: boolean }
  | { action: "unclear" }
  | { action: "ignore" };

export type CcMachine = { code: string; name?: string; price: number };

const INTENT_TOOL = {
  name: "tweet_intent",
  description: "The parsed intent of a tweet that mentioned the gacha bot.",
  input_schema: {
    type: "object" as const,
    properties: {
      action: {
        type: "string",
        enum: ["rip", "unclear", "ignore"],
        description:
          "rip = the tweet clearly asks to open a gacha pack and maps to exactly one machine; unclear = it wants a rip but the pack is ambiguous or unknown; ignore = no rip request (greeting, question, spam).",
      },
      machineSlug: { type: "string", description: "The chosen machine code, REQUIRED when action is rip. Must be one of the listed codes." },
      turbo: { type: "boolean", description: "true only if the tweet explicitly asks for turbo (auto-sell commons for cash)." },
    },
    required: ["action"],
    additionalProperties: false,
  },
};

/** Parse with Haiku when a key is configured; deterministic keyword fallback otherwise. */
export async function parseTweetIntent(text: string, machines: CcMachine[], anthropic?: Anthropic): Promise<TweetIntent> {
  const cleaned = text.replace(/@\w+/g, " ").replace(/\s+/g, " ").trim();
  // FREE PRE-GATE: a tweet with zero rip-ish words ("hey check this project out") is ignored
  // without spending a Haiku call. Anything that MIGHT be an ask falls through to the model.
  if (!/\b(open|rip|pull|gacha|pack|buy|turbo)\b/i.test(cleaned) && !/\$\s?\d/.test(cleaned)) {
    return { action: "ignore" };
  }
  if (!anthropic) return keywordIntent(cleaned, machines);
  const catalog = machines.map((m) => `- ${m.code}: ${m.name ?? m.code} ($${m.price})`).join("\n");
  try {
    const res = await anthropic.messages.create({
      model: "claude-haiku-4-5",
      max_tokens: 300,
      system:
        "You parse tweets sent to @-mention a Collector Crypt gacha bot. Decide if the tweet asks to open a gacha pack and which machine it means. Match by price ('open a $25 gacha' -> the $25 machine), by name ('starter pack' -> the starter machine), or by franchise ('a one piece pack' -> the cheapest One Piece machine unless a price narrows it). If a stated price matches MORE THAN ONE machine, prefer the Pokemon one (it is the flagship) — do not return unclear for a price tie. If a stated budget matches no machine exactly, pick the most expensive machine at or under the budget. A GIFT ('gift a $25 pack to someone', 'send a $50 gacha to a friend') still opens a pack — return rip with that machine; who receives it is handled elsewhere. If the tweet does not ask for a rip at all, action is ignore. Return unclear only when it asks for a rip but neither a price, name, nor franchise points anywhere.\n\nMachines available right now:\n" +
        catalog,
      messages: [{ role: "user", content: cleaned }],
      tools: [INTENT_TOOL],
      tool_choice: { type: "tool", name: "tweet_intent" },
    });
    const block = res.content.find((b) => b.type === "tool_use");
    const input = (block && block.type === "tool_use" ? block.input : {}) as { action?: string; machineSlug?: string; turbo?: boolean };
    if (input.action === "rip" && input.machineSlug && machines.some((m) => m.code === input.machineSlug)) {
      return { action: "rip", machineSlug: input.machineSlug, turbo: !!input.turbo };
    }
    if (input.action === "ignore") return { action: "ignore" };
    return { action: "unclear" };
  } catch {
    return keywordIntent(cleaned, machines); // Haiku unreachable — degrade, never drop the tweet
  }
}

/** Detect a GIFT request in a raw tweet: it explicitly says "gift" and tags a recipient
 *  @handle that isn't the bot itself. Returns { isGift, recipient }. The recipient is parsed
 *  from the RAW text (parseTweetIntent strips @mentions, so the machine parser can't see it).
 *  A gift with no recipient tagged is surfaced back to the sender ("tag who to gift it to"). */
export function parseGiftTarget(text: string, botHandle: string): { isGift: boolean; recipient: string | null } {
  if (!/\bgift(s|ing|ed)?\b/i.test(text)) return { isGift: false, recipient: null };
  const bot = botHandle.toLowerCase().replace(/^@/, "");
  const recipient = [...text.matchAll(/@(\w{1,15})/g)]
    .map((mm) => mm[1] ?? "")
    .find((h) => h && h.toLowerCase() !== bot) ?? null;
  return { isGift: true, recipient };
}

/** No-AI fallback: price ("$25") or name-word match against the live catalog. */
function keywordIntent(text: string, machines: CcMachine[]): TweetIntent {
  const t = text.toLowerCase();
  if (!/\b(open|rip|pull|gacha|pack)\b/.test(t)) return { action: "ignore" };
  const turbo = /\bturbo\b/.test(t);
  const priceMatch = t.match(/\$\s?(\d+)/);
  if (priceMatch) {
    const budget = Number(priceMatch[1]);
    const exact = machines.find((m) => m.price === budget);
    const under = [...machines].filter((m) => m.price <= budget).sort((a, b) => b.price - a.price)[0];
    const pick = exact ?? under;
    if (pick) return { action: "rip", machineSlug: pick.code, turbo };
  }
  for (const m of machines) {
    const words = `${m.name ?? ""} ${m.code}`.toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 3);
    if (words.some((w) => t.includes(w))) return { action: "rip", machineSlug: m.code, turbo };
  }
  return { action: "unclear" };
}

// =============================================================================
// THE BOT — mention poller + rip executor + result replier (maintenance-tick driven).
// =============================================================================

export type XBotConfig = {
  worker: Worker;
  signer: Signer; //            treasury signer — the XBotIntake operator (depositFor/forwardRefund)
  botHandle: string; //         our own @handle — excluded when parsing a gift's recipient
  links: XLinkStore;
  xbotIntakeAddress: string;
  usdcAddress: string;
  vaultRecipient: string; //    our Solana vault (CC altRecipient), same as browser rips
  dataDir: string;
  siteUrl: string; //           where /link lives, for the "not linked" reply
  x: XCreds;
  anthropicKey?: string; //     Haiku intent parsing; keyword fallback when unset
  ccGachaUrl?: string; //       default https://gacha.collectorcrypt.com
  pollMs?: number; //           mentions poll interval (default 120s — X Basic tier budget)
  maxRipsPerHour?: number; //   per-user safety valve (default 10)
  log?: (m: string) => void;
};

type PendingRip = {
  sagaId: Hex;
  tweetId: string;
  xUserId: string;
  handle: string;
  wallet: Hex;
  machineSlug: string;
  machineName: string;
  priceUsd: number;
  depositUsdc: string; // exact pull amount — the settle loop can re-attempt funding with it
  turbo: boolean;
  startedAt: number;
  replyTries?: number; // failed result-reply attempts — retried next tick, capped (a 402/429 window must not eat the result)
};

// After a kept-able rip lands, the bot's result tweet asks SELL or KEEP; this is what it needs
// to act on the user's reply. Keyed by the RESULT tweet id, so a reply to it matches exactly.
type Decision = {
  resultTweetId: string;
  xUserId: string;
  handle: string;
  wallet: Hex;
  cardMint: string;
  cardName: string;
  mirrorTokenId: string;
  buybackUsdc: string; // CC's live quote at result time (re-quoted at sell time, this is display)
  at: number;
};

type PendingSell = {
  sellSagaId: Hex;
  replyToTweetId: string; // the user's "sell" tweet — where the payout confirmation goes
  handle: string;
  cardName: string;
  startedAt: number;
};

type XBotState = {
  sinceId?: string;
  lastPollAt: number;
  processed: Record<string, string>; // tweetId -> outcome (dedupe — a tweet is acted on at most once)
  pending: Record<string, PendingRip>; // sagaId -> rip awaiting a result reply
  decisions: Record<string, Decision>; // resultTweetId -> awaiting SELL/KEEP
  pendingSells: Record<string, PendingSell>; // sellSagaId -> sell awaiting payout confirmation
  ripTimes: Record<string, number[]>; // xUserId -> epoch ms of recent rips (hourly cap)
  botTweets: string[]; // ids WE posted — the loop guard skips exactly these, so a human
  //                      tweeting manually FROM the bot account still works like anyone else
  invitedAt?: Record<string, number>; // xUserId -> last invite/menu reply (per-user cooldown vs spam)
  replyBudget?: number[]; // epoch ms of guarded (invite/menu) replies in the last 24h (global cap)
  pendingGifts?: Record<string, PendingGift>; // sagaId -> gift-by-tweet awaiting funding + its claim-link reply
};

/** A gift a linked user sent by tweet. Unlike a rip it has no result to report — once funded it
 *  parks at awaiting_open for the recipient, so we only track it until funding lands and the
 *  claim-link reply is posted, then drop it (it never blocks the sender's own rips). */
type PendingGift = {
  sagaId: Hex;
  token: string; //       the bearer claim token (the link the recipient opens)
  tweetId: string;
  xUserId: string;
  wallet: Hex; //         the SENDER's linked wallet (pays + owns refunds)
  recipient: string; //   the recipient's @handle (bound; only they can claim)
  machineName: string;
  priceUsd: number;
  depositUsdc: string;
  startedAt: number;
  replyTries?: number;
};

const XBOT_INTAKE_ABI = [
  "function depositFor(address user, bytes32 sagaId, uint256 amount)",
  "function forwardRefund(bytes32 sagaId)",
  "function refundForwarded(bytes32) view returns (bool)",
  "function ripUser(bytes32) view returns (address)",
];
const ERC20_READ_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
];
const MIRROR_READ_ABI = ["function isApprovedForAll(address owner, address operator) view returns (bool)"];

/** Pull year + grader out of a graded-slab card name (e.g. "2020 Pokemon Charizard PSA 10"). */
export function parseCardMeta(name: string): { year?: string; grade?: string } {
  const year = /\b(19|20)\d{2}\b/.exec(name)?.[0];
  const grade = /\b(PSA|CGC|BGS|SGC)\s?(?:GEM\s?MT\s?)?(\d{1,2}(?:\.\d)?)\b/i.exec(name);
  return { year, grade: grade ? `${grade[1]!.toUpperCase()} ${grade[2]!}` : undefined };
}

/** "sell" / "keep" / unclear, from the user's reply to a result tweet.
 *  A sale is IRREVERSIBLE, so this errs conservative: negated verbs don't count
 *  ("keep it, don't sell" is a KEEP, not a sell — the old sell-first check got that wrong),
 *  and if both intents appear un-negated we ask again rather than guess. */
function parseDecision(text: string): "sell" | "keep" | "unclear" {
  const t = text.toLowerCase();
  const negated = (verbs: string) => new RegExp(`\\b(?:don'?t|do\\s+not|not|no|never|won'?t)\\s+(?:\\w+\\s+)?(?:${verbs})`).test(t);
  const saysSell = /\b(sell|cash\s?out|cash it|dump|liquidate)\b/.test(t) && !negated("sell|dump|liquidate|cash");
  const saysKeep = /\b(keep|vault|hold|hodl|stay|mine)\b/.test(t) && !negated("keep|hold|vault|hodl");
  if (saysSell && saysKeep) return "unclear"; // conflicting words — never guess on an irreversible sale
  if (saysSell) return "sell";
  if (saysKeep) return "keep";
  return "unclear";
}

// Across bridge-fee buffer — MUST match QUIVER/lib/rip-live.ts bridgeFeeBuffer. Across charges a
// near-FIXED ~$0.16-0.46 relayer cost + ~0.06% (measured live 2026-07-11), NOT a percentage. The
// old ccBase/999n (0.1%) buffer left every rip short on Solana — same bug the browser path had.
const bridgeFeeBuffer = (ccBase: bigint): bigint => 250_000n + ccBase / 1000n;

const genSagaId = (): Hex => ("0x" + randomBytes(32).toString("hex")) as Hex;

/** Build the reveal-style composite image URL (Next /api/x/card-image renders it to PNG). */
export function cardImageUrl(
  siteUrl: string,
  card: { name?: string; rarity?: string; insuredUsd?: number; image?: string },
  meta: { year?: string; grade?: string },
  opts: { soldUsd?: number; mirrorTokenId?: string; pal?: { id: number; img: string; type?: string; tickets?: number } } = {}
): string {
  const q = new URLSearchParams();
  q.set("name", card.name ?? "Your pull");
  q.set("sub", meta.year ?? "Collector Crypt");
  if (meta.grade) q.set("grade", meta.grade); // parsed from the slab name (PSA/CGC/BGS/SGC + number)
  if (card.rarity) q.set("rarity", card.rarity);
  if (card.insuredUsd) q.set("insured", String(card.insuredUsd));
  if (opts.mirrorTokenId) q.set("token", opts.mirrorTokenId); // Base MirrorCard token id (NOT the Solana mint)
  if (card.image) q.set("img", card.image);
  if (opts.soldUsd) q.set("sold", opts.soldUsd.toFixed(2));
  if (opts.pal) {
    // slab-draw composites pin the WINNER'S PAL over the slab corner (see /api/x/card-image)
    q.set("pal", String(opts.pal.id));
    q.set("palimg", opts.pal.img);
    if (opts.pal.type) q.set("paltype", opts.pal.type);
    if (opts.pal.tickets) q.set("palmult", String(opts.pal.tickets));
  }
  return `${siteUrl}/api/x/card-image?${q.toString()}`;
}

export function xBot(cfg: XBotConfig): { tick: () => Promise<void> } {
  const log = cfg.log ?? (() => {});
  const ccGacha = cfg.ccGachaUrl ?? "https://gacha.collectorcrypt.com";
  const pollMs = cfg.pollMs ?? 120_000;
  const maxPerHour = cfg.maxRipsPerHour ?? 10;
  const anthropic = cfg.anthropicKey ? new Anthropic({ apiKey: cfg.anthropicKey }) : undefined;
  const intake = new Contract(cfg.xbotIntakeAddress, XBOT_INTAKE_ABI, cfg.signer);
  const usdc = new Contract(cfg.usdcAddress, ERC20_READ_ABI, cfg.signer);
  // Mirror + mover (SettlementDesk) come from the worker — the SAME approval target the
  // website's instant-sell uses, so a user who's sold on the site can tweet-sell with no extra step.
  const wcfg = cfg.worker.workerConfig();
  const mirror = new Contract(wcfg.mirror, MIRROR_READ_ABI, cfg.signer);
  const mover = wcfg.mover;

  // Durable state (atomic write, same pattern as the saga stores).
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("node:fs") as typeof import("node:fs");
  const statePath = `${cfg.dataDir}/xbot-state.json`;
  let state: XBotState = { lastPollAt: 0, processed: {}, pending: {}, decisions: {}, pendingSells: {}, ripTimes: {}, botTweets: [], pendingGifts: {} };
  try {
    if (fs.existsSync(statePath)) state = { ...state, ...(JSON.parse(fs.readFileSync(statePath, "utf8")) as XBotState) };
  } catch (e) {
    throw new Error(`xbot state ${statePath} unreadable — fix/remove before serving: ${String(e)}`);
  }
  state.pendingGifts ??= {}; // an older state file predates gifts
  const persist = () => {
    // Bound the dedupe map: keep the newest 2000 tweet ids (X ids are time-ordered snowflakes).
    const ids = Object.keys(state.processed);
    if (ids.length > 2000) {
      for (const id of ids.sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1)).slice(0, ids.length - 2000)) delete state.processed[id];
    }
    // Same for our own-post list (the loop guard) — old posts age out of the mentions window.
    if (state.botTweets.length > 500) state.botTweets = state.botTweets.slice(-500);
    const tmp = `${statePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, statePath);
  };

  const reply = async (text: string, tweetId: string, imageUrl?: string): Promise<string | null> => {
    try {
      const mediaIds = imageUrl ? [await uploadMedia(cfg.x, imageUrl, log)].filter((x): x is string => !!x) : undefined;
      const id = await postReply(cfg.x, text, tweetId, mediaIds);
      // Record OUR posts immediately — the loop guard keys off this list, so a bot reply that
      // contains rip-ish words ("Ripping a … ($25)") can never re-trigger the bot.
      if (id) {
        state.botTweets.push(id);
        persist();
      }
      return id;
    } catch (e) {
      log(`xbot: reply to ${tweetId} failed (${String(e).slice(0, 120)})`); // never block money paths on X's API
      return null;
    }
  };

  // SPAM/CREDIT GUARD for the CHEAP replies a non-paying stranger can trigger (the "you're not
  // linked" invite + the "which pack?" menu). Paid-path replies (rip confirm, result, sell) NEVER
  // go through this. Two valves: a per-user cooldown so one troll can't be answered repeatedly,
  // and a global daily cap so a botnet can't drain X credits via invite replies. Tunable via env.
  const INVITE_COOLDOWN_MS = Number(process.env.XBOT_INVITE_COOLDOWN_MS ?? 6 * 3_600_000);
  const MAX_GUARDED_REPLIES_DAY = Number(process.env.XBOT_MAX_INVITES_PER_DAY ?? 150);
  const guardedReply = async (userId: string, text: string, tweetId: string): Promise<void> => {
    const now = Date.now();
    state.replyBudget = (state.replyBudget ?? []).filter((t) => now - t < 24 * 3_600_000);
    state.invitedAt = Object.fromEntries(Object.entries(state.invitedAt ?? {}).filter(([, t]) => now - t < INVITE_COOLDOWN_MS));
    if (now - (state.invitedAt[userId] ?? 0) < INVITE_COOLDOWN_MS) {
      persist();
      return; // this user was already invited recently — stay silent
    }
    if (state.replyBudget.length >= MAX_GUARDED_REPLIES_DAY) {
      log(`xbot: daily invite/menu reply cap (${MAX_GUARDED_REPLIES_DAY}) hit — dropping cheap replies to protect credits`);
      persist();
      return;
    }
    state.replyBudget.push(now);
    state.invitedAt[userId] = now;
    persist();
    await reply(text, tweetId);
  };

  /** CC's live public machines — the only price source money math may trust. */
  async function liveMachines(): Promise<CcMachine[]> {
    const r = await fetch(`${ccGacha}/api/machines`, { cache: "no-store" } as RequestInit);
    if (!r.ok) throw new Error(`CC /api/machines ${r.status}`);
    const j = (await r.json()) as { machines?: { code?: string; name?: string; price?: number; public?: boolean }[] };
    return (j.machines ?? [])
      .filter((m) => m.public && Number(m.price) > 0 && m.code)
      .map((m) => ({ code: String(m.code), name: m.name, price: Number(m.price) }));
  }

  /** Machine sellable right now? Uses the cc adapter's probe (same turbo as the buy). */
  async function machineUp(slug: string, turbo: boolean): Promise<boolean> {
    const probe = cfg.worker.engines.deps.cc.probeAvailability;
    if (!probe) return true; // mock cc (local dev) — let the saga's own probe decide
    try {
      await probe(slug, turbo);
      return true;
    } catch {
      return false;
    }
  }

  /** Execute an instant-sell on a SELL reply. An ERC-721 can't be moved without the owner's
   *  one-time setApprovalForAll — so pre-check it and send the user to /link if it's missing,
   *  rather than starting a saga that would dead-end at manual_review. */
  async function startTweetSell(m: Mention, d: Decision): Promise<void> {
    // SECURITY (defense in depth): a sell may be driven ONLY by the card's linked owner. The caller
    // already matches author==owner, but re-assert here so no future refactor can open a force-sale.
    if (d.xUserId !== m.authorId) {
      log(`xbot: SELL author ${m.authorId} != card owner ${d.xUserId} — refused (grief attempt)`);
      return;
    }
    // 1) Approval gate (the only thing a tweet alone can't grant).
    const approved = (await mirror.getFunction("isApprovedForAll")(d.wallet, mover)) as boolean;
    if (!approved) {
      await reply(`To sell from X you need to switch on instant-sell once — open the Link page (link in our bio), enable it, then reply SELL again. Your ${d.cardName} is safe in the vault until then.`, m.id);
      return; // keep the decision open so a later SELL (post-approval) still works
    }
    // 2) CC's LIVE buyback quote (the payout must equal exactly this; the saga re-checks too).
    let quoteUsdc: bigint;
    try {
      const q = await cfg.worker.sellQuote(d.cardMint);
      if (!q.available || BigInt(q.amountUsdc) <= 0n) {
        delete state.decisions[d.resultTweetId];
        await reply(`Collector Crypt isn't buying that card back right now (the 72h instant-buyback window may have closed). It stays yours in the vault — see it in your inventory (link in bio).`, m.id);
        return;
      }
      quoteUsdc = BigInt(q.amountUsdc);
    } catch (e) {
      log(`xbot: sell quote ${d.cardMint} failed (${String(e).slice(0, 100)}) — will let the user retry`);
      await reply(`Couldn't reach the buyback desk just now — reply SELL again in a minute.`, m.id);
      return;
    }
    // 3) Start the sell saga directly (in-process; the worker's ownerOf check is the backstop).
    const sellSagaId = genSagaId();
    await cfg.worker.startSell({
      id: sellSagaId,
      user: { base: d.wallet },
      mirrorTokenId: d.mirrorTokenId,
      cardMint: d.cardMint,
      quoteUsdc: quoteUsdc.toString(),
      cardName: d.cardName,
    });
    delete state.decisions[d.resultTweetId];
    state.pendingSells[sellSagaId] = { sellSagaId, replyToTweetId: m.id, handle: m.handle, cardName: d.cardName, startedAt: Date.now() };
    log(`xbot: @${m.handle} SELL ${d.cardName} -> sell saga ${sellSagaId.slice(0, 12)}…`);
    await reply(`Selling your ${d.cardName} for $${(Number(quoteUsdc) / 1e6).toFixed(2)} USDC — payout confirmation lands here shortly.`, m.id);
  }

  async function handleMention(m: Mention): Promise<void> {
    const done = (outcome: string) => {
      state.processed[m.id] = outcome;
      if (BigInt(m.id) > BigInt(state.sinceId ?? "0")) state.sinceId = m.id;
    };

    const link = cfg.links.byXUserId(m.authorId);

    // SELL/KEEP first: is this a reply to one of our result tweets awaiting a decision? A direct
    // reply (matched by the referenced tweet id) is always treated as a decision. The looser
    // "user has exactly one open decision" fallback applies ONLY when the text actually says
    // sell/keep — otherwise an unanswered decision would hijack the user's NEXT rip ask
    // ("open a $25 gacha" answered with "Reply SELL or KEEP…" instead of a rip).
    // SECURITY: a decision belongs to the wallet owner ONLY. Match by referenced tweet id AND
    // author — otherwise a stranger replying "SELL" to someone else's result tweet would
    // force-sell the owner's card (attacker gains nothing, but it's a griefing hole). The `mine`
    // fallback already filters by author; byRef must too.
    const byRef = m.replyTo.map((id) => state.decisions[id]).find((d) => d && d.xUserId === m.authorId);
    const mine = Object.values(state.decisions).filter((d) => d.xUserId === m.authorId);
    const decision = byRef ?? (mine.length === 1 && parseDecision(m.text) !== "unclear" ? mine[0] : undefined);
    if (decision) {
      const verdict = parseDecision(m.text);
      if (verdict === "unclear") {
        done("decision-unclear");
        await reply(`Reply SELL to cash out your ${decision.cardName} instantly, or KEEP to leave it in your vault.`, m.id);
        return;
      }
      if (verdict === "keep") {
        done("kept");
        delete state.decisions[decision.resultTweetId];
        await reply(`Kept. Your ${decision.cardName} stays safe in the vault — sell it any time by replying here or from your inventory (link in bio).`, m.id);
        return;
      }
      // SELL — the heavy path; its own helper handles approval check + quote + saga.
      await startTweetSell(m, decision);
      done(`sell-decision:${decision.resultTweetId}`);
      return;
    }

    let machines: CcMachine[];
    try {
      machines = await liveMachines();
    } catch (e) {
      log(`xbot: CC machines unreachable (${String(e).slice(0, 100)}) — will retry tweet ${m.id} next tick`);
      return; // transient — do NOT mark processed
    }

    // CREDIT GUARD: a mention with ZERO rip signal (GM, "scam?", random replies, tag-spam) never
    // reaches the paid Claude call OR a reply — mark it done and move on. A tweet must contain a
    // rip verb, a franchise, a machine tier, or a price to be worth parsing. This is the main
    // defense against someone draining X/Anthropic credits by spam-tagging the bot.
    const RIP_SIGNAL = /\b(open|rip|pull|gacha|pack|starter|elite|mythic|grail|legendary|sealed|turbo|pokemon|pokémon|one\s?piece|onepiece|sports|charizard|slab)\b|\$\s?\d/i;
    if (!RIP_SIGNAL.test(m.text)) {
      done("no-rip-signal"); // silent — not a rip ask, don't spend a Claude call or a reply on it
      return;
    }

    const intent = await parseTweetIntent(m.text, machines, anthropic);
    if (intent.action === "ignore") {
      done("ignored");
      return; // Claude judged it not a rip ask — stay quiet rather than spam (linked or not)
    }
    // Only NOW does linking matter: they expressed rip intent. Unlinked spam/greeting mentions
    // above stay silent — the invite reply goes only to people actually trying to use the bot,
    // and is rate-valved (guardedReply) so a troll can't be answered on a loop.
    if (!link) {
      done("not-linked");
      await guardedReply(
        m.authorId,
        `You're not linked yet. Connect your wallet and sign in with X on our Link page (link in bio) — then you can rip packs straight from a tweet.`,
        m.id
      );
      return;
    }
    if (intent.action === "unclear") {
      done("unclear");
      const menu = machines
        .slice(0, 4)
        .map((x) => `$${x.price}`)
        .join(", ");
      await guardedReply(m.authorId, `Tell me which pack to open — like "open a $25 gacha" or "open a starter pack". Live machines: ${menu} and more (link in bio)`, m.id);
      return;
    }

    const machine = machines.find((x) => x.code === intent.machineSlug)!;
    const name = machine.name ?? machine.code;

    // GIFT vs self-rip: "gift a $25 pack to @friend" pays from the SENDER and parks the pack for
    // @friend. Detected on the RAW tweet (the machine parser strips @mentions). A gift ask with no
    // recipient tagged is nudged, not ripped for the sender (that would surprise them).
    const gift = parseGiftTarget(m.text, cfg.botHandle);
    if (gift.isGift && !gift.recipient) {
      done("gift-no-recipient");
      await reply(`Who should I send it to? Tag them, like "gift a $${machine.price} gacha to @friend".`, m.id);
      return;
    }

    // ONE RIP AT A TIME: an impatient re-tweet while a rip is mid-flight must never start a
    // second one — the user almost always wanted ONE pack and is just waiting. The lock clears
    // by itself the moment the pending rip settles (result, refund, or manual review).
    const inFlight = Object.values(state.pending).find((p) => p.xUserId === m.authorId);
    if (inFlight) {
      done("rip-in-flight");
      await reply(
        `Still working on your ${inFlight.machineName} ($${inFlight.priceUsd}) — results land right here in a minute or two. One rip at a time; tweet again once it's done.`,
        m.id
      );
      return;
    }

    // Per-user hourly valve — bounds the blast radius of a parser bug or a spam thread.
    const now = Date.now();
    const recent = (state.ripTimes[m.authorId] ?? []).filter((t) => now - t < 3_600_000);
    if (recent.length >= maxPerHour) {
      done("rate-capped");
      await reply(`Easy there — that's ${maxPerHour} rips inside an hour. The machines need a breather; try again soon.`, m.id);
      return;
    }

    // THE LOW-INVENTORY RULE (same as the browser gate): probe with the SAME turbo the buy
    // will use, BEFORE any money moves. A low-on-commons machine refuses turbo-off buys but
    // accepts turbo-on (commons auto-sell for cash) — so when turbo would get them in, SAY SO,
    // exactly like the browser's "Turn on Turbo to open it now".
    if (!(await machineUp(machine.code, intent.turbo))) {
      const turboWouldWork = !intent.turbo && (await machineUp(machine.code, true));
      done("machine-low");
      await reply(
        turboWouldWork
          ? `This machine is low on commons right now. Add the word "turbo" to your tweet to open it anyway — a common pull auto-sells for instant USDC instead of the card. Or try again in a few minutes.`
          : `Try again in a few minutes — Collector Crypt's gacha is waiting for new cards.`,
        m.id
      );
      return;
    }

    // Money math from CC's LIVE price only: pack price + the few-cent bridge buffer.
    const ccBase = BigInt(Math.round(machine.price * 1_000_000));
    const deposit = ccBase + bridgeFeeBuffer(ccBase);

    const [balance, allowance] = await Promise.all([
      usdc.getFunction("balanceOf")(link.wallet) as Promise<bigint>,
      usdc.getFunction("allowance")(link.wallet, cfg.xbotIntakeAddress) as Promise<bigint>,
    ]);
    if (balance < deposit) {
      done("no-balance");
      await reply(`Your linked wallet has $${(Number(balance) / 1e6).toFixed(2)} USDC — this pack needs $${(Number(deposit) / 1e6).toFixed(2)}. Top up and tweet again.`, m.id);
      return;
    }
    if (allowance < deposit) {
      done("no-allowance");
      await reply(`Your tweet-rip allowance doesn't cover this $${machine.price} pack. Raise it any time on the Link page (link in bio) and tweet again.`, m.id);
      return;
    }

    // GIFT BY TWEET: the sender pays (same USDG pull as a rip), but instead of ripping for them
    // the pack is CREATED as a gift bound to @recipient and parks until they open it. Margin-free,
    // like every X-bot rip. Tracked in pendingGifts only until funding lands + the claim link is
    // posted (a funded gift never blocks the sender's own rips).
    if (gift.isGift && gift.recipient) {
      const giftSaga = genSagaId();
      const { token } = await cfg.worker.createGift({
        id: giftSaga,
        payer: link.wallet,
        machineSlug: machine.code,
        pricePaidUsdc: deposit.toString(),
        gachaCostUsdc: deposit.toString(),
        vaultRecipient: cfg.vaultRecipient,
        boundXHandle: gift.recipient,
      });
      state.ripTimes[m.authorId] = [...recent, now]; // counts against the sender's hourly cap
      state.pendingGifts![giftSaga] = {
        sagaId: giftSaga,
        token,
        tweetId: m.id,
        xUserId: m.authorId,
        wallet: link.wallet,
        recipient: gift.recipient,
        machineName: name,
        priceUsd: machine.price,
        depositUsdc: deposit.toString(),
        startedAt: now,
      };
      done(`gift:${giftSaga}`);
      persist();
      const funded = await ensureDeposit(link.wallet, giftSaga, deposit);
      if (funded) await postGiftReply(giftSaga);
      else log(`xbot: gift ${giftSaga.slice(0, 12)}… funding deferred — the settle loop will retry`);
      log(`xbot: @${m.handle} gifted ${machine.code} ($${machine.price}) to @${gift.recipient} — saga ${giftSaga.slice(0, 12)}…`);
      return;
    }

    // Saga FIRST (the watcher must be armed before the deposit lands)…
    const sagaId = genSagaId();
    await cfg.worker.startRip({
      id: sagaId,
      user: { base: link.wallet }, // the LINKED WALLET owns the rip: mirror, points, history
      machineSlug: machine.code,
      pricePaidUsdc: deposit.toString(),
      gachaCostUsdc: deposit.toString(),
      vaultRecipient: cfg.vaultRecipient,
      turbo: intent.turbo,
      via: "x", // tags the activity feed: opened via the X bot
    });
    // …then PERSIST THE CLAIM before any money moves (exactly-once): if we crash between the
    // pull landing on-chain and this state landing on disk, the restart must see the tweet as
    // processed — never re-run it into a second pull. ensureDeposit makes funding re-entrant.
    state.ripTimes[m.authorId] = [...recent, now];
    state.pending[sagaId] = {
      sagaId,
      tweetId: m.id,
      xUserId: m.authorId,
      handle: m.handle,
      wallet: link.wallet,
      machineSlug: machine.code,
      machineName: name,
      priceUsd: machine.price,
      depositUsdc: deposit.toString(),
      turbo: intent.turbo,
      startedAt: now,
    };
    done(`rip:${sagaId}`);
    persist();
    const funded = await ensureDeposit(link.wallet, sagaId, deposit);
    if (!funded) {
      log(`xbot: saga ${sagaId.slice(0, 12)}… funding deferred — the settle loop will retry`);
      return; // transient (RPC blip / allowance race) — recovery lives in settlePending
    }
    log(`xbot: @${m.handle} -> ${machine.code} ($${machine.price}) saga ${sagaId.slice(0, 12)}…`);
    await reply(`Ripping a ${name} ($${machine.price})${intent.turbo ? " with Turbo" : ""}. Results land here in a couple of minutes.`, m.id);
  }

  /** Idempotent funding: the contract's ripUser mapping is the on-chain source of truth — if
   *  the pull already landed (e.g. crash after the tx, before state persisted), NEVER pull
   *  again. Returns whether the saga is funded. */
  async function ensureDeposit(user: Hex, sagaId: Hex, amount: bigint): Promise<boolean> {
    const ZERO = "0x0000000000000000000000000000000000000000";
    if ((await intake.getFunction("ripUser")(sagaId)) !== ZERO) return true; // already funded
    try {
      await (await intake.getFunction("depositFor")(user, sagaId, amount)).wait();
      return true;
    } catch (e) {
      log(`xbot: depositFor ${sagaId.slice(0, 12)}… failed: ${String(e).slice(0, 140)}`);
      // the tx may still have landed if only wait()/RPC hiccuped — re-read the truth
      try {
        return (await intake.getFunction("ripUser")(sagaId)) !== ZERO;
      } catch {
        return false;
      }
    }
  }

  /** Post the claim link for a funded gift, then stop tracking it. Idempotent (skips if already
   *  posted/removed). A failed reply (X 402/429) is retried next tick, capped — the link must
   *  reach the recipient or they can never open the pack the sender paid for. */
  async function postGiftReply(sagaId: string): Promise<void> {
    const g = state.pendingGifts?.[sagaId];
    if (!g) return;
    const link = `${cfg.siteUrl}/gift/${g.token}`;
    const id = await reply(
      `Done — you sent a ${g.machineName} ($${g.priceUsd}) gift to @${g.recipient}. They open it here: ${link} — they just link their X to a wallet to claim it. The pull is decided when they open it.`,
      g.tweetId
    );
    if (!id) {
      g.replyTries = (g.replyTries ?? 0) + 1;
      if (g.replyTries < 5) {
        persist();
        return; // retry next tick
      }
      log(`xbot: gift ${sagaId.slice(0, 12)}… claim-link reply failed after ${g.replyTries} tries — link ${link}`);
    }
    delete state.pendingGifts![sagaId];
    persist();
  }

  async function pollMentions(): Promise<void> {
    // Expire stale SELL/KEEP offers (7d): no reply means the card just stays vaulted — the
    // safe default — and we stop matching loose "this user has one open decision" replies to it.
    const cutoff = Date.now() - 7 * 86_400_000;
    for (const [id, d] of Object.entries(state.decisions)) if (d.at < cutoff) delete state.decisions[id];

    const mentions = await fetchMentions(cfg.x, state.sinceId);
    for (const m of mentions) {
      // Loop guard: skip exactly the tweets WE posted (recorded at post time). A human tweeting
      // MANUALLY from the bot account is processed like any other user — so the team can use
      // and demo the bot from @Fletcher_cards itself. CRITICAL: mark + advance since_id past
      // skipped posts, or they'd be refetched (and billed as reads) on EVERY poll forever.
      if (m.authorId === cfg.x.botUserId && state.botTweets.includes(m.id)) {
        state.processed[m.id] = "self-post";
        if (BigInt(m.id) > BigInt(state.sinceId ?? "0")) state.sinceId = m.id;
        continue;
      }
      if (state.processed[m.id]) continue;
      try {
        await handleMention(m);
      } catch (e) {
        // A failure AFTER startRip is recovered by the pending loop; a failure before it is
        // retried next tick (the tweet stays unprocessed). Either way: log, keep going.
        log(`xbot: mention ${m.id} failed: ${String(e).slice(0, 160)}`);
      }
      persist();
    }
    // Advance past non-actionable tweets too, so a quiet mention isn't refetched forever.
    const newest = mentions[mentions.length - 1];
    if (newest && BigInt(newest.id) > BigInt(state.sinceId ?? "0") && state.processed[newest.id]) {
      state.sinceId = newest.id;
      persist();
    }
  }

  /** Resolve finished sagas: reply with the pull, forward refunds, flag manual reviews. */
  async function settlePending(): Promise<void> {
    for (const p of Object.values(state.pending)) {
      const s = await cfg.worker.ripStatus(p.sagaId);
      if (!s.found) continue;

      // FUNDING RECOVERY: the claim was persisted but the pull may not have landed (crash or
      // RPC blip mid-handleMention). ensureDeposit is idempotent — it re-reads the chain first,
      // so this can never double-pull. After 30 min of failed funding, give up cleanly: no
      // money ever moved, so just tell the user nothing was charged.
      if (s.state === "await_deposit") {
        const age = Date.now() - p.startedAt;
        if (age < 60_000) continue; // normal in-flight funding — give it a minute
        const funded = await ensureDeposit(p.wallet, p.sagaId, BigInt(p.depositUsdc));
        if (!funded && age > 30 * 60_000) {
          await reply(`That rip couldn't start — your balance or allowance changed before the funds moved. Nothing was charged; tweet again any time.`, p.tweetId);
          delete state.pending[p.sagaId];
          persist();
        }
        continue;
      }
      if (s.status === "running") continue;

      if (s.status === "done" && s.state === "refunded") {
        // Pre-purchase compensation: Intake refunded XBotIntake — push it on to the user.
        // ONLY forward when the refund actually LANDED in XBotIntake (the pre-sweep path marks
        // the saga error "deposit auto-refunded"). A POST-sweep refund is paid by the saga
        // directly to the user's wallet — forwarding on that path would pay the user a SECOND
        // time out of XBotIntake's pooled balance (i.e. out of other users' in-flight deposits).
        try {
          const refundHeldByXBotIntake = (s.error ?? "").includes("deposit auto-refunded");
          if (refundHeldByXBotIntake && !(await intake.getFunction("refundForwarded")(p.sagaId))) {
            await (await intake.getFunction("forwardRefund")(p.sagaId)).wait();
          }
          await reply(`That rip couldn't complete (the machine emptied mid-buy) — your $${p.priceUsd} came straight back to your wallet. Tweet again any time.`, p.tweetId);
          delete state.pending[p.sagaId];
        } catch (e) {
          log(`xbot: refund forward ${p.sagaId.slice(0, 12)}… failed (will retry): ${String(e).slice(0, 120)}`);
        }
        persist();
        continue;
      }

      if (s.status === "done") {
        const card = s.card;
        // Turbo auto-sold a Common for cash — there's no card to keep, just confirm the payout.
        if (card?.autoSoldUsd) {
          const soldImg = cardImageUrl(cfg.siteUrl, card, card.name ? parseCardMeta(card.name) : {}, { soldUsd: card.autoSoldUsd });
          // Turbo has no mirror mint, but the buyback cash was paid to the user on Robinhood — link THAT tx.
          const txLink = s.payoutTx ? ` On-chain: https://robinhoodchain.blockscout.com/tx/${s.payoutTx}` : "";
          await reply(`Turbo rip: pulled ${card.name ?? "a card"} and auto-sold it for $${card.autoSoldUsd.toFixed(2)} USDC, paid straight to your wallet.${txLink}`, p.tweetId, soldImg);
          delete state.pending[p.sagaId];
          persist();
          continue;
        }

        // A real card to keep or sell. Build the rich reply (image + name/year/grader/market/
        // 85% buyback) and offer the SELL/KEEP decision.
        const meta = card?.name ? parseCardMeta(card.name) : {};
        let buybackUsdc = card?.insuredUsd ? BigInt(Math.round(card.insuredUsd * 0.85 * 1e6)) : 0n; // display fallback
        if (card?.mint) {
          try {
            const q = await cfg.worker.sellQuote(card.mint); // CC's real live buyback number
            if (q.available && BigInt(q.amountUsdc) > 0n) buybackUsdc = BigInt(q.amountUsdc);
          } catch {
            /* desk unreachable — fall back to 85% of insured for display; re-quoted at sell time */
          }
        }
        const bits = [
          card?.name ?? "a card",
          meta.year && !(/\b(19|20)\d{2}\b/.test(card?.name ?? "")) ? meta.year : null, // avoid doubling if already in name
          meta.grade && !new RegExp(meta.grade.split(" ")[0] ?? "PSA", "i").test(card?.name ?? "") ? meta.grade : null,
        ].filter(Boolean);
        const market = card?.insuredUsd ? ` Market ~$${card.insuredUsd.toLocaleString()}.` : "";
        const buyback = buybackUsdc > 0n ? ` Instant buyback $${(Number(buybackUsdc) / 1e6).toFixed(2)}.` : ""; // no hardcoded % — CC quotes 85/90/93 by machine
        const canSell = !!(card?.mint && s.mirror?.tokenId && buybackUsdc > 0n);
        const ask = canSell ? " Reply SELL to cash out now, or KEEP to vault it." : " It's in your vault — see your inventory (link in bio).";
        // NO raw URLs in tweet text: X renders link-preview cards from ITS OWN cache (it served a stale
        // SCALPERS thumbnail for fletcher.cards on launch day), and URL tweets bill ~13x on pay-per-use.
        const plug = " Open more gachas — link in bio. Powered by @collector_crypt";
        const text = `You pulled: ${bits.join(", ")}.${market}${buyback}${ask}${plug}`;

        const resultId = await reply(text, p.tweetId, cardImageUrl(cfg.siteUrl, card ?? {}, meta, { mirrorTokenId: s.mirror?.tokenId }));
        if (canSell && resultId) {
          state.decisions[resultId] = {
            resultTweetId: resultId,
            xUserId: p.xUserId,
            handle: p.handle,
            wallet: p.wallet,
            cardMint: card!.mint,
            cardName: card!.name ?? "card",
            mirrorTokenId: s.mirror!.tokenId,
            buybackUsdc: buybackUsdc.toString(),
            at: Date.now(),
          };
        }
        // A failed reply (X 402/429 window) must NOT eat the result — the card is real and the
        // user was charged. Keep the pending entry and retry next tick, capped at 5 attempts.
        if (!resultId) {
          p.replyTries = (p.replyTries ?? 0) + 1;
          if (p.replyTries < 5) {
            persist();
            continue;
          }
          log(`xbot: giving up on result reply for ${p.sagaId.slice(0, 12)}… after ${p.replyTries} tries — card is safe in @${p.handle}'s inventory`);
        }
        delete state.pending[p.sagaId];
        persist();
        continue;
      }

      // manual_review — a human is on it; funds are safe in the saga rail.
      await reply(`This rip needs a human look — support is on it and your funds are safe. We'll make it right.`, p.tweetId);
      delete state.pending[p.sagaId];
      persist();
    }

    // GIFT funding recovery: fund a gift whose pull was deferred, then post its claim link once.
    // A gift parks at awaiting_open after funding — there is no result to report, so once the link
    // is out we stop tracking it.
    for (const g of Object.values(state.pendingGifts ?? {})) {
      const s = await cfg.worker.ripStatus(g.sagaId);
      if (!s.found) continue;
      if (s.state === "await_deposit") {
        const age = Date.now() - g.startedAt;
        if (age < 60_000) continue; // normal in-flight funding
        const funded = await ensureDeposit(g.wallet, g.sagaId, BigInt(g.depositUsdc));
        if (!funded) {
          if (age > 30 * 60_000) {
            await reply(`That gift couldn't start — your balance or allowance changed before the funds moved. Nothing was charged; tweet again any time.`, g.tweetId);
            delete state.pendingGifts![g.sagaId];
            persist();
          }
          continue;
        }
      }
      // Funded (parked at awaiting_open, or already past) — hand over the claim link.
      await postGiftReply(g.sagaId);
    }

    // Resolve in-flight SELLs: reply with the Basescan payout tx (or escalate).
    for (const ps of Object.values(state.pendingSells)) {
      const s = await cfg.worker.sellStatus(ps.sellSagaId);
      if (!s.found || s.status === "running") continue;
      if (s.status === "done") {
        const txLink = s.payoutTx ? ` https://robinhoodchain.blockscout.com/tx/${s.payoutTx}` : ""; // Robinhood explorer (was basescan — wrong chain)
        await reply(`Sold — your ${ps.cardName} buyback is in your wallet.${txLink}`, ps.replyToTweetId);
      } else {
        await reply(`Your ${ps.cardName} sale needs a human look — support is on it and your funds are safe.`, ps.replyToTweetId);
      }
      delete state.pendingSells[ps.sellSagaId];
      persist();
    }
  }

  // IN-FLIGHT LATCH: the host fires tick() on a bare 45s setInterval with no await, so ticks
  // overlap freely. A poll batch slower than pollMs would let a SECOND pollMentions refetch the
  // same since_id and process a tweet that's mid-handleMention — two sagas, two depositFor pulls,
  // the user charged twice. One latch serializes both poll and settle; a skipped tick just
  // retries 45s later (since_id + pending recovery already tolerate deferral).
  let busy = false;
  return {
    async tick(): Promise<void> {
      if (busy) return;
      busy = true;
      try {
        // Settle every tick (local store reads, free); poll mentions on the slower X budget.
        await settlePending();
        if (Date.now() - state.lastPollAt >= pollMs) {
          state.lastPollAt = Date.now();
          persist();
          await pollMentions();
        }
      } finally {
        busy = false;
      }
    },
  };
}
