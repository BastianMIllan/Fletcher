// Worker host — a thin HTTP service that wraps the transport-agnostic Worker + runs the
// background treasury/settlement tick. This is the "home for the robot": deploy it on a
// persistent host (Railway/Fly/EC2/Temporal-worker — NOT Vercel; sagas are long-lived and
// the FileStore must survive restarts on a real disk/volume).
//
//   POST /rip   { ...RipInput }   -> worker.startRip()   -> 202 { started, id }
//   POST /sell  { ...SellInput }  -> worker.startSell()  -> 202 { started, id }
//   GET  /health                  -> 200 { ok, uptimeMs, keepers }
//
// The pure `route()` is unit-tested; `createHandler`/`startServer` are the thin I/O shell.

import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { POINTS_PER_GRAIL_HIT, POINTS_PER_USD_HYPER, POINTS_PER_USD_SLABZ, type RedemptionShip, type Worker } from "./worker";
import { quoteRedemption } from "./domain/shipping";
import type { RipInput } from "./orchestrator/rip";
import type { OfferInput } from "./orchestrator/offer";
import type { MemberBuyInput } from "./orchestrator/member-buy";
import type { SellInput } from "./orchestrator/sell";
import { xLinkMessage, xUnlinkMessage, xTagVisibilityMessage, type XLinkStore } from "./xbot";
import type { PalsArtProvider } from "./pals-art";
import { packMarginBase } from "./margin";
import { fletcherLaneOn, fletcherPriceUsd, fletcherTokenAddr, VIRTUAL_TOKEN } from "./fletcher-lane";

/** Env-gated (RIP_MARGIN_ENFORCE=1) margin check for EXTERNAL pack purchases (/rip and
 *  /gift/create). Returns an error string to 400 with, or null to proceed. Off by default so
 *  the frontend's margin deploy can land first — flip the env only after it has. */
export function enforcePackMargin(
  machineSlug: string | undefined,
  pricePaid: unknown,
  gachaCost: unknown,
  isListing: boolean,
): string | null {
  if (process.env.RIP_MARGIN_ENFORCE !== "1") return null;
  if (!machineSlug || isListing) return null; // marketplace buys are not gacha packs
  let paid: bigint;
  let cost: bigint;
  try {
    paid = BigInt(String(pricePaid));
    cost = BigInt(String(gachaCost));
  } catch {
    return "pricePaidUsdc/gachaCostUsdc must be integer USDG base units";
  }
  // a negative cost would make any paid value "cover" the margin and then wreck the sweep math
  if (paid <= 0n || cost <= 0n) return "pricePaidUsdc/gachaCostUsdc must be positive";
  if (paid < cost + packMarginBase(machineSlug)) {
    return `pricePaid must include the pack margin ($${packMarginBase(machineSlug) / 1_000_000n} on top of the pack cost) — refresh the app and retry`;
  }
  return null;
}
import { maintenanceUntil, setMaintenance } from "./maintenance";
import { pinProfileImage, cleanProfileText, type ProfileStore } from "./profiles";
import { cleanPostText, mentionTokens, POST_SLABS_MAX, type PostStore, type Post, type PostSlab, type PostMention } from "./posts";
import { type FollowStore } from "./follows";
import { type NotificationStore } from "./notifications";
import { socialAuth, postSigMessage, socialActionMessage, notificationsSigMessage, UNSIGNED_POST_COOLDOWN_MS, SIGNED_POST_COOLDOWN_MS } from "./social-auth";
import { createReferral, resolveReferral, referralByWallet } from "./referral";
import { getPaidWith, setPaidWith } from "./paid-with";
import { listMachinesLive } from "./machines";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Public copy of docs/AGENTS.md so the ACP "agent integration docs" resource can point at the
// worker instead of a raw.githubusercontent URL (which 404s while the backend repo stays private).
// Read once from the repo (dist/ sits beside docs/ at runtime), cached; degrades to a stub.
let agentsMdCache: string | undefined;
function agentsMarkdown(): string {
  if (agentsMdCache !== undefined) return agentsMdCache;
  for (const p of [join(__dirname, "..", "docs", "AGENTS.md"), join(process.cwd(), "docs", "AGENTS.md")]) {
    try {
      agentsMdCache = readFileSync(p, "utf8");
      return agentsMdCache;
    } catch {
      /* try the next candidate path */
    }
  }
  agentsMdCache = `# FLETCHER agent integration\n\nMachine catalog: GET /machines. Member listings: GET /member-listings. Platform: ${process.env.SITE_URL || "https://fletcher.market"}\n`;
  return agentsMdCache;
}

export type RouteResult = { status: number; body: unknown; headers?: Record<string, string> };
/** Read-only snapshot provider for the Offers inbox (the bid-watcher's `current()`). */
export type OffersProvider = { current: () => unknown[] };
/** Read-only Grail Break round snapshot (see src/grail.ts). */
export type GrailProvider = {
  snapshot: (gameId?: number) => Promise<unknown>;
  /** Lifetime grail hits per wallet (lowercased) — feeds the points leaderboard. */
  hitCounts?: () => Promise<Record<string, number>>;
};
/** Read-only HYPER PACK snapshot (see src/hyperpack.ts). */
export type HyperProvider = {
  snapshot: () => Promise<unknown>;
  entriesFor: (player: string, count?: number) => Promise<unknown>;
  /** Per-wallet ticket spend + prize-rip saga ids — feeds the points leaderboard. */
  pointsScan?: () => Promise<{ byWallet: Record<string, { entries: number; usd: number }>; ripSagaIds: string[] }>;
};
/** Read-only SLABZ scratch snapshot (see src/slabz.ts). */
export type SlabzProvider = {
  snapshot: () => Promise<unknown>;
  ticketsFor: (player: string, count?: number) => Promise<unknown>;
  /** Per-wallet ticket spend — feeds the points leaderboard. */
  pointsScan?: () => Promise<{ byWallet: Record<string, { tickets: number; usd: number }> }>;
};

/** Read-only holder-giveaway history (see src/giveaway.ts) — served at GET /giveaways. */
export type GiveawayProvider = {
  list: () => unknown[];
  status?: () => { enabled: boolean; intervalMs: number; nextDropAt: number };
  triggerNow?: () => void;
  reschedule?: () => void;
  /** re-post a round's winner tweet WITH the card image + delete the broken original — POST /admin/giveaway-retweet */
  retweetRound?: (round: number, opts?: { deleteOld?: boolean }) => Promise<{ ok: boolean; oldTweetId?: string; newTweetId?: string | null; deletedOld?: boolean; error?: string }>;
  /** published holder snapshot for one draw round — GET /giveaways/snapshot/<round> */
  snapshot?: (round: number) => unknown | null;
  /** read-only holder-source diagnostic (no draw, no spend) — POST /admin/giveaway-preview */
  preview?: () => Promise<{ source: string; floorLabel: string; floorTokens: string; count: number; sample: { addr: string; tokens: string }[] }>;
};

/** Stake-raffle engine (see src/stake-raffle.ts) — served at GET /stake-raffle. */
export type StakeRaffleProvider = {
  list: () => unknown[];
  state: () => unknown;
  positionOf: (wallet: string) => unknown;
  armNow: () => void;
  /** published ticket snapshot for one draw round — GET /stake-raffle/snapshot/<round> */
  snapshot?: (round: number) => unknown | null;
};

/** ACP (Virtuals Agent Commerce Protocol) rip fulfillment. The seller service (a separate ESM process
 *  running acp-node-v2) calls these to turn a funded ACP job into a real pack rip. Token-gated by
 *  ACP_FULFILL_TOKEN — served at POST /acp/fulfill (arm+fund) and POST /acp/status (poll to terminal). */
export type AcpProvider = {
  startFulfill: (input: { jobId: string; recipient: `0x${string}`; machineSlug: string; turbo?: boolean; refundTo?: `0x${string}`; maxDepositMicro?: bigint }) => Promise<{ sagaId: string; started: boolean; error?: string }>;
  statusFulfill: (jobId: string) => Promise<{ ok: boolean; terminal: boolean; state: string; sagaId: string; card?: unknown; mirror?: unknown; autoSoldUsd?: number; error?: string }>;
  /** MARKET BUY (dynamic offering "buy a listed graded card") — POST /acp/market-quote reads the
   *  LIVE ask; POST /acp/market-buy funds + fulfills at it. Optional so an older provider build
   *  still satisfies the type. Member-path buys report through statusFulfill like everything else. */
  quoteMarketBuy?: (cardMint: string) => Promise<{ available: boolean; priceUsd?: number; source?: "member" | "cc"; name?: string; image?: string; error?: string }>;
  startMarketBuy?: (input: { jobId: string; recipient: `0x${string}`; cardMint: string; maxPriceUsd: number; refundTo?: `0x${string}`; maxDepositMicro?: bigint }) => Promise<{ sagaId: string; started: boolean; priceUsd?: number; error?: string }>;
};

// ---- ACP route input hygiene (the seller service is trusted, but the token wall is not a
// substitute for typed inputs: malformed values here become saga ids, burn-address refunds,
// or forced-turbo rips deep in the money path) ----
/** jobId must be a non-empty string (arrays/objects would collapse to one shared sagaId via
 *  keccak256(`acp:${jobId}`) template coercion — two buyers, one saga, one card). */
const validAcpJobId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 256;
/** 0x address that is NOT the zero address (a zero refundTo burns a buyer's refund; a zero
 *  recipient wastes a bridge round-trip before the mirror mint reverts). */
const validAcpAddress = (v: unknown): v is string => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) && !/^0x0{40}$/.test(v);
/** Optional fund-transfer cap: integer micro-USDG as a decimal string (JSON has no bigint). */
const parseMaxDepositMicro = (v: unknown): bigint | null | undefined => {
  if (v === undefined) return undefined; // absent — float/legacy job, no cap
  if (typeof v !== "string" || !/^[0-9]{1,15}$/.test(v)) return null; // malformed — reject
  return BigInt(v);
};

const startedAt = Date.now();

// ---- social-feed enrichment (author identity + mention resolution) ----
/** A wallet's public identity for a post byline: X handle (unless hidden) + profile name/avatar. */
function postAuthorInfo(wallet: string, xlinks?: XLinkStore, profiles?: ProfileStore): { wallet: string; handle?: string; name?: string; avatar?: string } {
  const w = wallet.toLowerCase();
  const link = xlinks?.byWallet(w);
  const media = profiles?.get(w);
  return { wallet: w, handle: link && !link.hidden ? link.handle : undefined, name: media?.name, avatar: media?.avatar };
}

/** Resolve @-mention tokens (an @handle, a 0x wallet, or a linked identity) to canonical
 *  users. Deduped by wallet, capped. An unresolvable token is simply dropped (stays plain text). */
function resolvePostMentions(tokens: string[], xlinks?: XLinkStore, profiles?: ProfileStore): PostMention[] {
  const out: PostMention[] = [];
  const seen = new Set<string>();
  for (const raw of tokens) {
    const t = String(raw).replace(/^@/, "").trim();
    if (!t) continue;
    let wallet: string | undefined;
    if (/^0x[0-9a-fA-F]{40}$/.test(t)) wallet = t.toLowerCase();
    else {
      const link = xlinks?.list().find((l) => l.handle.toLowerCase() === t.toLowerCase() && !l.hidden);
      if (link) wallet = link.wallet.toLowerCase();
    }
    if (!wallet || seen.has(wallet)) continue;
    seen.add(wallet);
    const a = postAuthorInfo(wallet, xlinks, profiles);
    out.push({ wallet, handle: a.handle, name: a.name });
    if (out.length >= 10) break;
  }
  return out;
}

/** A post shaped for the feed: author byline, snapshotted slabs/mentions, like state for the viewer. */
function enrichPost(p: Post, viewer: string | undefined, xlinks?: XLinkStore, profiles?: ProfileStore) {
  const v = viewer?.toLowerCase();
  return {
    id: p.id,
    author: postAuthorInfo(p.author, xlinks, profiles),
    text: p.text,
    slabs: p.slabs,
    mentions: p.mentions,
    parentId: p.parentId,
    at: p.at,
    likeCount: p.likes.length,
    likedByMe: v ? p.likes.includes(v) : false,
    replyCount: p.replyCount,
    // Additive: true only when the post was created with a valid signature (absent otherwise).
    verified: socialAuth().isVerifiedPost(p.id) || undefined,
  };
}

// ---------------------------------------------------------------------------------------
// KEEPER STATUS PROBES — what /health reports about the in-process background keepers.
//
// Written for the ack-verifier cutover (scripts/deploy-ack-verifier.cjs): the mirror-thaw
// keeper caches MirrorCard.wormhole() for its process lifetime, so after a setWormhole(V2)
// swap the ONLY thing that distinguishes "restarted and re-armed on V2" from "still signing
// against V1 and silently failing every settle()" is which verifier address the live process
// is holding. That was previously visible only in a boot log line that scrolls away. It is a
// read-only mirror of the keeper's own status(); it starts no keeper and changes no behaviour.
//
// Registered by serve.ts at boot — a registry rather than another positional parameter on
// route()/createHandler(), which already carry more than enough of those.
const keeperProbes = new Map<string, () => unknown>();

/** Expose a keeper's status() under `keepers.<name>` on GET /health. */
export function registerKeeperProbe(name: string, read: () => unknown): void {
  keeperProbes.set(name, read);
}

/** Snapshot every probe. A throwing probe reports its error rather than 500-ing /health. */
function keeperStatus(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, read] of keeperProbes) {
    try {
      out[name] = read();
    } catch (e) {
      out[name] = { error: String((e as Error)?.message ?? e).slice(0, 120) };
    }
  }
  return out;
}

/** Pure router — testable without binding a port. */
export async function route(
  worker: Worker,
  method: string,
  path: string,
  body: unknown,
  offers?: OffersProvider,
  grail?: GrailProvider,
  hyper?: HyperProvider,
  slabz?: SlabzProvider,
  xlinks?: XLinkStore,
  giveaway?: GiveawayProvider,
  acp?: AcpProvider,
  profiles?: ProfileStore,
  stakeRaffle?: StakeRaffleProvider,
  search?: string,
  posts?: PostStore,
  follows?: FollowStore,
  notifs?: NotificationStore,
  palsArt?: PalsArtProvider
): Promise<RouteResult> {
  // Indexers/wallets often probe with HEAD before GET (notably for /meta tokenURIs); a 404 on
  // HEAD makes them mark the URI dead. Node strips the body for HEAD responses automatically.
  if (method === "HEAD") method = "GET";
  if (method === "GET" && path === "/health") {
    // `keepers` is additive — existing consumers read ok/uptimeMs/maintenanceUntil and are
    // unaffected. It is what the ack-verifier cutover runbook checks to PROVE the mirror-thaw
    // keeper came back up armed on the new verifier instead of the one it cached before the swap.
    return { status: 200, body: { ok: true, uptimeMs: Date.now() - startedAt, maintenanceUntil: maintenanceUntil(), keepers: keeperStatus() } };
  }
  if (method === "POST" && path === "/admin/maintenance") {
    // Deliberately open/close the "Updating FLETCHER" banner window (default 2 min; minutes<=0 clears).
    // Token-gated. Persisted, so it survives the worker's own deploy restart. Hit this right before a push.
    const b = (body ?? {}) as { token?: string; minutes?: number };
    const expected = process.env.ADMIN_TOKEN;
    if (!expected || b.token !== expected) return { status: 401, body: { error: "unauthorized" } };
    const until = setMaintenance(typeof b.minutes === "number" ? b.minutes : 2);
    return { status: 200, body: { maintenanceUntil: until } };
  }
  if (method === "GET" && path === "/machines") {
    // Full machine catalog with the live CC overlay (price/EV/odds/stock/buyback). Public,
    // 30s-cached in the module — this is what agents + the ACP seller/offerings enumerate.
    return { status: 200, body: await listMachinesLive(), headers: { "cache-control": "public, max-age=30" } };
  }
  if (method === "GET" && path === "/fletcher-lane") {
    // Pay-with-$FLETCHER lane status. The frontend renders the token option ONLY when
    // `enabled`. priceUsd is DISPLAY-ONLY (DexScreener) — the actual sale is priced by the
    // DEX pools at execution, so this endpoint can never mis-price money.
    const on = fletcherLaneOn();
    const price = on ? await fletcherPriceUsd() : null;
    return {
      status: 200,
      body: {
        enabled: on,
        fletcherToken: fletcherTokenAddr(),
        virtualToken: VIRTUAL_TOKEN,
        priceUsd: price?.px ?? null,
        priceAgeMs: price ? Date.now() - price.at : null,
      },
      headers: { "cache-control": "public, max-age=10" },
    };
  }
  if (method === "GET" && (path === "/agents.md" || path === "/agents")) {
    // Public agent-integration docs (docs/AGENTS.md) served as raw markdown, so the ACP
    // agent-docs resource resolves without exposing the repo. Cached, no secrets.
    return { status: 200, body: agentsMarkdown(), headers: { "content-type": "text/markdown; charset=utf-8", "cache-control": "public, max-age=300" } };
  }
  if (method === "GET" && path === "/config") {
    // Public deploy config the frontend needs: the escrow/approval target (treasury) and the
    // MirrorCard address. No secrets — both are already public on-chain.
    return { status: 200, body: worker.workerConfig(), headers: { "cache-control": "public, max-age=300" } };
  }
  if (method === "POST" && path === "/admin/import") {
    // One-shot history migration between instances/disks. Token-gated (ADMIN_TOKEN env).
    const b = (body ?? {}) as { token?: string; rip?: string; sell?: string };
    const expected = process.env.ADMIN_TOKEN;
    if (!expected || b.token !== expected) return { status: 401, body: { error: "unauthorized" } };
    return { status: 200, body: worker.importHistory(b.rip, b.sell) };
  }
  if (method === "POST" && path === "/admin/listing-status") {
    // Manual reconciliation of a member listing (token-gated, like /admin/import).
    const b = (body ?? {}) as { token?: string; cardMint?: string; status?: "live" | "delisted" | "sold_pending_payout" };
    const expected2 = process.env.ADMIN_TOKEN;
    if (!expected2 || b.token !== expected2) return { status: 401, body: { error: "unauthorized" } };
    if (!b.cardMint || !b.status) return { status: 400, body: { error: "missing fields" } };
    return { status: 200, body: { updated: worker.setListingStatus(b.cardMint, b.status) } };
  }
  if (method === "POST" && path === "/admin/rip-retry") {
    // OPERATOR: re-attempt the mirror mint of a manual_review rip (mint-stage escalations
    // only — the worker + reducer both enforce the guards). Token-gated.
    const bR = (body ?? {}) as { token?: string; id?: string };
    const expectedR = process.env.ADMIN_TOKEN;
    if (!expectedR || bR.token !== expectedR) return { status: 401, body: { error: "unauthorized" } };
    if (!bR.id) return { status: 400, body: { error: "missing id" } };
    return { status: 200, body: await worker.retryRipMint(bR.id) };
  }
  if (method === "POST" && path === "/admin/sell-retry") {
    // OPERATOR: re-drive a payout-stuck sell (CC bought the card, proceeds held on Solana, user
    // unpaid because the bridge-back failed). Re-issues PAY_USER; the worker + reducer enforce the
    // guards (proceeds held + not already paid). Token-gated.
    const bS = (body ?? {}) as { token?: string; id?: string };
    const expectedS = process.env.ADMIN_TOKEN;
    if (!expectedS || bS.token !== expectedS) return { status: 401, body: { error: "unauthorized" } };
    if (!bS.id) return { status: 400, body: { error: "missing id" } };
    return { status: 200, body: await worker.retrySellPayout(bS.id) };
  }
  if (method === "POST" && path === "/admin/rip-refund") {
    // OPERATOR: refund a FUND-STAGE manual_review rip whose deposit never left Intake.
    // The contract pays the ORIGINAL payer only — this cannot redirect funds. Token-gated.
    const bRf = (body ?? {}) as { token?: string; id?: string };
    const expectedRf = process.env.ADMIN_TOKEN;
    if (!expectedRf || bRf.token !== expectedRf) return { status: 401, body: { error: "unauthorized" } };
    if (!bRf.id) return { status: 400, body: { error: "missing id" } };
    return { status: 200, body: await worker.refundRipDeposit(bRf.id) };
  }
  if (method === "POST" && path === "/admin/treasury-sweep") {
    // ADMIN one-off: bridge trapped USDC from the treasury's Solana ATA to Base + send to an
    // address. Token-gated; idempotent per `tag` (exactly-once bridge + payout). Irreversible.
    const bT = (body ?? {}) as { token?: string; to?: string; amountUsdc?: number; tag?: string };
    const expectedT = process.env.ADMIN_TOKEN;
    if (!expectedT || bT.token !== expectedT) return { status: 401, body: { error: "unauthorized" } };
    if (!bT.to || !/^0x[0-9a-fA-F]{40}$/.test(bT.to)) return { status: 400, body: { error: "need a valid 0x Base address" } };
    if (!bT.amountUsdc || bT.amountUsdc <= 0 || !bT.tag) return { status: 400, body: { error: "need amountUsdc > 0 and a unique tag" } };
    return { status: 200, body: await worker.sweepTreasuryToBase({ to: bT.to, amountUsdc: bT.amountUsdc, tag: bT.tag }) };
  }
  if (method === "POST" && path === "/support") {
    // File a support ticket (public; validated + capped server-side).
    const b = (body ?? {}) as { wallet?: string; contact?: string; category?: string; message?: string };
    try {
      const r = worker.createTicket(b);
      return { status: 200, body: { filed: true, id: r.id } };
    } catch (e) {
      return { status: 400, body: { error: e instanceof Error ? e.message : String(e) } };
    }
  }
  if (method === "POST" && path === "/admin/tickets") {
    // The owner's ticket inbox (token-gated; POST keeps the token out of URLs/logs).
    const bT = (body ?? {}) as { token?: string };
    const expectedT = process.env.ADMIN_TOKEN;
    if (!expectedT || bT.token !== expectedT) return { status: 401, body: { error: "unauthorized" } };
    return { status: 200, body: { tickets: worker.listTickets() } };
  }
  if (method === "POST" && path === "/admin/ticket-status") {
    const bS = (body ?? {}) as { token?: string; id?: string; status?: "open" | "closed" };
    const expectedT2 = process.env.ADMIN_TOKEN;
    if (!expectedT2 || bS.token !== expectedT2) return { status: 401, body: { error: "unauthorized" } };
    if (!bS.id || !bS.status) return { status: 400, body: { error: "missing fields" } };
    return { status: 200, body: { updated: worker.setTicketStatus(bS.id, bS.status) } };
  }
  if (method === "POST" && path === "/redeem-quote") {
    // What CC will bill to ship this card, computed server-side. The UI shows this but never
    // supplies it: /redeem re-quotes from the same function, so a tampered client price is
    // ignored rather than charged.
    const bQ = (body ?? {}) as { insuredUsd?: number; country?: string };
    const insured = Number(bQ.insuredUsd);
    if (!Number.isFinite(insured) || insured < 0) return { status: 400, body: { error: "invalid insuredUsd" } };
    return { status: 200, body: { quote: quoteRedemption(insured, String(bQ.country ?? "")) } };
  }
  if (method === "POST" && path === "/redeem") {
    const bR = (body ?? {}) as {
      wallet?: string; cardMint?: string; mirrorTokenId?: string; cardName?: string;
      insuredUsd?: number; ship?: Record<string, unknown>; sagaId?: string; ts?: number; sig?: string;
    };
    if (!bR.wallet || !bR.cardMint || !bR.mirrorTokenId || !bR.sagaId) return { status: 400, body: { error: "missing fields" } };

    // Wallet-signature auth — same rail as /list and /delist. Template must byte-match
    // SOLANA/lib/rip-live.ts redeemMessage(). NOTE the signature covers `cardMint` but is made
    // by the REQUESTER: it proves who asked, never that the mint belongs to `mirrorTokenId`.
    // Those two stay independent client fields only because the signed template needs the mint;
    // worker.openRedemption re-derives the pairing from MirrorCard.solanaMint(tokenId), refuses
    // a mismatch (409), and records the ON-CHAIN mint — nothing downstream trusts this copy.
    const authR = await verifySig(bR.wallet, `FLETCHER: redeem ${bR.cardMint} saga ${bR.sagaId} ts ${bR.ts}`, bR.ts, bR.sig);
    if (authR) return { status: 401, body: { error: authR } };

    const ship = sanitizeShip(bR.ship);
    if ("error" in ship) return { status: 400, body: { error: ship.error } };

    // Re-quote server-side from the card's insured value: never charge a client-supplied price.
    const insuredR = Math.max(0, Number(bR.insuredUsd) || 0);
    const quote = quoteRedemption(insuredR, ship.value.country);
    try {
      const r = await worker.openRedemption({
        wallet: bR.wallet,
        cardMint: bR.cardMint,
        mirrorTokenId: String(bR.mirrorTokenId),
        cardName: String(bR.cardName ?? "").slice(0, 200) || "Graded card",
        insuredUsd: insuredR,
        quote,
        ship: ship.value,
        sagaId: bR.sagaId,
      });
      // `quote` is echoed back so the client deposits EXACTLY what we recorded.
      return { status: 200, body: { filed: true, id: r.id, quote } };
    } catch (e) {
      return { status: 409, body: { error: e instanceof Error ? e.message : String(e) } };
    }
  }
  if (method === "POST" && path === "/redeem-status") {
    // Poll after depositing: awaiting_payment -> paid -> escrowed. Signature-gated because the
    // record carries the user's home address — an id alone must not reveal it.
    const bP = (body ?? {}) as { wallet?: string; id?: string; ts?: number; sig?: string };
    if (!bP.wallet || !bP.id) return { status: 400, body: { error: "missing fields" } };
    const authP = await verifySig(bP.wallet, `FLETCHER: redeem-status ${bP.id} ts ${bP.ts}`, bP.ts, bP.sig);
    if (authP) return { status: 401, body: { error: authP } };
    const rec = worker.listRedemptions().find((r) => r.id === bP.id);
    if (!rec || rec.wallet.toLowerCase() !== bP.wallet.toLowerCase()) return { status: 404, body: { error: "unknown redemption" } };
    return { status: 200, body: { id: rec.id, status: rec.status, quote: rec.quote, escrowTx: rec.escrowTx, trackingRef: rec.trackingRef } };
  }
  if (method === "POST" && path === "/admin/redemptions") {
    // The owner's redemption queue (token-gated). Carries PII — never widen the CORS on this.
    const bA = (body ?? {}) as { token?: string };
    const expectedR = process.env.ADMIN_TOKEN;
    if (!expectedR || bA.token !== expectedR) return { status: 401, body: { error: "unauthorized" } };
    return { status: 200, body: { redemptions: worker.listRedemptions() } };
  }
  if (method === "POST" && path === "/admin/redemption-status") {
    const bRS = (body ?? {}) as { token?: string; id?: string; status?: string; trackingRef?: string; note?: string };
    const expectedR2 = process.env.ADMIN_TOKEN;
    if (!expectedR2 || bRS.token !== expectedR2) return { status: 401, body: { error: "unauthorized" } };
    if (!bRS.id || !bRS.status) return { status: 400, body: { error: "missing fields" } };
    const allowed = ["awaiting_payment", "paid", "escrowed", "shipped", "cancelled", "manual_review"];
    if (!allowed.includes(bRS.status)) return { status: 400, body: { error: "invalid status" } };
    const r = worker.setRedemptionStatus(bRS.id, bRS.status as never, { trackingRef: bRS.trackingRef, note: bRS.note });
    return r.ok ? { status: 200, body: { updated: true } } : { status: 409, body: { error: r.error } };
  }
  if (method === "POST" && path === "/battle/create") {
    // Open a battle lobby. Signature-gated so nobody can spam lobbies under someone else's
    // name (the per-creator cap keys on the wallet). Price is frozen server-side.
    const bBC = (body ?? {}) as { creator?: string; machineSlug?: string; seatsTotal?: number; visibility?: string; ts?: number; sig?: string };
    if (!bBC.creator || !bBC.machineSlug || !bBC.seatsTotal) return { status: 400, body: { error: "missing fields" } };
    const authBC = await verifySig(bBC.creator, `FLETCHER: battle-create ${bBC.machineSlug} x${bBC.seatsTotal} ts ${bBC.ts}`, bBC.ts, bBC.sig);
    if (authBC) return { status: 401, body: { error: authBC } };
    try {
      const battle = await worker.createBattle({
        creator: bBC.creator,
        machineSlug: bBC.machineSlug,
        seatsTotal: Number(bBC.seatsTotal),
        visibility: bBC.visibility === "private" ? "private" : "public",
      });
      return { status: 200, body: { battle } };
    } catch (e) {
      return { status: 409, body: { error: e instanceof Error ? e.message : String(e) } };
    }
  }
  if (method === "POST" && path === "/battle/join") {
    // Claim a seat + arm its parked rip. The response's depositUsdc is what the client must
    // deposit — the client never chooses the amount. Template must byte-match rip-live.ts.
    const bBJ = (body ?? {}) as { battleId?: string; wallet?: string; sagaId?: string; ts?: number; sig?: string };
    if (!bBJ.battleId || !bBJ.wallet || !bBJ.sagaId) return { status: 400, body: { error: "missing fields" } };
    const authBJ = await verifySig(bBJ.wallet, `FLETCHER: battle-join ${bBJ.battleId} saga ${bBJ.sagaId} ts ${bBJ.ts}`, bBJ.ts, bBJ.sig);
    if (authBJ) return { status: 401, body: { error: authBJ } };
    try {
      const seat = await worker.joinBattle({ battleId: bBJ.battleId, wallet: bBJ.wallet, sagaId: bBJ.sagaId });
      return { status: 200, body: seat };
    } catch (e) {
      return { status: 409, body: { error: e instanceof Error ? e.message : String(e) } };
    }
  }
  if (method === "POST" && path === "/battle/cancel") {
    const bBX = (body ?? {}) as { battleId?: string; wallet?: string; ts?: number; sig?: string };
    if (!bBX.battleId || !bBX.wallet) return { status: 400, body: { error: "missing fields" } };
    const authBX = await verifySig(bBX.wallet, `FLETCHER: battle-cancel ${bBX.battleId} ts ${bBX.ts}`, bBX.ts, bBX.sig);
    if (authBX) return { status: 401, body: { error: authBX } };
    const r = worker.cancelBattle({ battleId: bBX.battleId, wallet: bBX.wallet });
    return r.ok ? { status: 200, body: { cancelled: true } } : { status: 409, body: { error: r.error } };
  }
  if (method === "POST" && path === "/profile-media") {
    // NO signature by product decision (same as chat): the connected wallet's claim IS the
    // identity. The image rides as base64 (hard caps + magic-number sniff in profiles.ts),
    // pins to Pinata server-side (the key never reaches a browser), only the URL is stored.
    // A short per-wallet cooldown keeps pin quota safe — invisible in legitimate use.
    const bPM = (body ?? {}) as { wallet?: string; kind?: string; data?: string; mime?: string };
    const pmKind = bPM.kind === "banner" || bPM.kind === "avatar" ? bPM.kind : undefined;
    if (!pmKind || !bPM.data || !bPM.mime) return { status: 400, body: { error: "need kind (banner|avatar), data (base64) and mime" } };
    if (!bPM.wallet || !/^0x[0-9a-fA-F]{40}$/.test(bPM.wallet)) return { status: 400, body: { error: "connect your wallet first" } };
    if (!profiles) return { status: 400, body: { error: "profiles not configured on this worker" } };
    const lastPM = profiles.get(bPM.wallet)?.updatedAt ?? 0;
    if (Date.now() - lastPM < 20_000) return { status: 429, body: { error: "one change at a time — try again in a few seconds" } };
    try {
      const { url } = await pinProfileImage({ wallet: bPM.wallet, kind: pmKind, data: bPM.data, mime: bPM.mime });
      profiles.set(bPM.wallet, { [pmKind]: url });
      return { status: 200, body: { url } };
    } catch (e) {
      return { status: 400, body: { error: String((e as { message?: string })?.message ?? e).slice(0, 200) } };
    }
  }
  if (method === "POST" && path === "/profile-info") {
    // NO signature (same product decision as chat). Sanitized + hard-capped; empty CLEARS.
    const bPI = (body ?? {}) as { wallet?: string; name?: string; bio?: string };
    if (!bPI.wallet || !/^0x[0-9a-fA-F]{40}$/.test(bPI.wallet)) return { status: 400, body: { error: "connect your wallet first" } };
    if (!profiles) return { status: 400, body: { error: "profiles not configured on this worker" } };
    const piName = cleanProfileText(bPI.name, 24);
    const piBio = cleanProfileText(bPI.bio, 200);
    profiles.set(bPI.wallet, { name: piName, bio: piBio });
    return { status: 200, body: { name: piName, bio: piBio } };
  }
  if (method === "GET" && path === "/holders") {
    // The holders feed: every wallet holding a SLAB (mirror) on the app, biggest bags
    // first. X-linked wallets show their @handle (unless hidden). Slabs only — never
    // token balances. Backed by the worker's 5-minute mirror-scan cache.
    const byOwner = await worker.holdersByOwner();
    const holders = [...byOwner.entries()]
      .map(([wallet, slabs]) => {
        const link = xlinks?.byWallet(wallet);
        const media = profiles?.get(wallet);
        return {
          wallet,
          handle: link && !link.hidden ? link.handle : undefined,
          name: media?.name, // custom display name beats handle beats wallet
          avatar: media?.avatar, // custom pfp beats the X fallback
          slabs: slabs.length,
          valueUsd: slabs.reduce((s, x) => s + (x.insuredUsd || 0), 0),
        };
      })
      .sort((a, z) => z.valueUsd - a.valueUsd);
    return { status: 200, body: { holders }, headers: { "cache-control": "public, max-age=60" } };
  }
  if (method === "GET" && path.startsWith("/profile/")) {
    // A public profile: the slabs a wallet holds. Query by 0x address or @handle.
    // Every wallet HAS a profile (empty is a valid answer); only an unknown/hidden
    // @handle is a 404 — hidden links must not be findable by handle.
    const q = decodeURIComponent(path.slice("/profile/".length)).trim();
    let pWallet: string | undefined;
    if (/^0x[0-9a-fA-F]{40}$/.test(q)) pWallet = q.toLowerCase();
    else if (/^@?[A-Za-z0-9_]{1,30}$/.test(q)) {
      const h = q.replace(/^@/, "").toLowerCase();
      pWallet = xlinks
        ?.list()
        .find((l) => l.handle.toLowerCase() === h && !l.hidden)
        ?.wallet.toLowerCase();
    }
    if (!pWallet) return { status: 404, body: { error: "profile not found" } };
    const byOwner = await worker.holdersByOwner();
    const slabs = byOwner.get(pWallet) ?? [];
    const pLink = xlinks?.byWallet(pWallet);
    const pMedia = profiles?.get(pWallet);
    // $FLETCHER position — best-effort (an RPC/price blip never breaks the profile)
    const pFletcher = await worker.fletcherHoldings(pWallet).catch(() => undefined);
    // Public trading PnL (spent / realized / holding / net) — best-effort like $FLETCHER
    const pPnl = await worker.walletPnl(pWallet).catch(() => undefined);
    // Follow graph: counts + this viewer's follow/bell state (viewer passed as ?viewer=).
    const pViewer = new URLSearchParams(search ?? "").get("viewer")?.toLowerCase();
    const pFollows = follows
      ? {
          followers: follows.followerCount(pWallet),
          following: follows.followingCount(pWallet),
          youFollow: pViewer ? follows.status(pViewer, pWallet).following : false,
          youNotify: pViewer ? follows.status(pViewer, pWallet).notify : false,
        }
      : undefined;
    return {
      status: 200,
      body: {
        profile: {
          wallet: pWallet,
          handle: pLink && !pLink.hidden ? pLink.handle : undefined,
          name: pMedia?.name,
          bio: pMedia?.bio,
          banner: pMedia?.banner,
          avatar: pMedia?.avatar,
          fletcher: pFletcher,
          pnl: pPnl,
          follows: pFollows,
          slabs,
          valueUsd: slabs.reduce((s, x) => s + (x.insuredUsd || 0), 0),
        },
      },
      headers: { "cache-control": pViewer ? "no-store" : "public, max-age=30" },
    };
  }
  // ---- SOCIAL FEED — posts, likes, replies, slab + user tagging ----
  if (method === "POST" && path === "/post") {
    // Signature OPTIONAL — the connected wallet's claim IS the identity (same as chat/profiles),
    // but a valid EIP-191 signature marks the post verified:true and the wallet verified from
    // then on (see social-auth.ts). A supplied-but-invalid signature is a hard 401 — a signing
    // client must never silently fall back to the unverified tier.
    if (!posts) return { status: 503, body: { error: "posts aren't enabled yet" } };
    const bp = (body ?? {}) as { wallet?: string; text?: string; slabs?: unknown; mentions?: unknown; parentId?: string; ts?: number; sig?: string };
    const w = String(bp.wallet ?? "").toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(w)) return { status: 400, body: { error: "connect your wallet to post" } };
    let postSigned = false;
    if (bp.sig !== undefined || bp.ts !== undefined) {
      // Template: "FLETCHER: post <keccak256-hex-of-content> ts <ts>" — content is the exact
      // `text` string sent in the body ("" when absent), hashed as UTF-8 (ethers id()).
      //
      // VERIFIED POSTS MUST SIGN THE DISPLAYED BYTES: the stored/rendered text is
      // cleanPostText(text), so a signed text that sanitization would ALTER is rejected —
      // otherwise the verified badge attests to bytes nobody can see or re-verify from the
      // feed. Callers pre-sanitize (collapse spaces, strip control chars, <=280) and sign that.
      const rawText = typeof bp.text === "string" ? bp.text : "";
      if (cleanPostText(rawText) !== rawText) {
        return { status: 400, body: { error: "signed posts must send pre-sanitized text (single spaces, no control characters, max 280 chars) — sign exactly the text that will be displayed" } };
      }
      const { id } = await import("ethers");
      const contentHash = id(rawText);
      const authPost = await verifySig(w, postSigMessage(contentHash, bp.ts), bp.ts, bp.sig);
      if (authPost) return { status: 401, body: { error: authPost } };
      postSigned = true;
    }
    const text = cleanPostText(bp.text);
    const slabMints = Array.isArray(bp.slabs) ? bp.slabs.filter((s): s is string => typeof s === "string").slice(0, POST_SLABS_MAX) : [];
    if (!text && slabMints.length === 0) return { status: 400, body: { error: "write something or tag a slab" } };
    // Two-tier anti-spam: signed posters keep the original interval; unsigned get a stricter one.
    const cooldownMs = postSigned ? SIGNED_POST_COOLDOWN_MS : UNSIGNED_POST_COOLDOWN_MS;
    if (Date.now() - posts.lastPostAt(w) < cooldownMs) return { status: 429, body: { error: "you're posting too fast — give it a few seconds" } };
    let parentId: string | undefined;
    if (bp.parentId) {
      if (!posts.get(String(bp.parentId))) return { status: 404, body: { error: "that post no longer exists" } };
      parentId = String(bp.parentId);
    }
    // Slabs: keep only ones the author actually holds right now, and snapshot their display data.
    let slabs: PostSlab[] = [];
    if (slabMints.length) {
      const mine = (await worker.holdersByOwner()).get(w) ?? [];
      const byMint = new Map(mine.map((s) => [s.mint, s]));
      for (const mint of slabMints) {
        const s = byMint.get(mint);
        if (s) slabs.push({ mint: s.mint, name: s.name, image: s.image, grade: [s.gradeCompany, s.gradeNum].filter(Boolean).join(" ") || undefined, insuredUsd: s.insuredUsd });
      }
    }
    // Mentions: from the text AND any explicit tags the compose UI sent.
    const explicit = Array.isArray(bp.mentions) ? bp.mentions.filter((m): m is string => typeof m === "string") : [];
    const mentions = resolvePostMentions([...mentionTokens(text), ...explicit], xlinks, profiles);
    const created = posts.create({ author: w, text, slabs, mentions, parentId });
    if (postSigned) socialAuth().markVerifiedPost(created.id, w); // before enrichPost so the response row shows verified:true
    // Notifications: @mentioned users; the parent author on a reply; else bell-followers on a new post.
    if (notifs) {
      for (const m of mentions) notifs.add({ user: m.wallet, type: "mention", from: w, postId: created.id });
      if (parentId) {
        const parent = posts.get(parentId);
        if (parent) notifs.add({ user: parent.author, type: "reply", from: w, postId: created.id });
      } else if (follows) {
        for (const follower of follows.notifiersOf(w)) notifs.add({ user: follower, type: "post", from: w, postId: created.id });
      }
    }
    return { status: 200, body: { post: enrichPost(created, w, xlinks, profiles) } };
  }
  if (method === "POST" && path === "/post/like") {
    if (!posts) return { status: 503, body: { error: "posts aren't enabled yet" } };
    const bl = (body ?? {}) as { wallet?: string; postId?: string; ts?: number; sig?: string };
    const w = String(bl.wallet ?? "").toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(w)) return { status: 400, body: { error: "connect your wallet to like" } };
    if (!bl.postId) return { status: 400, body: { error: "missing postId" } };
    // OPTIONAL signature ("FLETCHER: social like <postId> ts <ts>") — invalid always rejects.
    if (bl.sig !== undefined || bl.ts !== undefined) {
      const authLike = await verifySig(w, socialActionMessage("like", String(bl.postId), bl.ts), bl.ts, bl.sig);
      if (authLike) return { status: 401, body: { error: authLike } };
    }
    const r = posts.toggleLike(String(bl.postId), w);
    if (!r) return { status: 404, body: { error: "post not found" } };
    if (r.liked && notifs) {
      const p = posts.get(String(bl.postId));
      if (p) notifs.add({ user: p.author, type: "like", from: w, postId: p.id });
    }
    return { status: 200, body: r };
  }
  if (method === "POST" && path === "/post/delete") {
    if (!posts) return { status: 503, body: { error: "posts aren't enabled yet" } };
    const bd = (body ?? {}) as { wallet?: string; postId?: string; ts?: number; sig?: string };
    const w = String(bd.wallet ?? "").toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(w)) return { status: 400, body: { error: "connect your wallet" } };
    if (!bd.postId) return { status: 400, body: { error: "missing postId" } };
    // A VERIFIED wallet (ever posted signed) REQUIRES a signature to delete — no impersonated
    // deletes on wallets that opted in. Never-signed wallets keep the frictionless claim.
    // Template: "FLETCHER: social delete <postId> ts <ts>". Invalid always rejects.
    if (socialAuth().isVerifiedWallet(w) || bd.sig !== undefined || bd.ts !== undefined) {
      const authDel = await verifySig(w, socialActionMessage("delete", String(bd.postId), bd.ts), bd.ts, bd.sig);
      if (authDel) return { status: 401, body: { error: authDel } };
    }
    const existing = posts.get(String(bd.postId));
    if (!existing) return { status: 404, body: { error: "post not found" } };
    if (existing.author !== w) return { status: 403, body: { error: "you can only delete your own posts" } };
    const r = posts.remove(String(bd.postId), w);
    if (r?.removedIds.length) socialAuth().forgetPosts(r.removedIds);
    return { status: 200, body: { ok: true, removedIds: r?.removedIds ?? [] } };
  }
  if (method === "GET" && path === "/feed") {
    if (!posts) return { status: 200, body: { posts: [] } };
    const q = new URLSearchParams(search ?? "");
    const before = Number(q.get("before")) || undefined;
    const viewer = q.get("viewer") ?? undefined;
    const limit = Math.min(Math.max(1, Number(q.get("limit")) || 25), 50);
    const rows = posts.feed({ limit, before });
    const nextBefore = rows.length === limit ? rows[rows.length - 1]?.at : undefined;
    return { status: 200, body: { posts: rows.map((p) => enrichPost(p, viewer, xlinks, profiles)), nextBefore }, headers: { "cache-control": "public, max-age=3" } };
  }
  if (method === "GET" && path.startsWith("/posts/")) {
    if (!posts) return { status: 200, body: { posts: [] } };
    const wallet = decodeURIComponent(path.slice("/posts/".length));
    if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) return { status: 400, body: { error: "invalid wallet" } };
    const q = new URLSearchParams(search ?? "");
    const before = Number(q.get("before")) || undefined;
    const viewer = q.get("viewer") ?? undefined;
    const limit = Math.min(Math.max(1, Number(q.get("limit")) || 25), 50);
    const rows = posts.byAuthor(wallet, { limit, before });
    const nextBefore = rows.length === limit ? rows[rows.length - 1]?.at : undefined;
    return { status: 200, body: { posts: rows.map((p) => enrichPost(p, viewer, xlinks, profiles)), nextBefore } };
  }
  if (method === "GET" && path.startsWith("/post/")) {
    // A post + its reply thread. (Placed AFTER the exact /post routes above.)
    if (!posts) return { status: 404, body: { error: "not found" } };
    const id = decodeURIComponent(path.slice("/post/".length));
    const p = posts.get(id);
    if (!p) return { status: 404, body: { error: "post not found" } };
    const viewer = new URLSearchParams(search ?? "").get("viewer") ?? undefined;
    const replies = posts.replies(id).map((r) => enrichPost(r, viewer, xlinks, profiles));
    return { status: 200, body: { post: enrichPost(p, viewer, xlinks, profiles), replies } };
  }

  // ---- FOLLOW GRAPH + NOTIFICATIONS ----
  if (method === "POST" && path === "/follow") {
    if (!follows) return { status: 503, body: { error: "follows aren't enabled yet" } };
    const bf = (body ?? {}) as { wallet?: string; target?: string; notify?: boolean; ts?: number; sig?: string };
    const w = String(bf.wallet ?? "").toLowerCase();
    const t = String(bf.target ?? "").toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(w) || !/^0x[0-9a-f]{40}$/.test(t)) return { status: 400, body: { error: "bad wallet" } };
    if (w === t) return { status: 400, body: { error: "you can't follow yourself" } };
    // OPTIONAL signature ("FLETCHER: social follow <targetWallet> ts <ts>", target lowercased).
    if (bf.sig !== undefined || bf.ts !== undefined) {
      const authF = await verifySig(w, socialActionMessage("follow", t, bf.ts), bf.ts, bf.sig);
      if (authF) return { status: 401, body: { error: authF } };
    }
    const wasFollowing = follows.status(w, t).following;
    follows.follow(w, t, bf.notify);
    if (!wasFollowing && notifs) notifs.add({ user: t, type: "follow", from: w });
    return { status: 200, body: follows.status(w, t) };
  }
  if (method === "POST" && path === "/unfollow") {
    if (!follows) return { status: 503, body: { error: "follows aren't enabled yet" } };
    const bf = (body ?? {}) as { wallet?: string; target?: string; ts?: number; sig?: string };
    const w = String(bf.wallet ?? "").toLowerCase();
    const t = String(bf.target ?? "").toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(w) || !/^0x[0-9a-f]{40}$/.test(t)) return { status: 400, body: { error: "bad wallet" } };
    // OPTIONAL signature ("FLETCHER: social unfollow <targetWallet> ts <ts>", target lowercased).
    if (bf.sig !== undefined || bf.ts !== undefined) {
      const authU = await verifySig(w, socialActionMessage("unfollow", t, bf.ts), bf.ts, bf.sig);
      if (authU) return { status: 401, body: { error: authU } };
    }
    follows.unfollow(w, t);
    return { status: 200, body: follows.status(w, t) };
  }
  if (method === "POST" && path === "/follow-notify") {
    // Toggle the bell (post notifications) for someone you already follow.
    if (!follows) return { status: 503, body: { error: "follows aren't enabled yet" } };
    const bf = (body ?? {}) as { wallet?: string; target?: string; notify?: boolean };
    const w = String(bf.wallet ?? "").toLowerCase();
    const t = String(bf.target ?? "").toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(w) || !/^0x[0-9a-f]{40}$/.test(t)) return { status: 400, body: { error: "bad wallet" } };
    follows.setNotify(w, t, !!bf.notify);
    return { status: 200, body: follows.status(w, t) };
  }
  if (method === "GET" && path === "/follow-status") {
    if (!follows) return { status: 200, body: { following: false, notify: false } };
    const q = new URLSearchParams(search ?? "");
    const w = (q.get("viewer") ?? "").toLowerCase();
    const t = (q.get("target") ?? "").toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(w) || !/^0x[0-9a-f]{40}$/.test(t)) return { status: 200, body: { following: false, notify: false } };
    return { status: 200, body: { ...follows.status(w, t), followerCount: follows.followerCount(t), followingCount: follows.followingCount(t) } };
  }
  if (method === "GET" && path === "/notifications") {
    if (!notifs) return { status: 200, body: { notifications: [], unread: 0 } };
    const q = new URLSearchParams(search ?? "");
    const w = (q.get("wallet") ?? "").toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(w)) return { status: 400, body: { error: "wallet required" } };
    // A VERIFIED wallet's inbox is no longer world-readable: it REQUIRES the signed variant
    // (?ts=&sig= query params, template "FLETCHER: notifications <wallet> ts <ts>", wallet
    // lowercased). Never-signed wallets keep the frictionless read. Invalid always rejects.
    const nTsRaw = q.get("ts");
    const nTs = nTsRaw !== null ? Number(nTsRaw) : undefined;
    const nSig = q.get("sig") ?? undefined;
    if (socialAuth().isVerifiedWallet(w) || nSig !== undefined || nTs !== undefined) {
      const authN = await verifySig(w, notificationsSigMessage(w, nTs), nTs, nSig);
      if (authN) return { status: 401, body: { error: authN } };
    }
    const limit = Math.min(Math.max(1, Number(q.get("limit")) || 50), 100);
    const rows = notifs.list(w, limit).map((n) => ({ ...n, actor: postAuthorInfo(n.from, xlinks, profiles) }));
    return { status: 200, body: { notifications: rows, unread: notifs.unreadCount(w) }, headers: { "cache-control": "no-store" } };
  }
  if (method === "POST" && path === "/notifications/read") {
    if (!notifs) return { status: 200, body: { ok: true } };
    const bn = (body ?? {}) as { wallet?: string; ts?: number; sig?: string };
    const w = String(bn.wallet ?? "").toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(w)) return { status: 400, body: { error: "bad wallet" } };
    // Same policy as GET /notifications: verified wallets require the signed variant.
    if (socialAuth().isVerifiedWallet(w) || bn.sig !== undefined || bn.ts !== undefined) {
      const authNR = await verifySig(w, notificationsSigMessage(w, bn.ts), bn.ts, bn.sig);
      if (authNR) return { status: 401, body: { error: authNR } };
    }
    notifs.markAllRead(w);
    return { status: 200, body: { ok: true } };
  }

  if (method === "GET" && path === "/battles") {
    // Public lobby — open/running battles + recent results. Private battles never appear here.
    // Each row carries its creator; X-linked creators get their @handle too (unless hidden),
    // so the hub can render "by @handle" as a link to their profile.
    const lobbyRows = worker.listBattles().map((r) => {
      const link = r.creator ? xlinks?.byWallet(r.creator) : undefined;
      return link && !link.hidden ? { ...r, creatorHandle: link.handle } : r;
    });
    return { status: 200, body: { battles: lobbyRows }, headers: { "cache-control": "public, max-age=3" } };
  }
  if (method === "POST" && path === "/battle-chat") {
    // No signature by product decision: the connected wallet's claim IS the identity.
    // X-linked wallets post under their @handle (unless they've hidden the tag).
    const bCP = (body ?? {}) as { wallet?: string; text?: string };
    const link = bCP.wallet ? xlinks?.byWallet(bCP.wallet) : undefined;
    const rCP = worker.chatPost({
      wallet: String(bCP.wallet ?? ""),
      text: String(bCP.text ?? ""),
      handle: link && !link.hidden ? link.handle : undefined,
    });
    return rCP.ok ? { status: 200, body: { ok: true } } : { status: 400, body: { error: rCP.error } };
  }
  if (method === "GET" && path === "/battle-chat") {
    return { status: 200, body: { messages: worker.chatList() }, headers: { "cache-control": "no-store" } };
  }
  if (method === "GET" && path.startsWith("/battle-chat/")) {
    // one battle's table-talk — anyone may read (spectators watch the trash talk)
    const bcId = path.slice("/battle-chat/".length);
    if (!bcId) return { status: 400, body: { error: "missing battle id" } };
    return { status: 200, body: { messages: worker.battleChatList(bcId) }, headers: { "cache-control": "no-store" } };
  }
  if (method === "POST" && path.startsWith("/battle-chat/")) {
    // players-only, and the room closes when the battle ends (checked in the worker)
    const bcId = path.slice("/battle-chat/".length);
    const bBP = (body ?? {}) as { wallet?: string; text?: string };
    const bLink = bBP.wallet ? xlinks?.byWallet(bBP.wallet) : undefined;
    const rBP = worker.battleChatPost({
      battleId: bcId,
      wallet: String(bBP.wallet ?? ""),
      text: String(bBP.text ?? ""),
      handle: bLink && !bLink.hidden ? bLink.handle : undefined,
    });
    return rBP.ok ? { status: 200, body: { ok: true } } : { status: 400, body: { error: rBP.error } };
  }
  if (method === "GET" && path.startsWith("/machine-stock/")) {
    // Battle-creation modal: can this machine serve a REGULAR rip, or only TURBO (cash-out)?
    // Worker-cached 60s per slug; slug sanitized to CC's own shape.
    const slug = path.slice("/machine-stock/".length);
    if (!/^[a-z0-9_]{1,40}$/i.test(slug)) return { status: 400, body: { error: "bad slug" } };
    return { status: 200, body: await worker.machineStock(slug), headers: { "cache-control": "public, max-age=30" } };
  }
  if (method === "GET" && path.startsWith("/battle/")) {
    // Battle state for the arena (poll-driven). A private battle's id IS its bearer secret —
    // same access model as gift links.
    const battleId = path.slice("/battle/".length);
    if (!battleId) return { status: 400, body: { error: "missing battle id" } };
    const v = await worker.battleView(battleId);
    return v ? { status: 200, body: { battle: v } } : { status: 404, body: { error: "unknown battle" } };
  }
  if (method === "GET" && path === "/recent-openings") {
    // Show EVERY real pull since launch (not a recent-12 window). 500 is far above current
    // volume and is effectively "all"; add pagination before this is ever reached.
    // Merge the (cosmetic, client-reported) "paid with a stock" tag onto each row so the feed
    // can render "$25 AAPL" — see ./paid-with. Absent for USDG/ETH-funded rips.
    const openings = (await worker.recentOpenings(500)).map((o) => {
      const p = getPaidWith(o.mint);
      return p ? { ...o, paidWith: { symbol: p.symbol, usd: p.usd, side: p.side } } : o;
    });
    return { status: 200, body: { openings } };
  }
  if (method === "POST" && path === "/rip-funding") {
    // Client reports what a rip was paid with (or cashed out into) — stock only, since a USDG
    // rip needs no tag. Cosmetic + validated + rejected on bad input; never gates money/state.
    const b = (body ?? {}) as { mint?: string; symbol?: string; usd?: number; side?: "pay" | "cashout" };
    const ok = !!b.mint && setPaidWith(b.mint, b.symbol, b.usd, b.side === "cashout" ? "cashout" : "pay");
    return { status: ok ? 200 : 400, body: { ok } };
  }
  if (method === "GET" && path === "/pals/art") {
    // REVEAL-ON-MINT: art rows for token ids that ALREADY EXIST on-chain; unminted ids are
    // silently omitted (sequential ids + art encodes rarity => serving ahead of totalSupply
    // would let snipers scout future Mythics). Gating lives in palsArtEngine.
    if (!palsArt) return { status: 404, body: { error: "pals art not armed" } };
    const ids = (new URLSearchParams(search ?? "").get("ids") ?? "")
      .split(",")
      .map((s) => Number(s.trim()));
    const out = await palsArt.artFor(ids);
    // no-store: the same query starts returning MORE rows as supply grows
    return { status: 200, body: out, headers: { "cache-control": "no-store" } };
  }
  if (method === "GET" && path === "/giveaways") {
    // Holder-flywheel history + the real next-drop schedule for the frontend countdown (newest first).
    const st = giveaway?.status?.();
    return {
      status: 200,
      body: { giveaways: giveaway?.list() ?? [], nextDropAt: st?.nextDropAt ?? null, intervalMs: st?.intervalMs ?? 3_600_000, enabled: st?.enabled ?? false },
      headers: { "cache-control": "no-store" },
    };
  }
  if (method === "GET" && path.startsWith("/giveaways/snapshot/")) {
    // The published holder snapshot for one flywheel round — everything needed to independently
    // recompute the draw: winnerIndex = keccak256(blockHash | snapshotHash | round) mod holders.
    const round = Number(path.slice("/giveaways/snapshot/".length));
    const snap = giveaway?.snapshot?.(round) ?? null;
    // 404s must NOT cache (the 200 is immutable) — a round can 404 briefly, then exist forever
    if (!snap) return { status: 404, body: { error: "no snapshot for that round" }, headers: { "cache-control": "no-store" } };
    return { status: 200, body: snap as Record<string, unknown>, headers: { "cache-control": "public, max-age=31536000, immutable" } };
  }
  if (method === "POST" && path === "/admin/giveaway-now") {
    // OPERATOR: fire the next flywheel drop immediately (skips the hourly wait). Token-gated; every
    // safety gate (enabled/budget/price/holders) still runs on the tick. Idempotent-ish: it just
    // clears the interval timer, so a double call still yields one drop per maintenance tick.
    const bG = (body ?? {}) as { token?: string };
    const expectedG = process.env.ADMIN_TOKEN;
    if (!expectedG || bG.token !== expectedG) return { status: 401, body: { error: "unauthorized" } };
    if (!giveaway?.triggerNow) return { status: 400, body: { error: "giveaway not armed" } };
    giveaway.triggerNow();
    return { status: 200, body: { triggered: true, note: "next maintenance tick (<=45s) will drop" } };
  }
  if (method === "POST" && path === "/admin/giveaway-retweet") {
    // OPERATOR: re-post a past round's winner tweet WITH the card image and delete the broken original
    // (e.g. an imageless slab-draw tweet from the fletcher.cards DNS outage). The pack was already
    // delivered on-chain; this only fixes the tweet. Token-gated. Body: { token, round, deleteOld? }.
    const bRt = (body ?? {}) as { token?: string; round?: number; deleteOld?: boolean };
    const expectedRt = process.env.ADMIN_TOKEN;
    if (!expectedRt || bRt.token !== expectedRt) return { status: 401, body: { error: "unauthorized" } };
    if (!giveaway?.retweetRound) return { status: 400, body: { error: "giveaway not armed" } };
    if (typeof bRt.round !== "number" || !Number.isInteger(bRt.round)) return { status: 400, body: { error: "round (integer) required" } };
    // Coerce explicitly: only a genuine `false` suppresses the delete (a mistyped "false"/0 must not
    // silently keep the old tweet, nor should a mistyped truthy value force an unwanted delete).
    const res = await giveaway.retweetRound(bRt.round, { deleteOld: bRt.deleteOld !== false });
    return { status: res.ok ? 200 : 400, body: res as unknown as Record<string, unknown> };
  }
  if (method === "POST" && path === "/admin/giveaway-reschedule") {
    // OPERATOR: reset the flywheel clock so the NEXT drop is a full interval from now (e.g. after
    // changing GIVEAWAY_INTERVAL_MS). No drop, no pack spent — just re-bases the countdown. Token-gated.
    const bR = (body ?? {}) as { token?: string };
    const expectedR = process.env.ADMIN_TOKEN;
    if (!expectedR || bR.token !== expectedR) return { status: 401, body: { error: "unauthorized" } };
    if (!giveaway?.reschedule) return { status: 400, body: { error: "giveaway not armed" } };
    giveaway.reschedule();
    const st = giveaway.status?.();
    return { status: 200, body: { rescheduled: true, nextDropAt: st?.nextDropAt ?? null } };
  }
  if (method === "POST" && path === "/admin/giveaway-preview") {
    // OPERATOR: read-only holder-source diagnostic — which source is live (blockscout/rpc) and how
    // many holders clear the floor right now. No draw, no spend, no state change. Token-gated.
    const bP = (body ?? {}) as { token?: string };
    const expectedP = process.env.ADMIN_TOKEN;
    if (!expectedP || bP.token !== expectedP) return { status: 401, body: { error: "unauthorized" } };
    if (!giveaway?.preview) return { status: 400, body: { error: "giveaway not armed" } };
    try {
      const p = await giveaway.preview();
      return { status: 200, body: p as unknown as Record<string, unknown> };
    } catch (e) {
      return { status: 500, body: { error: String((e as { message?: string })?.message ?? e).slice(0, 200) } };
    }
  }
  if (method === "GET" && path === "/stake-raffle") {
    // Stake-raffle state + round history (newest first). Optional ?wallet=0x... adds that wallet's
    // position { staked, usdBasis, tickets, lockedUntil }. Public, uncached. The state fields are
    // spread FLAT at the top level (token / priceUsd / nextDrawAt / totalTickets / stakerCount /
    // ticketUsd / maxTickets / minLockDays) — the /stake page consumes that flat shape; the
    // nested `state` object stays for programmatic callers.
    const wallet = search ? new URLSearchParams(search).get("wallet") : null;
    const position = wallet && /^0x[0-9a-fA-F]{40}$/.test(wallet) && stakeRaffle ? stakeRaffle.positionOf(wallet) : undefined;
    const st = (stakeRaffle?.state() ?? null) as Record<string, unknown> | null;
    return {
      status: 200,
      body: { ...(st ?? {}), state: st, rounds: stakeRaffle?.list() ?? [], ...(position !== undefined ? { position } : {}) },
      headers: { "cache-control": "no-store" },
    };
  }
  if (method === "GET" && path.startsWith("/stake-raffle/snapshot/")) {
    // The published ticket snapshot for one stake-raffle round — everything needed to recompute
    // winningTicket = keccak256(blockHash | snapshotHash | round) mod totalTickets.
    const round = Number(path.slice("/stake-raffle/snapshot/".length));
    const snap = stakeRaffle?.snapshot?.(round) ?? null;
    // 404s must NOT cache (the 200 is immutable) — a round can 404 briefly, then exist forever
    if (!snap) return { status: 404, body: { error: "no snapshot for that round" }, headers: { "cache-control": "no-store" } };
    return { status: 200, body: snap as Record<string, unknown>, headers: { "cache-control": "public, max-age=31536000, immutable" } };
  }
  if (method === "POST" && path === "/admin/stake-raffle-now") {
    // OPERATOR: fire the next stake-raffle draw immediately (skips the daily wait). Token-gated;
    // every safety gate (enabled/budget/ticket-holders) still runs on the tick.
    const bS = (body ?? {}) as { token?: string };
    const expectedS = process.env.ADMIN_TOKEN;
    if (!expectedS || bS.token !== expectedS) return { status: 401, body: { error: "unauthorized" } };
    if (!stakeRaffle) return { status: 400, body: { error: "stake raffle not armed" } };
    stakeRaffle.armNow();
    return { status: 200, body: { triggered: true, note: "next maintenance tick (<=45s) will draw" } };
  }
  if (method === "POST" && path === "/acp/fulfill") {
    // ACP seller service -> arm + fund a rip for a FUNDED ACP job. Token-gated (ACP_FULFILL_TOKEN).
    // Idempotent (sagaId is derived from jobId); returns fast, then poll /acp/status.
    const b = (body ?? {}) as { token?: string; jobId?: unknown; recipient?: unknown; machineSlug?: unknown; turbo?: unknown; refundTo?: unknown; maxDepositMicro?: unknown };
    const expected = process.env.ACP_FULFILL_TOKEN;
    if (!expected || b.token !== expected) return { status: 401, body: { error: "unauthorized" } };
    if (!acp) return { status: 400, body: { error: "acp not configured" } };
    if (!validAcpJobId(b.jobId) || !validAcpAddress(b.recipient)) {
      return { status: 400, body: { error: "need jobId (string, <=256 chars), recipient (non-zero 0x address), machineSlug" } };
    }
    // Same slug shape /machine-stock/ enforces — CC machine codes only, never free text.
    if (typeof b.machineSlug !== "string" || !/^[a-z0-9_]{1,40}$/i.test(b.machineSlug)) {
      return { status: 400, body: { error: "machineSlug must match ^[a-z0-9_]{1,40}$" } };
    }
    // turbo must be a REAL boolean or absent: any truthy non-boolean (the string "false") would
    // survive `turbo ?? defaultTurbo` in cc.live.ts and force a turbo cash-out the buyer never chose.
    if (b.turbo !== undefined && typeof b.turbo !== "boolean") {
      return { status: 400, body: { error: "turbo must be a boolean when provided" } };
    }
    // Optional NO-FLOAT refund routing: when the buyer's money funded the rip (fund-transfer
    // offering), refunds go to the buyer's wallet instead of the provider wallet.
    if (b.refundTo !== undefined && !validAcpAddress(b.refundTo)) {
      return { status: 400, body: { error: "refundTo must be a non-zero 0x address when provided" } };
    }
    const maxDepositMicro = parseMaxDepositMicro(b.maxDepositMicro);
    if (maxDepositMicro === null) return { status: 400, body: { error: "maxDepositMicro must be a decimal micro-USDG string when provided" } };
    try {
      const r = await acp.startFulfill({ jobId: b.jobId, recipient: b.recipient as `0x${string}`, machineSlug: b.machineSlug, turbo: b.turbo, refundTo: b.refundTo as `0x${string}` | undefined, maxDepositMicro });
      return { status: r.started ? 200 : 400, body: r as unknown as Record<string, unknown> };
    } catch (e) {
      return { status: 500, body: { error: String((e as { message?: string })?.message ?? e).slice(0, 200) } };
    }
  }
  if (method === "POST" && path === "/acp/status") {
    // ACP seller service -> poll a rip to terminal, then submit (ok) or reject the ACP job. Token-gated.
    const b = (body ?? {}) as { token?: string; jobId?: unknown };
    const expected = process.env.ACP_FULFILL_TOKEN;
    if (!expected || b.token !== expected) return { status: 401, body: { error: "unauthorized" } };
    if (!acp) return { status: 400, body: { error: "acp not configured" } };
    if (!validAcpJobId(b.jobId)) return { status: 400, body: { error: "need jobId (string, <=256 chars)" } };
    try {
      const r = await acp.statusFulfill(b.jobId);
      return { status: 200, body: r as unknown as Record<string, unknown> };
    } catch (e) {
      return { status: 500, body: { error: String((e as { message?: string })?.message ?? e).slice(0, 200) } };
    }
  }
  if (method === "POST" && path === "/acp/market-quote") {
    // ACP seller service -> LIVE price + path for a specific listed card (read-only; the seller
    // quotes the buyer from this BEFORE requesting funds). Token-gated (ACP_FULFILL_TOKEN).
    const b = (body ?? {}) as { token?: string; cardMint?: string };
    const expected = process.env.ACP_FULFILL_TOKEN;
    if (!expected || b.token !== expected) return { status: 401, body: { error: "unauthorized" } };
    if (!acp?.quoteMarketBuy) return { status: 400, body: { error: "acp market buys not configured" } };
    if (!b.cardMint || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(b.cardMint)) {
      return { status: 400, body: { error: "need cardMint (Solana base58 address)" } };
    }
    try {
      return { status: 200, body: (await acp.quoteMarketBuy(b.cardMint)) as unknown as Record<string, unknown> };
    } catch (e) {
      return { status: 500, body: { error: String((e as { message?: string })?.message ?? e).slice(0, 200) } };
    }
  }
  if (method === "POST" && path === "/acp/market-buy") {
    // ACP seller service -> arm + fund a MARKET BUY for a FUNDED ACP job. Token-gated, idempotent
    // (sagaId derived from jobId); rejects when the live ask exceeds the buyer's maxPriceUsd.
    // Poll the SAME /acp/status to terminal (member-path buys report through it too).
    const b = (body ?? {}) as { token?: string; jobId?: unknown; recipient?: unknown; cardMint?: string; maxPriceUsd?: number; refundTo?: unknown; maxDepositMicro?: unknown };
    const expected = process.env.ACP_FULFILL_TOKEN;
    if (!expected || b.token !== expected) return { status: 401, body: { error: "unauthorized" } };
    if (!acp?.startMarketBuy) return { status: 400, body: { error: "acp market buys not configured" } };
    if (!validAcpJobId(b.jobId) || !validAcpAddress(b.recipient) || !b.cardMint || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(b.cardMint))) {
      return { status: 400, body: { error: "need jobId (string, <=256 chars), recipient (non-zero 0x address), cardMint (Solana base58 address)" } };
    }
    // FINITE, positive cap only: JSON 1e309 parses to Infinity, and Infinity here would disable
    // the buyer's price-cap rail entirely (`priceUsd > Infinity` is never true in acp-rip.ts).
    if (!(Number.isFinite(Number(b.maxPriceUsd)) && Number(b.maxPriceUsd) > 0)) {
      return { status: 400, body: { error: "need finite maxPriceUsd > 0" } };
    }
    if (b.refundTo !== undefined && !validAcpAddress(b.refundTo)) {
      return { status: 400, body: { error: "refundTo must be a non-zero 0x address when provided" } };
    }
    const maxDepositMicroMb = parseMaxDepositMicro(b.maxDepositMicro);
    if (maxDepositMicroMb === null) return { status: 400, body: { error: "maxDepositMicro must be a decimal micro-USDG string when provided" } };
    try {
      const r = await acp.startMarketBuy({ jobId: b.jobId, recipient: b.recipient as `0x${string}`, cardMint: b.cardMint, maxPriceUsd: Number(b.maxPriceUsd), refundTo: b.refundTo as `0x${string}` | undefined, maxDepositMicro: maxDepositMicroMb });
      return { status: r.started ? 200 : 400, body: r as unknown as Record<string, unknown> };
    } catch (e) {
      return { status: 500, body: { error: String((e as { message?: string })?.message ?? e).slice(0, 200) } };
    }
  }
  if (method === "GET" && path === "/leaderboard") {
    // SCALPERS POINTS leaderboard (public): gacha-rip points from the durable saga store +
    // HYPER ticket spend, SLABZ ticket spend and Grail Break hits read on-chain. The airdrop
    // ranks off this exact list — the frontend never computes its own ranking. Each on-chain
    // side is best-effort: an RPC blip drops that component for this response, never the board.
    type Entry = {
      user: string;
      handle?: string; // linked X @handle, shown on the board unless the user hid it
      points: number;
      ripPoints: number;
      hyperPoints: number;
      slabzPoints: number;
      grailPoints: number;
      rips: number;
      hyperPacks: number;
      slabzTickets: number;
      grailHits: number;
      lastAt?: number;
    };
    const blank = (user: string): Entry => ({ user, points: 0, ripPoints: 0, hyperPoints: 0, slabzPoints: 0, grailPoints: 0, rips: 0, hyperPacks: 0, slabzTickets: 0, grailHits: 0 });
    const entries = new Map<string, Entry>();

    // HYPER first — its ripSagaIds must exclude prize-fulfillment rips from gacha points.
    let hyperScan: { byWallet: Record<string, { entries: number; usd: number }>; ripSagaIds: string[] } | null = null;
    if (hyper?.pointsScan) {
      try {
        hyperScan = await hyper.pointsScan();
      } catch {
        /* hyper unreachable — gacha + slabz + grail still serve */
      }
    }
    if (hyperScan) {
      for (const [who, s] of Object.entries(hyperScan.byWallet)) {
        const e = entries.get(who) ?? blank(who);
        e.hyperPacks = s.entries;
        e.hyperPoints = Math.round(s.usd * POINTS_PER_USD_HYPER);
        entries.set(who, e);
      }
    }

    // SLABZ — same posted-odds premium as HYPER; prizes are vaulted cards (no rip sagas),
    // so there is nothing to exclude from the gacha side.
    if (slabz?.pointsScan) {
      try {
        for (const [who, s] of Object.entries((await slabz.pointsScan()).byWallet)) {
          const e = entries.get(who) ?? blank(who);
          e.slabzTickets = s.tickets;
          e.slabzPoints = Math.round(s.usd * POINTS_PER_USD_SLABZ);
          entries.set(who, e);
        }
      } catch {
        /* slabz unreachable — the other components still serve */
      }
    }

    for (const r of worker.pointsLeaderboard(hyperScan ? new Set(hyperScan.ripSagaIds) : undefined)) {
      const e = entries.get(r.user) ?? blank(r.user);
      e.ripPoints = r.ripPoints;
      e.rips = r.rips;
      e.lastAt = r.lastAt;
      entries.set(r.user, e);
    }

    if (grail?.hitCounts) {
      try {
        for (const [who, hits] of Object.entries(await grail.hitCounts())) {
          const e = entries.get(who) ?? blank(who);
          e.grailHits = hits;
          e.grailPoints = hits * POINTS_PER_GRAIL_HIT;
          entries.set(who, e);
        }
      } catch {
        /* RPC blip — serve the other components rather than failing the whole board */
      }
    }

    for (const e of entries.values()) e.points = e.ripPoints + e.hyperPoints + e.slabzPoints + e.grailPoints;
    const leaderboard = [...entries.values()]
      .sort((a, b) => b.points - a.points || (b.lastAt ?? 0) - (a.lastAt ?? 0))
      .slice(0, 100);
    // Decorate with linked X handles (skipping anyone who hid their tag) — best-effort, never
    // blocks the board. Only the top 100 are looked up, so this is a tiny pass over the links.
    if (xlinks) {
      const byWallet = new Map(xlinks.list().map((l) => [l.wallet.toLowerCase(), l]));
      for (const e of leaderboard) {
        const l = byWallet.get(e.user.toLowerCase());
        if (l && !l.hidden) e.handle = l.handle;
      }
    }
    return { status: 200, body: { leaderboard }, headers: { "cache-control": "public, max-age=30" } };
  }
  if (method === "GET" && path === "/member-listings") {
    // Live member resales (public) — the marketplace's SCALPERS tab.
    return { status: 200, body: { listings: worker.memberListings() } };
  }
  if (method === "POST" && path === "/wrap-permit") {
    // The operator attestation TradableMirror.wrap requires. The worker refuses to sign when
    // the card has a live Collector Crypt listing — that refusal is the only thing stopping a
    // holder from listing the PHYSICAL card and selling a tradable twin of it at the same time.
    // Unsigned on purpose: the permit grants nothing on its own (wrap still checks mirror
    // ownership) and is bound to one wallet, one tokenId and one nonce.
    const b = body as { user?: string; mirrorTokenId?: string };
    if (!b?.user || !b.mirrorTokenId) return { status: 400, body: { error: "missing fields" } };
    try {
      const p = await worker.signWrapPermit({ user: b.user, mirrorTokenId: b.mirrorTokenId });
      return { status: 200, body: { ok: true, ...p } };
    } catch (e) {
      return { status: 409, body: { error: e instanceof Error ? e.message : String(e) } };
    }
  }
  if (method === "POST" && path === "/list") {
    const b = body as { user?: string; mirrorTokenId?: string; cardMint?: string; priceUsd?: number; ts?: number; sig?: string };
    if (!b?.user || !b.mirrorTokenId || !b.cardMint || !b.priceUsd) return { status: 400, body: { error: "missing fields" } };
    // Wallet-signature auth (gasless): proves the request comes from the mirror's owner —
    // otherwise anyone could list someone else's card at $1 and snipe it. Template must
    // byte-match SOLANA/lib/rip-live.ts listMessage().
    const authL = await verifySig(b.user, `SCALPERS: list ${b.cardMint} for ${b.priceUsd} USDC ts ${b.ts}`, b.ts, b.sig);
    if (authL) return { status: 401, body: { error: authL } };
    try {
      const r = await worker.listCardForUser({ user: b.user, mirrorTokenId: b.mirrorTokenId, cardMint: b.cardMint, priceUsd: b.priceUsd });
      return { status: 200, body: { listed: true, txSig: r.txSig } };
    } catch (e) {
      // LIST_ONCHAIN_REQUIRED is a HANDSHAKE, not a failure: the mirror has to be frozen with
      // the holder's own MirrorCard.listOnCC transaction before we will post the card to
      // Collector Crypt, otherwise it could be listed and WRAPPED at the same time (see
      // worker.listCardForUser). Forward `code` + `need` so the client can prompt the wallet
      // with the exact arguments and retry, instead of showing a dead-end error string.
      const meta = e as { code?: string; need?: Record<string, string> };
      const error = e instanceof Error ? e.message : String(e);
      if (meta?.code === "LIST_ONCHAIN_REQUIRED") {
        return { status: 409, body: { error, code: meta.code, need: meta.need } };
      }
      return { status: 409, body: { error } };
    }
  }
  if (method === "POST" && path === "/delist") {
    const b = body as { user?: string; cardMint?: string; ts?: number; sig?: string };
    if (!b?.user || !b.cardMint) return { status: 400, body: { error: "missing fields" } };
    const authD = await verifySig(b.user, `SCALPERS: delist ${b.cardMint} ts ${b.ts}`, b.ts, b.sig);
    if (authD) return { status: 401, body: { error: authD } };
    try {
      const r = await worker.delistCardForUser({ user: b.user, cardMint: b.cardMint });
      // The CC listing is down (that leg is ours). `needsCancelCC` says the mirror is still
      // frozen in ListedCC and only the holder can thaw it — the client prompts
      // MirrorCard.cancelCC(mirrorTokenId). Skipping it strands the card frozen, not exposed.
      return { status: 200, body: { delisted: true, txSig: r.txSig, mirrorTokenId: r.mirrorTokenId, needsCancelCC: r.needsCancelCC } };
    } catch (e) {
      return { status: 409, body: { error: e instanceof Error ? e.message : String(e) } };
    }
  }
  if (method === "GET" && path === "/offers") {
    return { status: 200, body: { offers: offers?.current() ?? [] } };
  }
  if (method === "GET" && (path === "/grail" || path.startsWith("/grail/"))) {
    // Grail Break round snapshot (public on-chain reads): /grail = latest round,
    // /grail/<n> = a specific one. 404 when the game isn't deployed/configured yet.
    if (!grail) return { status: 404, body: { error: "grail not configured" } };
    const idPart = path.startsWith("/grail/") ? path.slice("/grail/".length) : "";
    if (idPart && !/^\d+$/.test(idPart)) return { status: 400, body: { error: "invalid game id" } };
    try {
      const snap = await grail.snapshot(idPart ? Number(idPart) : undefined);
      return { status: 200, body: snap, headers: { "cache-control": "public, max-age=5" } };
    } catch {
      // RPC blip — tell pollers to come back, don't cache the failure.
      return { status: 503, body: { error: "grail temporarily unavailable" }, headers: { "retry-after": "30", "cache-control": "no-store" } };
    }
  }
  if (method === "GET" && path.startsWith("/hyperpack/entries/")) {
    // A player's HYPER PACK tickets (public on-chain reads), newest first.
    if (!hyper) return { status: 404, body: { error: "hyperpack not configured" } };
    const user = decodeURIComponent(path.slice("/hyperpack/entries/".length));
    if (!/^0x[0-9a-fA-F]{40}$/.test(user)) return { status: 400, body: { error: "invalid user address" } };
    try {
      return { status: 200, body: { entries: await hyper.entriesFor(user) }, headers: { "cache-control": "no-store" } };
    } catch {
      return { status: 503, body: { error: "hyperpack temporarily unavailable" }, headers: { "retry-after": "15", "cache-control": "no-store" } };
    }
  }
  if (method === "GET" && path === "/hyperpack") {
    // HYPER PACK game snapshot (tiers + posted odds + pool solvency + recent wins).
    if (!hyper) return { status: 404, body: { error: "hyperpack not configured" } };
    try {
      const snap = await hyper.snapshot();
      return { status: 200, body: snap, headers: { "cache-control": "public, max-age=5" } };
    } catch {
      return { status: 503, body: { error: "hyperpack temporarily unavailable" }, headers: { "retry-after": "30", "cache-control": "no-store" } };
    }
  }
  if (method === "GET" && path.startsWith("/slabz/tickets/")) {
    // A player's SLABZ scratch tickets (public on-chain reads), newest first.
    if (!slabz) return { status: 404, body: { error: "slabz not configured" } };
    const user = decodeURIComponent(path.slice("/slabz/tickets/".length));
    if (!/^0x[0-9a-fA-F]{40}$/.test(user)) return { status: 400, body: { error: "invalid user address" } };
    try {
      return { status: 200, body: { tickets: await slabz.ticketsFor(user) }, headers: { "cache-control": "no-store" } };
    } catch {
      return { status: 503, body: { error: "slabz temporarily unavailable" }, headers: { "retry-after": "15", "cache-control": "no-store" } };
    }
  }
  if (method === "GET" && path === "/slabz") {
    // SLABZ scratch snapshot (the current prize card + posted odds + rack depth + recent wins).
    if (!slabz) return { status: 404, body: { error: "slabz not configured" } };
    try {
      const snap = await slabz.snapshot();
      return { status: 200, body: snap, headers: { "cache-control": "public, max-age=5" } };
    } catch {
      return { status: 503, body: { error: "slabz temporarily unavailable" }, headers: { "retry-after": "30", "cache-control": "no-store" } };
    }
  }
  if (method === "POST" && path === "/xbot/link") {
    // Link an X account to a wallet (the X-bot's identity map). Two proofs are required:
    //  - the Next.js app's shared secret (XBOT_LINK_SECRET) — only OUR server, which just
    //    verified the X login via OAuth, can claim "this xUserId owns @handle";
    //  - the wallet's EIP-191 signature — only the wallet owner can attach their address.
    if (!xlinks) return { status: 404, body: { error: "xbot not configured" } };
    const b = (body ?? {}) as { secret?: string; wallet?: string; xUserId?: string; handle?: string; ts?: number; sig?: string };
    const expectedX = process.env.XBOT_LINK_SECRET;
    if (!expectedX || b.secret !== expectedX) return { status: 401, body: { error: "unauthorized" } };
    if (!b.wallet || !b.xUserId || !b.handle) return { status: 400, body: { error: "missing fields" } };
    const authX = await verifySig(b.wallet, xLinkMessage(b.handle, b.wallet, b.ts ?? 0), b.ts, b.sig);
    if (authX) return { status: 401, body: { error: authX } };
    const l = xlinks.link({ xUserId: b.xUserId, handle: b.handle, wallet: b.wallet as `0x${string}` });
    return { status: 200, body: { linked: true, handle: l.handle } };
  }
  if (method === "POST" && path === "/xbot/unlink") {
    // Unlink is wallet-signature-only (no secret): the wallet owner may always cut the cord.
    if (!xlinks) return { status: 404, body: { error: "xbot not configured" } };
    const b = (body ?? {}) as { wallet?: string; ts?: number; sig?: string };
    if (!b.wallet) return { status: 400, body: { error: "missing fields" } };
    const authU = await verifySig(b.wallet, xUnlinkMessage(b.wallet, b.ts ?? 0), b.ts, b.sig);
    if (authU) return { status: 401, body: { error: authU } };
    return { status: 200, body: { unlinked: xlinks.unlink(b.wallet) } };
  }
  if (method === "POST" && path === "/xbot/tag-visibility") {
    // Show/hide the wallet's X tag on the public leaderboard. Wallet-signature gated (only the
    // owner controls their own visibility) — same gasless EIP-191 pattern as link/unlink.
    if (!xlinks) return { status: 404, body: { error: "xbot not configured" } };
    const b = (body ?? {}) as { wallet?: string; hidden?: boolean; ts?: number; sig?: string };
    if (!b.wallet || typeof b.hidden !== "boolean") return { status: 400, body: { error: "missing fields" } };
    const authV = await verifySig(b.wallet, xTagVisibilityMessage(b.hidden, b.wallet, b.ts ?? 0), b.ts, b.sig);
    if (authV) return { status: 401, body: { error: authV } };
    return { status: 200, body: { updated: xlinks.setHidden(b.wallet, b.hidden), hidden: b.hidden } };
  }
  if (method === "GET" && path.startsWith("/xbot/link/")) {
    // Public link status for a wallet — the /link page + first-connect popup read this.
    if (!xlinks) return { status: 404, body: { error: "xbot not configured" } };
    const user = decodeURIComponent(path.slice("/xbot/link/".length));
    if (!/^0x[0-9a-fA-F]{40}$/.test(user)) return { status: 400, body: { error: "invalid user address" } };
    const link = xlinks.byWallet(user);
    return { status: 200, body: link ? { linked: true, handle: link.handle, hidden: !!link.hidden } : { linked: false }, headers: { "cache-control": "no-store" } };
  }
  // ---- USER-OWNED REFERRAL GACHAS ----
  if (method === "GET" && path.startsWith("/referral-by-wallet/")) {
    // Does this wallet already have a referral link? (the create flow shows "you already have one").
    const wallet = decodeURIComponent(path.slice("/referral-by-wallet/".length));
    if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) return { status: 400, body: { error: "invalid wallet" } };
    const r = referralByWallet(wallet);
    return { status: 200, body: r ? { handle: r.handle, wallet: r.wallet, xHandle: r.xHandle ?? null } : { handle: null }, headers: { "cache-control": "no-store", "access-control-allow-origin": "*" } };
  }
  if (method === "GET" && path.startsWith("/referral/")) {
    // Resolve a referral handle -> its payout wallet. Public: the gacha page reads this to attribute an
    // opened pack (?ref=handle), and the rip path routes the 1% to this wallet.
    const handle = decodeURIComponent(path.slice("/referral/".length));
    const r = resolveReferral(handle);
    return r
      ? { status: 200, body: { handle: r.handle, wallet: r.wallet, xHandle: r.xHandle ?? null }, headers: { "cache-control": "public, max-age=30", "access-control-allow-origin": "*" } }
      : { status: 404, body: { found: false }, headers: { "cache-control": "no-store", "access-control-allow-origin": "*" } };
  }
  if (method === "POST" && path === "/referral") {
    // Create/re-save a referral gacha. Wallet path posts {handle, wallet}; the X path resolves the
    // creator's X-linked wallet first (via /xbot/link) then posts {handle, wallet, xHandle}.
    const b = (body ?? {}) as { handle?: string; wallet?: string; xHandle?: string };
    if (!b.handle || !b.wallet) return { status: 400, body: { error: "handle and wallet are required" } };
    const res = createReferral({ handle: b.handle, wallet: b.wallet, xHandle: b.xHandle });
    return res.ok
      ? { status: 200, body: { ok: true, referral: res.referral }, headers: { "access-control-allow-origin": "*" } }
      : { status: 409, body: { ok: false, error: res.error }, headers: { "access-control-allow-origin": "*" } };
  }
  if (method === "GET" && path.startsWith("/meta/")) {
    // ERC-721 tokenURI target: MirrorCard baseURI points here, so explorers/wallets render
    // the real card behind each mirror. Public + cacheable (metadata is immutable post-mint).
    const tokenId = decodeURIComponent(path.slice("/meta/".length));
    if (!/^\d+$/.test(tokenId)) return { status: 400, body: { error: "invalid token id" } };
    try {
      const meta = await worker.mirrorMeta(tokenId);
      return meta
        ? { status: 200, body: meta, headers: { "cache-control": "public, max-age=86400", "access-control-allow-origin": "*" } }
        : { status: 404, body: { error: "unknown token" }, headers: { "cache-control": "no-store" } };
    } catch {
      // Transient lookup failure (RPC blip / mid-redeploy) — 503 so indexers RETRY instead of
      // caching a 404 as "permanently no metadata".
      return { status: 503, body: { error: "metadata temporarily unavailable" }, headers: { "retry-after": "120", "cache-control": "no-store" } };
    }
  }
  if (method === "GET" && path.startsWith("/card/")) {
    // Full CC card metadata by Solana mint — the real back + attributes (grade/set/year). The Card
    // Details modal hydrates thin feeds (giveaway wins, recent pulls) from this. Public + cacheable
    // (immutable post-mint).
    const mint = decodeURIComponent(path.slice("/card/".length));
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) return { status: 400, body: { error: "invalid mint" } };
    try {
      const card = await worker.cardByMint(mint);
      return card
        ? { status: 200, body: card, headers: { "cache-control": "public, max-age=86400", "access-control-allow-origin": "*" } }
        : { status: 404, body: { error: "unknown mint" }, headers: { "cache-control": "no-store" } };
    } catch {
      // RPC unset/blip — 503 so the client retries or falls back to name-parse rather than caching empty.
      return { status: 503, body: { error: "card metadata temporarily unavailable" }, headers: { "retry-after": "120", "cache-control": "no-store" } };
    }
  }
  if (method === "GET" && path.startsWith("/card-by-token/")) {
    // Normalized card for a mirror TOKEN ID — the shape an integrating machine (e.g. the RWA
    // acquisition machine) reads to display/price a deposited or won mirror: mint, real grade/set/
    // year, image, insured value, plus live on-chain state + owner. Short cache (state changes on
    // transfer). Public + CORS (a machine frontend may call this cross-origin).
    const tokenId = decodeURIComponent(path.slice("/card-by-token/".length));
    if (!/^\d+$/.test(tokenId)) return { status: 400, body: { error: "invalid token id" } };
    try {
      const card = await worker.cardByToken(tokenId);
      return card
        ? { status: 200, body: card, headers: { "cache-control": "public, max-age=30", "access-control-allow-origin": "*" } }
        : { status: 404, body: { error: "unknown token" }, headers: { "cache-control": "no-store" } };
    } catch {
      return { status: 503, body: { error: "card lookup temporarily unavailable" }, headers: { "retry-after": "120", "cache-control": "no-store" } };
    }
  }
  if (method === "GET" && path.startsWith("/value/")) {
    // Live USD value for a mirror TOKEN ID: CC insured value + the live buyback quote (what it
    // actually cashes out for now). An integrating machine prices prizes / cash-outs off this.
    const tokenId = decodeURIComponent(path.slice("/value/".length));
    if (!/^\d+$/.test(tokenId)) return { status: 400, body: { error: "invalid token id" } };
    try {
      const v = await worker.valueByToken(tokenId);
      return v
        ? { status: 200, body: v, headers: { "cache-control": "public, max-age=15", "access-control-allow-origin": "*" } }
        : { status: 404, body: { error: "unknown token" }, headers: { "cache-control": "no-store" } };
    } catch {
      return { status: 503, body: { error: "value lookup temporarily unavailable" }, headers: { "retry-after": "60", "cache-control": "no-store" } };
    }
  }
  if (method === "GET" && path.startsWith("/rips/")) {
    // A user's terminal rips + sells — the durable inventory + activity source.
    const user = decodeURIComponent(path.slice("/rips/".length));
    if (!/^0x[0-9a-fA-F]{40}$/.test(user)) return { status: 400, body: { error: "invalid user address" } };
    const [rips, sells] = await Promise.all([worker.ripsForUser(user), worker.sellsForUser(user)]);
    return { status: 200, body: { rips, sells } };
  }
  if (method === "GET" && path.startsWith("/rip/")) {
    const id = decodeURIComponent(path.slice("/rip/".length));
    if (!id) return { status: 400, body: { error: "missing rip id" } };
    const s = await worker.ripStatus(id);
    return { status: s.found ? 200 : 404, body: s };
  }
  if (method === "POST" && path === "/rip") {
    const input = body as RipInput & { payFletcher?: { swapTxHash?: string } };
    if (!input || typeof input.id !== "string") return { status: 400, body: { error: "missing/invalid RipInput.id" } };
    // NEVER trust the lane marker from the wire — the server sets fletcherSwapTx only after it
    // verifies the swap proof below. A client can't self-declare a margin-waived rip.
    delete (input as Record<string, unknown>).fletcherSwapTx;
    // EXISTS-GUARD (load-bearing): Engine.start unconditionally overwrites a saga back to
    // await_deposit with a rebuilt ctx — a routine client network-retry of this POST landing
    // after the deposit confirmed would reset a LIVE saga mid-sweep/bridge. A re-POST of an id
    // we already know is simply acknowledged; the original saga keeps running untouched.
    if (await worker.engines?.ripStore?.load(input.id)) {
      return { status: 202, body: { started: "rip", id: input.id, existing: true } };
    }
    if (input.payFletcher !== undefined) {
      // $FLETCHER LANE: the buyer sold $FLETCHER (in their own wallet, via the router) to fund
      // this deposit — prove it with the swap tx and the pack margin is waived. The proof
      // REPLACES enforcePackMargin; an invalid proof is a 400, never a silent fall-through to
      // a margin-free USDG rip.
      if (!fletcherLaneOn()) return { status: 400, body: { error: "the $FLETCHER lane is not live" } };
      const swapTxHash = input.payFletcher?.swapTxHash;
      if (typeof swapTxHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(swapTxHash)) {
        return { status: 400, body: { error: "payFletcher.swapTxHash required (0x + 64 hex)" } };
      }
      if (input.listing || input.gift || input.referrer) {
        return { status: 400, body: { error: "$FLETCHER pays for plain gacha rips only (no listings, gifts, or referral rips)" } };
      }
      if (!input.machineSlug) return { status: 400, body: { error: "missing machineSlug" } };
      const userBase = input.user?.base;
      if (typeof userBase !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(userBase)) {
        return { status: 400, body: { error: "missing/invalid user.base" } };
      }
      let paid: bigint, cost: bigint;
      try {
        paid = BigInt(String(input.pricePaidUsdc));
        cost = BigInt(String(input.gachaCostUsdc));
      } catch {
        return { status: 400, body: { error: "pricePaidUsdc/gachaCostUsdc must be integer USDG base units" } };
      }
      if (paid <= 0n || cost <= 0n || paid < cost) {
        return { status: 400, body: { error: "pricePaidUsdc must cover gachaCostUsdc" } };
      }
      const proofErr = await worker.verifyFletcherRip(swapTxHash, userBase, paid, input.id);
      if (proofErr) return { status: 400, body: { error: proofErr } };
      // Mark the saga margin-waived; the single-use swap claim happens when its deposit confirms.
      input.fletcherSwapTx = swapTxHash;
      await worker.startRip(input);
      return { status: 202, body: { started: "rip", id: input.id, lane: "fletcher" } };
    }
    // MARGIN ENFORCEMENT (env-gated so the frontend can deploy its side first): a gacha-pack
    // rip arriving through this external door must carry the FLETCHER margin — pricePaid at
    // least gachaCost + margin(slug). Listing buys have no machineSlug pricing and internal
    // flows (giveaway/hyperpack/raffle/xbot/acp/battles) never enter here.
    const marginErr = enforcePackMargin(input.machineSlug, input.pricePaidUsdc, input.gachaCostUsdc, Boolean(input.listing));
    if (marginErr) return { status: 400, body: { error: marginErr } };
    await worker.startRip(input);
    return { status: 202, body: { started: "rip", id: input.id } };
  }
  // ---- GIFT packs (pay now, friend opens later via a claim link) ----
  if (method === "POST" && path === "/gift/create") {
    // Start a gift (same shape as a rip, but it parks until opened). Returns a bearer claim token
    // for the share link; the frontend then deposits tagged with input.id.
    const g = (body ?? {}) as { id?: string; payer?: string; machineSlug?: string; pricePaidUsdc?: string; gachaCostUsdc?: string; vaultRecipient?: string; name?: string; image?: string; boundWallet?: string; boundXHandle?: string };
    if (!g.id || !g.payer || !/^0x[0-9a-fA-F]{40}$/.test(g.payer) || !g.machineSlug || !g.pricePaidUsdc || !g.gachaCostUsdc || !g.vaultRecipient) {
      return { status: 400, body: { error: "missing fields (id, payer, machineSlug, pricePaidUsdc, gachaCostUsdc, vaultRecipient)" } };
    }
    // gifts are pack purchases too — same margin rule as /rip
    const giftMarginErr = enforcePackMargin(g.machineSlug, g.pricePaidUsdc, g.gachaCostUsdc, false);
    if (giftMarginErr) return { status: 400, body: { error: giftMarginErr } };
    return { status: 200, body: await worker.createGift({ id: g.id, payer: g.payer, machineSlug: g.machineSlug, pricePaidUsdc: g.pricePaidUsdc, gachaCostUsdc: g.gachaCostUsdc, vaultRecipient: g.vaultRecipient, name: g.name, image: g.image, boundWallet: g.boundWallet, boundXHandle: g.boundXHandle }) };
  }
  if (method === "POST" && path === "/gift/claim") {
    const c = (body ?? {}) as { token?: string; wallet?: string };
    if (!c.token || !c.wallet || !/^0x[0-9a-fA-F]{40}$/.test(c.wallet)) return { status: 400, body: { error: "missing token or wallet" } };
    // X-binding check uses the SERVER-VERIFIED linked handle for this wallet (never client input).
    const xHandle = xlinks?.byWallet(c.wallet)?.handle;
    return { status: 200, body: worker.claimGift({ token: c.token, wallet: c.wallet, xHandle }) };
  }
  if (method === "POST" && path === "/gift/open") {
    const o = (body ?? {}) as { token?: string; recipient?: string };
    if (!o.token || !o.recipient || !/^0x[0-9a-fA-F]{40}$/.test(o.recipient)) return { status: 400, body: { error: "missing token or recipient" } };
    const xHandle = xlinks?.byWallet(o.recipient)?.handle;
    return { status: 200, body: await worker.openGift({ token: o.token, recipient: o.recipient, xHandle }) };
  }
  if (method === "GET" && path.startsWith("/gifts/")) {
    const wallet = decodeURIComponent(path.slice("/gifts/".length));
    if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) return { status: 400, body: { error: "invalid wallet address" } };
    return { status: 200, body: { gifts: worker.giftsForUser(wallet) } };
  }
  if (method === "GET" && path.startsWith("/gift/")) {
    const token = decodeURIComponent(path.slice("/gift/".length));
    if (!token) return { status: 400, body: { error: "missing token" } };
    const g = await worker.giftByToken(token);
    return { status: g.found ? 200 : 404, body: g };
  }
  if (method === "GET" && path.startsWith("/sell-quote/")) {
    // CC's LIVE buyback quote for a custodied card — the frontend must sell at exactly this.
    const mint = decodeURIComponent(path.slice("/sell-quote/".length));
    if (!mint) return { status: 400, body: { error: "missing mint" } };
    return { status: 200, body: await worker.sellQuote(mint) };
  }
  if (method === "GET" && path.startsWith("/sell/")) {
    const id = decodeURIComponent(path.slice("/sell/".length));
    if (!id) return { status: 400, body: { error: "missing sell id" } };
    const s = await worker.sellStatus(id);
    return { status: s.found ? 200 : 404, body: s };
  }
  if (method === "POST" && path === "/member-buy") {
    // Buy a member's resale (Base-only settlement). The on-chain deposit (tagged with this
    // saga id) is the buyer's authorization; all settleability checks run before any deposit.
    const input = body as MemberBuyInput;
    if (!input || typeof input.id !== "string" || !input.cardMint || !input.mirrorTokenId || !input.priceUsdc) {
      return { status: 400, body: { error: "missing/invalid MemberBuyInput" } };
    }
    try {
      await worker.startMemberBuy(input);
      return { status: 202, body: { started: "member-buy", id: input.id } };
    } catch (e) {
      return { status: 409, body: { error: e instanceof Error ? e.message : String(e) } };
    }
  }
  if (method === "GET" && path.startsWith("/member-buy/")) {
    const id = decodeURIComponent(path.slice("/member-buy/".length));
    const s = await worker.memberBuyStatus(id);
    return { status: s.found ? 200 : 404, body: s };
  }
  if (method === "GET" && path.startsWith("/listings/")) {
    const user = decodeURIComponent(path.slice("/listings/".length));
    if (!/^0x[0-9a-fA-F]{40}$/.test(user)) return { status: 400, body: { error: "invalid user address" } };
    return { status: 200, body: { listings: worker.listingsForUser(user) } };
  }
  if (method === "POST" && path === "/offer") {
    // Start an offer saga. No signature needed — the on-chain deposit (tagged with this saga
    // id) IS the user's authorization, exactly like a rip.
    const input = body as OfferInput;
    if (!input || typeof input.id !== "string" || !input.cardMint || !input.ccCardId || !input.priceUsd || !input.offerUsdc) {
      return { status: 400, body: { error: "missing/invalid OfferInput" } };
    }
    try {
      await worker.startOffer(input);
      return { status: 202, body: { started: "offer", id: input.id } };
    } catch (e) {
      return { status: 409, body: { error: e instanceof Error ? e.message : String(e) } };
    }
  }
  if (method === "POST" && path === "/offer-cancel") {
    // Cancelling RELEASES escrowed funds back to the bidder — signature-gated.
    const b = body as { user?: string; id?: string; cardMint?: string; ts?: number; sig?: string };
    if (!b?.user || !b.id || !b.cardMint) return { status: 400, body: { error: "missing fields" } };
    const authO = await verifySig(b.user, `SCALPERS: cancel-offer ${b.cardMint} saga ${b.id} ts ${b.ts}`, b.ts, b.sig);
    if (authO) return { status: 401, body: { error: authO } };
    try {
      await worker.requestOfferCancel({ user: b.user, id: b.id });
      return { status: 202, body: { cancelling: true } };
    } catch (e) {
      return { status: 409, body: { error: e instanceof Error ? e.message : String(e) } };
    }
  }
  if (method === "GET" && path.startsWith("/offer/")) {
    const id = decodeURIComponent(path.slice("/offer/".length));
    const s = await worker.offerStatus(id);
    return { status: s.found ? 200 : 404, body: s };
  }
  if (method === "GET" && path.startsWith("/offers-mine/")) {
    const user = decodeURIComponent(path.slice("/offers-mine/".length));
    if (!/^0x[0-9a-fA-F]{40}$/.test(user)) return { status: 400, body: { error: "invalid user address" } };
    return { status: 200, body: { offers: worker.offersForUser(user) } };
  }
  if (method === "POST" && path === "/sell") {
    const input = body as SellInput & { ts?: number; sig?: string };
    if (!input || typeof input.id !== "string") return { status: 400, body: { error: "missing/invalid SellInput.id" } };
    // Signature auth (gasless; saga id in the message kills replays) + worker-side ownership
    // check. Template must byte-match SOLANA/lib/rip-live.ts sellMessage().
    const authS = await verifySig(input.user?.base, `SCALPERS: sell ${input.cardMint} saga ${input.id} ts ${input.ts}`, input.ts, input.sig);
    if (authS) return { status: 401, body: { error: authS } };
    await worker.startSell(input);
    return { status: 202, body: { started: "sell", id: input.id } };
  }
  return { status: 404, body: { error: "not found" } };
}

/** EIP-191 auth check for user-initiated money actions. Returns an error string (or null when
 *  valid): the signer must be `user` and `ts` within ±10 minutes (limits replay; the sell
 *  message also pins the saga id, making its replay a no-op). */
/** Validate + cap a shipping address. Server-side because the client is never the authority —
 *  same reasoning as createTicket()'s length limits, but these strings become a real parcel
 *  label AND land in a durable store, so an unbounded field is both a storage and a print
 *  problem. Caps are generous enough for real international addresses. */
function sanitizeShip(raw: unknown): { value: RedemptionShip } | { error: string } {
  const s = (raw ?? {}) as Record<string, unknown>;
  const str = (k: string, max: number): string => String(s[k] ?? "").trim().slice(0, max);

  const value: RedemptionShip = {
    fullName: str("fullName", 120),
    country: str("country", 60),
    streetAddress: str("streetAddress", 200),
    city: str("city", 80),
    state: str("state", 80),
    apartment: str("apartment", 80) || undefined,
    zip: str("zip", 20) || undefined,
    phone: str("phone", 40) || undefined,
    email: str("email", 200) || undefined,
  };

  // CC's /shipping-address/create requires exactly these five.
  for (const k of ["fullName", "country", "streetAddress", "city", "state"] as const) {
    if (!value[k]) return { error: `missing ${k}` };
  }
  if (value.fullName.length < 2) return { error: "fullName looks too short" };
  if (value.streetAddress.length < 4) return { error: "streetAddress looks too short" };
  if (value.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.email)) return { error: "invalid email" };
  return { value };
}

async function verifySig(user: string | undefined, message: string, ts?: number, sig?: string): Promise<string | null> {
  if (!user || !ts || !sig) return "missing signature — sign the request in your wallet";
  if (Math.abs(Date.now() - ts) > 10 * 60_000) return "signature expired — try again";
  try {
    const { verifyMessage } = await import("ethers");
    const signer = verifyMessage(message, sig);
    return signer.toLowerCase() === user.toLowerCase() ? null : "signature does not match the wallet";
  } catch {
    return "invalid signature";
  }
}

/** Thrown by readJsonBody when a request body exceeds its cap — mapped to HTTP 413. */
class BodyTooLargeError extends Error {}

// Body caps: every route is small JSON except /profile-media, whose base64 banner legitimately
// runs to ~5.8MB (4MB decoded * 4/3 + envelope — profiles.ts re-checks the decoded size). The
// /ws path already capped at 1024; without THIS cap any unauthenticated POST (e.g. /support,
// /post) could buffer an arbitrarily large body into memory before the first handler ran.
const BODY_CAP_DEFAULT = 256 * 1024;
const BODY_CAP_MEDIA = 8 * 1024 * 1024;

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  if (req.method === "GET" || req.method === "HEAD") return undefined;
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) throw new BodyTooLargeError(`body exceeds ${maxBytes} bytes`);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    total += (c as Buffer).length;
    if (total > maxBytes) throw new BodyTooLargeError(`body exceeds ${maxBytes} bytes`); // breaking the loop destroys the stream
    chunks.push(c as Buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return undefined;
  return JSON.parse(raw);
}

export function createHandler(worker: Worker, log: (m: string) => void = () => {}, offers?: OffersProvider, grail?: GrailProvider, hyper?: HyperProvider, slabz?: SlabzProvider, xlinks?: XLinkStore, giveaway?: GiveawayProvider, acp?: AcpProvider, profiles?: ProfileStore, stakeRaffle?: StakeRaffleProvider, posts?: PostStore, follows?: FollowStore, notifs?: NotificationStore, palsArt?: PalsArtProvider) {
  // CORS: a request Origin is allowed if it's in the explicit CORS_ORIGIN list ("*" or a
  // comma-separated list) OR it matches a built-in pattern — any FLETCHER domain/subdomain,
  // any *.onrender.com preview, or localhost. This means NEW custom domains "just work" with
  // no env edit / redeploy. We echo the caller's Origin back when allowed.
  const allow = (process.env.CORS_ORIGIN || "").split(",").map((s) => s.trim()).filter(Boolean);
  const PATTERNS = [
    /^https?:\/\/localhost(:\d+)?$/i,
    /^https?:\/\/127\.0\.0\.1(:\d+)?$/i,
    /^https:\/\/([a-z0-9-]+\.)*fletcher\.cards$/i,
    /^https:\/\/([a-z0-9-]+\.)*onrender\.com$/i,
  ];
  const allowed = (origin?: string): boolean =>
    !!origin && (allow.includes("*") || allow.includes(origin) || PATTERNS.some((re) => re.test(origin)));
  const corsFor = (origin?: string): Record<string, string> => ({
    "access-control-allow-origin": allow.includes("*") ? "*" : allowed(origin) ? (origin as string) : allow[0] ?? "null",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "content-type",
    vary: "Origin",
  });
  return (req: IncomingMessage, res: ServerResponse): void => {
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    const search = (req.url ?? "").split("?")[1] ?? "";
    const cors = corsFor(req.headers.origin);
    void (async () => {
      if (req.method === "OPTIONS") {
        res.writeHead(204, cors);
        res.end();
        return;
      }
      let result: RouteResult;
      try {
        const body = await readJsonBody(req, path === "/profile-media" ? BODY_CAP_MEDIA : BODY_CAP_DEFAULT);
        result = await route(worker, req.method ?? "GET", path, body, offers, grail, hyper, slabz, xlinks, giveaway, acp, profiles, stakeRaffle, search, posts, follows, notifs, palsArt);
      } catch (e) {
        log(`request error ${req.method} ${path}: ${String(e)}`);
        result = { status: e instanceof BodyTooLargeError ? 413 : e instanceof SyntaxError ? 400 : 500, body: { error: String(e) } };
      }
      // Route-level headers (cache-control, retry-after, public CORS for /meta) come LAST so
      // they can override the default CORS where the route deliberately serves everyone.
      const ct = result.headers?.["content-type"];
      res.writeHead(result.status, { "content-type": "application/json", ...cors, ...result.headers });
      // A route that sets its own non-JSON content-type and returns a string body (e.g. /agents.md
      // markdown) is sent raw; everything else is JSON-serialized as before.
      res.end(typeof result.body === "string" && ct && ct !== "application/json" ? result.body : JSON.stringify(result.body));
    })();
  };
}

/** Run a background tick (treasury rebalance + settlement cranks) on an interval. */
export function startTicker(
  manager: { tick: () => Promise<unknown> },
  ms: number,
  log: (m: string) => void = () => {}
): () => void {
  let running = false;
  const id = setInterval(() => {
    if (running) return; // never overlap ticks
    running = true;
    manager
      .tick()
      .catch((e) => log(`tick error: ${String(e)}`))
      .finally(() => {
        running = false;
      });
  }, ms);
  return () => clearInterval(id);
}

export type ServeOpts = {
  worker: Worker;
  port: number;
  manager?: { tick: () => Promise<unknown> };
  /** Bid-watcher — started on boot; its snapshot is served at GET /offers. */
  offers?: OffersProvider & { start?: () => void; stop?: () => void };
  /** Grail Break reader — served at GET /grail (+ /grail/<id>). */
  grail?: GrailProvider;
  /** HYPER PACK reader — served at GET /hyperpack (+ /hyperpack/entries/<addr>). */
  hyper?: HyperProvider;
  /** SLABZ scratch reader — served at GET /slabz (+ /slabz/tickets/<addr>). */
  slabz?: SlabzProvider;
  /** X-bot link store — serves /xbot/link (+ /xbot/unlink, /xbot/link/<addr>). */
  xlinks?: XLinkStore;
  /** Holder-giveaway history — served at GET /giveaways. */
  giveaway?: GiveawayProvider;
  /** ACP (Virtuals) rip fulfillment — POST /acp/fulfill + /acp/status (token-gated). */
  acp?: AcpProvider;
  /** Stake-raffle engine — served at GET /stake-raffle (+ POST /admin/stake-raffle-now). */
  stakeRaffle?: StakeRaffleProvider;
  profiles?: ProfileStore;
  /** Community posts store — the social feed (GET /feed, /posts/:wallet, /post/:id; POST /post, /post/like). */
  posts?: PostStore;
  /** Follow graph (POST /follow, /unfollow; GET /follow-status). */
  follows?: FollowStore;
  /** Per-user notifications inbox (GET /notifications; POST /notifications/read). */
  notifs?: NotificationStore;
  /** Reveal-on-mint art gate — GET /pals/art?ids=… (see src/pals-art.ts). */
  palsArt?: PalsArtProvider;
  tickMs?: number;
  fromBlock?: number;
  log?: (m: string) => void;
};

/** Boot the worker (resume + watch), start the HTTP server + the background tick, and wire
 *  graceful shutdown. Returns a stop() for tests / clean exit. */
export async function startServer(opts: ServeOpts): Promise<{ server: Server; stop: () => Promise<void> }> {
  const log = opts.log ?? (() => {});
  // LISTEN FIRST, resume after. worker.start() replays in-flight sagas, and a resumed rip can
  // legitimately block for minutes (e.g. waiting on a bridge fill). If that ran before listen(),
  // the host never bound its port and Render's port scan killed the deploy (seen live 2026-07-11).
  // Handlers only read stores, so serving during resume is safe.
  const server = createServer(createHandler(opts.worker, log, opts.offers, opts.grail, opts.hyper, opts.slabz, opts.xlinks, opts.giveaway, opts.acp, opts.profiles, opts.stakeRaffle, opts.posts, opts.follows, opts.notifs, opts.palsArt));
  await new Promise<void>((resolve) => server.listen(opts.port, resolve));
  log(`worker host listening on :${opts.port}`);

  // ---- REALTIME FEED (/ws): push chat messages + new pack pulls the instant they land.
  // Read-only fan-out — clients never send anything we act on. Polling stays as fallback.
  type LiveSocket = WebSocket & { isAlive?: boolean };
  const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 1024 });
  const broadcast = (obj: unknown) => {
    const s = JSON.stringify(obj);
    for (const c of wss.clients) if (c.readyState === WebSocket.OPEN) c.send(s);
  };
  wss.on("connection", (sock: LiveSocket) => {
    if (wss.clients.size > 500) {
      sock.close(); // abuse cap — the site never needs this many from real users
      return;
    }
    sock.isAlive = true;
    sock.on("pong", () => {
      sock.isAlive = true;
    });
    sock.on("error", () => {});
  });
  wss.on("error", (e) => log(`ws feed error: ${String(e).slice(0, 100)}`));
  const wsHeartbeat = setInterval(() => {
    for (const c of wss.clients) {
      const s = c as LiveSocket;
      if (s.isAlive === false) {
        s.terminate(); // missed a ping — reap the dead connection
        continue;
      }
      s.isAlive = false;
      try {
        s.ping();
      } catch {
        /* dying socket */
      }
    }
  }, 30_000);
  wsHeartbeat.unref();
  // chat: pushed the instant the worker accepts a post
  opts.worker.chatListeners.add((m) => broadcast({ type: "chat", msg: m }));
  // per-battle chat: tagged with its battleId — arena pages filter for their own room
  opts.worker.battleChatListeners.add((battleId, m) => broadcast({ type: "bchat", battleId, msg: m }));
  // pulls: watch our own store (cheap, no HTTP) and push anything newer than boot
  let lastPullAt = Date.now();
  const pullWatch = setInterval(() => {
    void opts.worker
      .recentOpenings(6)
      .then((os) => {
        const fresh = (os as { at?: number }[]).filter((o) => (o.at ?? 0) > lastPullAt).sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
        for (const o of fresh) {
          lastPullAt = Math.max(lastPullAt, o.at ?? 0);
          broadcast({ type: "pull", pull: o });
        }
      })
      .catch(() => {});
  }, 5_000);
  pullWatch.unref();
  log("realtime feed up on /ws (chat + pulls)");

  await opts.worker.start(opts.fromBlock ?? 0);
  const stopTicker = opts.manager ? startTicker(opts.manager, opts.tickMs ?? 30_000, log) : () => {};
  opts.offers?.start?.();

  const stop = async () => {
    stopTicker();
    opts.offers?.stop?.();
    opts.worker.stop();
    clearInterval(wsHeartbeat);
    clearInterval(pullWatch);
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    log("worker host stopped");
  };
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.once(sig, () => void stop().then(() => process.exit(0)));
  }
  return { server, stop };
}
