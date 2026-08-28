// Real rip flow (NO float): the browser pays USDG into the Intake contract on Robinhood
// Chain tagged by a sagaId, tells the worker to run the rip, then polls until the mirror is
// minted. Pure helpers here (no wallet/hooks) — the wagmi payment lives in useRipLive.ts.
//
// Activates only when the deploy env is present (see ripLiveConfig). Until then the UI stays
// gated ("Launching soon"). NOTE: MirrorCard + Intake must be REDEPLOYED on Robinhood Chain
// (chainId 4663); the defaults below are placeholders until those addresses exist.

/** MirrorCard (ERC-721) on Robinhood Chain — the contract the user's mirror NFTs live on. */
export const MIRROR_CARD_ADDRESS = process.env.NEXT_PUBLIC_MIRROR_ADDRESS || "0x0000000000000000000000000000000000000000";

// PRICING MODEL (no float): the user pays CC's LIVE pack price + the FLETCHER margin
// (packFeeUsd — $2 starter / $5 the rest) + a tiny bridge-fee buffer (a few cents). Only the
// raw pack price + buffer bridges (Solana USDC <-> Robinhood USDG); the margin never leaves
// Robinhood and stays in the treasury. The raw price is fetched from CC AT RIP TIME — never
// trusted from the UI grid; the margin is a deterministic function of the machine slug.

import { packFeeUsd } from "./engine";
import { ripChainFor } from "./chains";

export type RipLiveConfig = {
  workerUrl: string; //         the deployed worker host for this chain
  intakeAddress: `0x${string}`; // the Intake deploy on this chain
  usdcAddress: `0x${string}`; // the stablecoin users deposit on this chain
  vaultRecipient: string; //    our Solana vault (CC altRecipient)
  chainId: number; //           the EVM chain this config settles on
  stablecoinDecimals: number; // 6 for USDG/Base-USDC, 18 for BSC USDT/USDC
  isHome: boolean; //           Robinhood (carries the token pay-lanes + ancillary features)
};

/** The live rip config for a chain — defaults to the first offered chain (Robinhood), so a
 *  no-arg call is identical to before. Returns null until that chain's deploy env is set. Pass
 *  the wallet's active chainId to settle on Base/BSC. */
export function ripLiveConfig(chainId?: number): RipLiveConfig | null {
  const c = ripChainFor(chainId);
  if (!c) return null;
  return {
    workerUrl: c.workerUrl,
    intakeAddress: c.intakeAddress,
    usdcAddress: c.usdcAddress,
    vaultRecipient: c.vaultRecipient,
    chainId: c.chainId,
    stablecoinDecimals: c.stablecoinDecimals,
    isHome: c.isHome,
  };
}

/** Is the worker reachable right now? Used to (a) show a "we're updating" banner and (b) gate a
 *  rip BEFORE any wallet interaction during a deploy. Short timeout; a definitive unreachable/non-2xx
 *  (connection refused, 502/503 mid-deploy) returns false. Money safety does NOT depend on this — the
 *  worker's boot catch-up recovers any deposit regardless — this is UX so users see a clear message. */
export async function workerHealth(workerUrl: string, timeoutMs = 3500): Promise<boolean> {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    const r = await fetch(`${workerUrl}/health`, { cache: "no-store", signal: ctrl.signal });
    clearTimeout(t);
    return r.ok;
  } catch {
    return false; // unreachable or timed out — treat as "updating"
  }
}

/** Friendly, non-alarming copy for the "worker is down / deploying" case. */
export const UPDATING_MESSAGE = "FLETCHER is updating — back in a minute or two. Nothing was charged and your funds are safe. Please try again shortly.";

export type ListingBuyInput = {
  nftAddress: string;
  priceUsd: number; // listing ask in USDC dollars
  currency?: string;
  tokenStandard?: string;
  sellerWallet?: string;
  card?: { name?: string; rarity?: string; image?: string; back?: string; insuredUsd?: number };
};

export type RipInput = {
  id: `0x${string}`;
  user: { base: `0x${string}` };
  machineSlug: string;
  pricePaidUsdc: string; // stringified 6-dec base units (JSON-safe; no bigint over the wire)
  gachaCostUsdc: string;
  vaultRecipient: string;
  turbo?: boolean; // user's per-rip turbo choice
  listing?: ListingBuyInput; // set => buy this specific CC marketplace card (not a random pack)
  referrer?: string; // referral gacha creator wallet — owed 1% of the pack price
  referralFeeUsdc?: string; // that 1%, in 6-dec base units
  /** $FLETCHER lane: the swap tx that funded this deposit by selling $FLETCHER. The worker
   *  verifies it on-chain (net sale >= deposit, recent, single-use) and waives the pack fee. */
  payFletcher?: { swapTxHash: `0x${string}` };
};

export type RipStatus = {
  found: boolean;
  id?: string;
  state?: string;
  status?: "running" | "done" | "manual";
  machineSlug?: string;
  at?: number; // epoch ms the rip started
  paidUsd?: number; // what the user paid for this rip, in USD
  card?: {
    mint: string;
    name: string;
    rarity: string;
    insuredUsd: number;
    image?: string;
    back?: string;
    autoSoldUsd?: number;
    // explicit grading from the asset's metadata attrs — the on-chain name is capped at
    // 32 bytes and often truncates the grade away, so NEVER rely on parsing `name`
    gradeCompany?: string;
    grade?: string;
    gradeNum?: string;
  };
  mirror?: { tokenId: string; txHash: string };
  /** The user no longer owns this mirror ON-CHAIN (sold/transferred) — inventory drops it. */
  mirrorGone?: boolean;
  error?: string;
};

export type SellEvent = {
  id: string;
  state: string;
  status: string;
  at?: number;
  cardName?: string;
  cardMint: string;
  payoutUsd: number;
};

/** A user's terminal rips + sells from the worker's durable store — the inventory + activity
 *  source of truth. Survives any browser crash/refresh (the collection re-hydrates on connect). */
export async function fetchUserRips(workerUrl: string, user: `0x${string}`): Promise<{ rips: RipStatus[]; sells: SellEvent[] }> {
  try {
    const r = await fetch(`${workerUrl}/rips/${user}`, { cache: "no-store" });
    if (!r.ok) return { rips: [], sells: [] };
    const j = (await r.json()) as { rips?: RipStatus[]; sells?: SellEvent[] };
    return { rips: j.rips ?? [], sells: j.sells ?? [] };
  } catch {
    return { rips: [], sells: [] }; // worker unreachable — show what we have; never block the UI
  }
}

// ---------------------------------------------------------------------------
// MEMBER LISTINGS — real resales: the worker lists the REAL card on CC's marketplace at the
// member's price (treasury signs). No client-side mock state anywhere.
// ---------------------------------------------------------------------------

export type MemberListing = {
  cardMint: string;
  mirrorTokenId: string;
  user: string;
  priceUsd: number;
  status: "live" | "delisted" | "sold_pending_payout" | "sold_paid";
  listedAt: number;
  soldAt?: number; // when the sale was detected (the worker sets it on sold_* transitions)
  ripAt?: number; // when the card was RIPPED — CC's 72h buyback follows this
  name?: string;
  image?: string;
  back?: string;
  insuredUsd?: number;
};

// Canonical auth messages — MUST byte-match the worker's verification templates
// (wrapper/src/server.ts). The user signs these (gasless) so nobody can list/delist/sell a
// card they don't own just by knowing public ids.
export const listMessage = (cardMint: string, priceUsd: number, ts: number) =>
  `SCALPERS: list ${cardMint} for ${priceUsd} USDC ts ${ts}`;
export const delistMessage = (cardMint: string, ts: number) => `SCALPERS: delist ${cardMint} ts ${ts}`;
export const sellMessage = (cardMint: string, sagaId: string, ts: number) =>
  `SCALPERS: sell ${cardMint} saga ${sagaId} ts ${ts}`;
export const redeemMessage = (cardMint: string, sagaId: string, ts: number) =>
  `FLETCHER: redeem ${cardMint} saga ${sagaId} ts ${ts}`;
export const redeemStatusMessage = (id: string, ts: number) => `FLETCHER: redeem-status ${id} ts ${ts}`;

export async function postList(
  workerUrl: string,
  input: { user: `0x${string}`; mirrorTokenId: string; cardMint: string; priceUsd: number; ts: number; sig: string }
): Promise<{ txSig: string }> {
  const r = await fetch(`${workerUrl}/list`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const j = (await r.json()) as { txSig?: string; error?: string };
  if (!r.ok) throw new Error(j.error ?? `listing failed (${r.status})`);
  return { txSig: j.txSig ?? "" };
}

export async function postDelist(
  workerUrl: string,
  input: { user: `0x${string}`; cardMint: string; ts: number; sig: string }
): Promise<void> {
  const r = await fetch(`${workerUrl}/delist`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!r.ok) {
    const j = (await r.json().catch(() => ({}))) as { error?: string };
    throw new Error(j.error ?? `delisting failed (${r.status})`);
  }
}

/** All live member listings (the marketplace FLETCHER tab + the user's own listed state). */
export async function fetchMemberListings(workerUrl: string): Promise<MemberListing[]> {
  try {
    const r = await fetch(`${workerUrl}/member-listings`, { cache: "no-store" });
    if (!r.ok) return [];
    const j = (await r.json()) as { listings?: MemberListing[] };
    return j.listings ?? [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// MEMBER-BUY — buying a member's resale settles entirely on Robinhood Chain: the real card never moves
// (its CC listing is cancelled), the MIRROR transfers seller -> buyer, and the seller is paid
// directly from the buyer's deposit. No bridge, no fees — the deposit is the EXACT ask.
// ---------------------------------------------------------------------------

export type MemberBuyInput = {
  id: `0x${string}`;
  buyer: { base: `0x${string}` };
  seller: { base: `0x${string}` };
  cardMint: string;
  mirrorTokenId: string;
  priceUsdc: string; // EXACT ask in 6-dec base units (no bridge buffer — nothing bridges)
  card?: { name?: string; image?: string };
};

export type MemberBuyStatus = {
  found: boolean;
  id?: string;
  state?: string;
  status?: "running" | "done" | "manual";
  cardMint?: string;
  mirrorTokenId?: string;
  error?: string;
};

export function buildMemberBuy(
  listing: { mint: string; mirrorTokenId: string; sellerBase: `0x${string}`; priceUsd: number; name?: string; image?: string },
  buyer: `0x${string}`
): { input: MemberBuyInput; depositBase: bigint } {
  const depositBase = toUsdcBase(listing.priceUsd);
  return {
    depositBase,
    input: {
      id: genSagaId(),
      buyer: { base: buyer },
      seller: { base: listing.sellerBase },
      cardMint: listing.mint,
      mirrorTokenId: listing.mirrorTokenId,
      priceUsdc: depositBase.toString(),
      card: { name: listing.name, image: listing.image },
    },
  };
}

export async function postMemberBuy(workerUrl: string, input: MemberBuyInput): Promise<void> {
  const r = await fetch(`${workerUrl}/member-buy`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!r.ok) {
    const j = (await r.json().catch(() => ({}))) as { error?: string };
    throw new Error(j.error ?? `buy start failed (${r.status})`);
  }
}

// ---------------------------------------------------------------------------
// REDEEM — ship the real slab. The fee is CC's own bill (2% of insured value +
// shipping), passed through with no markup.
// ---------------------------------------------------------------------------

export type RedeemShip = {
  fullName: string;
  country: string;
  streetAddress: string;
  city: string;
  state: string;
  apartment?: string;
  zip?: string;
  phone?: string;
  email?: string;
};

export type RedeemQuote = {
  region: string;
  insuredUsd: number;
  withdrawFeeUsd: number;
  shippingUsd: number;
  signatureUsd: number;
  insuranceUsd: number;
  totalUsd: number;
};

export type RedeemStatus = {
  id: string;
  status: "awaiting_payment" | "paid" | "escrowed" | "shipped" | "cancelled" | "manual_review";
  quote?: RedeemQuote;
  escrowTx?: string;
  trackingRef?: string;
};

/** Price a redemption. The worker owns the rates — this is display only; /redeem re-quotes
 *  server-side, so a tampered number here is ignored rather than charged. */
export async function fetchRedeemQuote(workerUrl: string, insuredUsd: number, country: string): Promise<RedeemQuote> {
  const r = await fetch(`${workerUrl}/redeem-quote`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ insuredUsd, country }),
  });
  const j = (await r.json()) as { quote?: RedeemQuote; error?: string };
  if (!r.ok || !j.quote) throw new Error(j.error ?? `couldn't price the redemption (${r.status})`);
  return j.quote;
}

/** File the request (status awaiting_payment). Returns the worker's OWN quote — deposit that
 *  number, not the one the form rendered, so client and server can never disagree on the charge. */
export async function postRedeem(
  workerUrl: string,
  input: {
    wallet: `0x${string}`;
    cardMint: string;
    mirrorTokenId: string;
    cardName: string;
    insuredUsd: number;
    ship: RedeemShip;
    sagaId: string;
    ts: number;
    sig: string;
  }
): Promise<{ id: string; quote: RedeemQuote }> {
  const r = await fetch(`${workerUrl}/redeem`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const j = (await r.json()) as { id?: string; quote?: RedeemQuote; error?: string };
  if (!r.ok || !j.id || !j.quote) throw new Error(j.error ?? `couldn't open the redemption (${r.status})`);
  return { id: j.id, quote: j.quote };
}

export async function fetchRedeemStatus(
  workerUrl: string,
  input: { wallet: `0x${string}`; id: string; ts: number; sig: string }
): Promise<RedeemStatus | null> {
  const r = await fetch(`${workerUrl}/redeem-status`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
    cache: "no-store",
  });
  if (!r.ok) return null;
  return (await r.json()) as RedeemStatus;
}

// ---------------------------------------------------------------------------
// PACK BATTLES — N players, same pack, highest-insured-value card takes all.
// Auth messages must byte-match the worker (wrapper/src/server.ts battle routes).
// ---------------------------------------------------------------------------

export const battleCreateMessage = (machineSlug: string, seatsTotal: number, ts: number) =>
  `FLETCHER: battle-create ${machineSlug} x${seatsTotal} ts ${ts}`;
export const battleJoinMessage = (battleId: string, sagaId: string, ts: number) =>
  `FLETCHER: battle-join ${battleId} saga ${sagaId} ts ${ts}`;
export const battleCancelMessage = (battleId: string, ts: number) => `FLETCHER: battle-cancel ${battleId} ts ${ts}`;

export type BattleLobbyRow = {
  id: string;
  machineSlug: string;
  priceUsd: number;
  seatsTotal: number;
  seatsClaimed: number;
  status: string;
  createdAt: number;
  winnerWallet?: string;
  prizeUsd?: number; // total insured value the winner took — only set once settled
  turbo?: boolean; // TURBO battle — winner takes the pot in USDG
  creator?: string; // wallet that opened the lobby
  creatorHandle?: string; // their X @handle when linked (and not hidden) — render as a profile link
};

// ---- community battle chat ----
// No signature by product decision: the connected wallet's claim is the identity. X-linked
// wallets post under their @handle (the worker resolves it server-side).
export type ChatMsg = { wallet: string; handle?: string; text: string; at: number };

export async function fetchChat(workerUrl: string): Promise<ChatMsg[]> {
  try {
    const r = await fetch(`${workerUrl}/battle-chat`, { cache: "no-store" });
    if (!r.ok) return [];
    return ((await r.json()) as { messages?: ChatMsg[] }).messages ?? [];
  } catch {
    return [];
  }
}

export async function postChat(
  workerUrl: string,
  wallet: string,
  text: string
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  try {
    const r = await fetch(`${workerUrl}/battle-chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallet, text }),
    });
    if (r.ok) return { ok: true };
    const d = (await r.json().catch(() => ({}))) as { error?: string };
    return { ok: false, status: r.status, error: d.error ?? `chat error ${r.status}` };
  } catch {
    return { ok: false, status: 0, error: "network error — try again" };
  }
}

// per-battle table-talk: players-only posts, closes when the battle ends
export async function fetchBattleChat(workerUrl: string, battleId: string): Promise<ChatMsg[]> {
  try {
    const r = await fetch(`${workerUrl}/battle-chat/${encodeURIComponent(battleId)}`, { cache: "no-store" });
    if (!r.ok) return [];
    return ((await r.json()) as { messages?: ChatMsg[] }).messages ?? [];
  } catch {
    return [];
  }
}

export async function postBattleChat(
  workerUrl: string,
  battleId: string,
  wallet: string,
  text: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const r = await fetch(`${workerUrl}/battle-chat/${encodeURIComponent(battleId)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallet, text }),
    });
    if (r.ok) return { ok: true };
    const d = (await r.json().catch(() => ({}))) as { error?: string };
    return { ok: false, error: d.error ?? `chat error ${r.status}` };
  } catch {
    return { ok: false, error: "network error — try again" };
  }
}

/** Can this machine serve a REGULAR rip right now, and if not, does TURBO fill?
 *  Drives the battle-creation modal's turbo notice / empty gate. Fails OPEN (both true)
 *  on a network blip — the worker re-checks at creation anyway. */
export async function fetchMachineStock(workerUrl: string, slug: string): Promise<{ regular: boolean; turbo: boolean }> {
  try {
    const r = await fetch(`${workerUrl}/machine-stock/${encodeURIComponent(slug)}`, { cache: "no-store" });
    if (!r.ok) return { regular: true, turbo: true };
    const d = (await r.json()) as { regular?: boolean; turbo?: boolean };
    return { regular: d.regular !== false, turbo: d.turbo !== false };
  } catch {
    return { regular: true, turbo: true };
  }
}

// ---- holders + public profiles (slabs only — never token balances) ----

export type HolderRow = { wallet: string; handle?: string; name?: string; avatar?: string; slabs: number; valueUsd: number };

export type ProfileSlab = {
  tokenId: string;
  mint: string;
  name: string;
  insuredUsd: number;
  image?: string;
  rarity?: string;
  gradeCompany?: string;
  grade?: string;
  gradeNum?: string;
};

export type ProfileView = {
  wallet: string;
  handle?: string;
  name?: string;
  bio?: string;
  banner?: string;
  avatar?: string;
  /** $FLETCHER position — the HODL stat; >= $50 earns the gold verified badge */
  fletcher?: { tokens: number; usd: number };
  /** Public trading PnL. holdingUsd is CC insured value (an estimate), not a locked price.
   *  net = realized + holding − spent. */
  pnl?: { spentUsd: number; realizedUsd: number; holdingUsd: number; netUsd: number; packs: number; sales: number };
  /** Follow graph: counts + the viewing wallet's follow/bell state (needs ?viewer=). */
  follows?: { followers: number; following: number; youFollow: boolean; youNotify: boolean };
  slabs: ProfileSlab[];
  valueUsd: number;
};

/** No signature (same product decision as chat). */
export async function postProfileInfo(
  workerUrl: string,
  input: { wallet: string; name?: string; bio?: string }
): Promise<{ ok: true; name?: string; bio?: string } | { ok: false; error: string }> {
  try {
    const r = await fetch(`${workerUrl}/profile-info`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    const d = (await r.json().catch(() => ({}))) as { name?: string; bio?: string; error?: string };
    if (r.ok) return { ok: true, name: d.name, bio: d.bio };
    return { ok: false, error: d.error ?? `save failed (${r.status})` };
  } catch {
    return { ok: false, error: "network error — try again" };
  }
}

/** No signature by product decision (same as chat): the connected wallet's claim is the identity. */
export async function postProfileMedia(
  workerUrl: string,
  input: { wallet: string; kind: "banner" | "avatar"; data: string; mime: string }
): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  try {
    const r = await fetch(`${workerUrl}/profile-media`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    const d = (await r.json().catch(() => ({}))) as { url?: string; error?: string };
    if (r.ok && d.url) return { ok: true, url: d.url };
    return { ok: false, error: d.error ?? `upload failed (${r.status})` };
  } catch {
    return { ok: false, error: "network error — try again" };
  }
}

export async function fetchHolders(workerUrl: string): Promise<HolderRow[]> {
  try {
    const r = await fetch(`${workerUrl}/holders`, { cache: "no-store" });
    if (!r.ok) return [];
    return ((await r.json()) as { holders?: HolderRow[] }).holders ?? [];
  } catch {
    return [];
  }
}

/** Look a profile up by 0x wallet or @handle. Pass `viewer` to resolve youFollow/youNotify.
 *  Null = not found (unknown/hidden handle). */
export async function fetchProfile(workerUrl: string, query: string, viewer?: string): Promise<ProfileView | null> {
  try {
    const q = viewer ? `?viewer=${encodeURIComponent(viewer)}` : "";
    const r = await fetch(`${workerUrl}/profile/${encodeURIComponent(query.trim())}${q}`, { cache: "no-store" });
    if (!r.ok) return null;
    return ((await r.json()) as { profile?: ProfileView }).profile ?? null;
  } catch {
    return null;
  }
}

// ---- follow graph + notifications ----

export type FollowState = { following: boolean; notify: boolean; followerCount?: number; followingCount?: number };

export type NotificationView = {
  id: string;
  type: "follow" | "like" | "reply" | "mention" | "post";
  from: string;
  postId?: string;
  at: number;
  read: boolean;
  actor: PostAuthor;
};

export async function followUser(
  workerUrl: string,
  input: { wallet: string; target: string; notify?: boolean }
): Promise<FollowState | null> {
  try {
    const r = await fetch(`${workerUrl}/follow`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
    if (!r.ok) return null;
    return (await r.json()) as FollowState;
  } catch {
    return null;
  }
}

export async function unfollowUser(workerUrl: string, input: { wallet: string; target: string }): Promise<FollowState | null> {
  try {
    const r = await fetch(`${workerUrl}/unfollow`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
    if (!r.ok) return null;
    return (await r.json()) as FollowState;
  } catch {
    return null;
  }
}

export async function setFollowNotify(workerUrl: string, input: { wallet: string; target: string; notify: boolean }): Promise<FollowState | null> {
  try {
    const r = await fetch(`${workerUrl}/follow-notify`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
    if (!r.ok) return null;
    return (await r.json()) as FollowState;
  } catch {
    return null;
  }
}

export async function fetchNotifications(
  workerUrl: string,
  wallet: string
): Promise<{ notifications: NotificationView[]; unread: number }> {
  try {
    const r = await fetch(`${workerUrl}/notifications?wallet=${encodeURIComponent(wallet)}`, { cache: "no-store" });
    if (!r.ok) return { notifications: [], unread: 0 };
    return (await r.json()) as { notifications: NotificationView[]; unread: number };
  } catch {
    return { notifications: [], unread: 0 };
  }
}

export async function markNotificationsRead(workerUrl: string, wallet: string): Promise<void> {
  try {
    await fetch(`${workerUrl}/notifications/read`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wallet }) });
  } catch {
    /* best effort */
  }
}

// ---- social feed (posts, likes, replies, slab + user tagging) ----

export type PostAuthor = { wallet: string; handle?: string; name?: string; avatar?: string };
export type PostSlabView = { mint: string; name: string; image?: string; grade?: string; insuredUsd?: number };
export type PostMentionView = { wallet: string; handle?: string; name?: string };

export type FeedPost = {
  id: string;
  author: PostAuthor;
  text: string;
  slabs: PostSlabView[];
  mentions: PostMentionView[];
  parentId?: string;
  at: number;
  likeCount: number;
  likedByMe: boolean;
  replyCount: number;
};

/** The global timeline (newest first). `before` paginates by the oldest `at` you have. */
export async function fetchFeed(
  workerUrl: string,
  opts: { viewer?: string; before?: number; limit?: number } = {}
): Promise<{ posts: FeedPost[]; nextBefore?: number }> {
  try {
    const q = new URLSearchParams();
    if (opts.viewer) q.set("viewer", opts.viewer);
    if (opts.before) q.set("before", String(opts.before));
    if (opts.limit) q.set("limit", String(opts.limit));
    const r = await fetch(`${workerUrl}/feed?${q}`, { cache: "no-store" });
    if (!r.ok) return { posts: [] };
    return (await r.json()) as { posts: FeedPost[]; nextBefore?: number };
  } catch {
    return { posts: [] };
  }
}

/** A single wallet's posts — the profile Posts tab. */
export async function fetchProfilePosts(
  workerUrl: string,
  wallet: string,
  opts: { viewer?: string; before?: number; limit?: number } = {}
): Promise<{ posts: FeedPost[]; nextBefore?: number }> {
  try {
    const q = new URLSearchParams();
    if (opts.viewer) q.set("viewer", opts.viewer);
    if (opts.before) q.set("before", String(opts.before));
    if (opts.limit) q.set("limit", String(opts.limit));
    const r = await fetch(`${workerUrl}/posts/${encodeURIComponent(wallet)}?${q}`, { cache: "no-store" });
    if (!r.ok) return { posts: [] };
    return (await r.json()) as { posts: FeedPost[]; nextBefore?: number };
  } catch {
    return { posts: [] };
  }
}

/** A post + its reply thread. */
export async function fetchThread(
  workerUrl: string,
  id: string,
  viewer?: string
): Promise<{ post: FeedPost; replies: FeedPost[] } | null> {
  try {
    const q = viewer ? `?viewer=${encodeURIComponent(viewer)}` : "";
    const r = await fetch(`${workerUrl}/post/${encodeURIComponent(id)}${q}`, { cache: "no-store" });
    if (!r.ok) return null;
    return (await r.json()) as { post: FeedPost; replies: FeedPost[] };
  } catch {
    return null;
  }
}

/** Create a post or reply. No signature — the connected wallet is the identity.
 *  `slabs` = tagged slab mints (only ones you own are kept); `mentions` = tagged user
 *  identifiers (@handles or 0x wallets) resolved server-side. */
export async function createPost(
  workerUrl: string,
  input: { wallet: string; text: string; slabs?: string[]; mentions?: string[]; parentId?: string }
): Promise<{ ok: true; post: FeedPost } | { ok: false; error: string }> {
  try {
    const r = await fetch(`${workerUrl}/post`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    const d = (await r.json().catch(() => ({}))) as { post?: FeedPost; error?: string };
    if (r.ok && d.post) return { ok: true, post: d.post };
    return { ok: false, error: d.error ?? `post failed (${r.status})` };
  } catch {
    return { ok: false, error: "network error — try again" };
  }
}

/** Delete your own post (and its reply subtree). Returns the removed ids, or null on failure. */
export async function deletePost(
  workerUrl: string,
  input: { wallet: string; postId: string }
): Promise<{ ok: boolean; removedIds: string[] } | null> {
  try {
    const r = await fetch(`${workerUrl}/post/delete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    if (!r.ok) return null;
    return (await r.json()) as { ok: boolean; removedIds: string[] };
  } catch {
    return null;
  }
}

/** Toggle a like. Returns the new state + count. */
export async function likePost(
  workerUrl: string,
  input: { wallet: string; postId: string }
): Promise<{ liked: boolean; count: number } | null> {
  try {
    const r = await fetch(`${workerUrl}/post/like`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    if (!r.ok) return null;
    return (await r.json()) as { liked: boolean; count: number };
  } catch {
    return null;
  }
}

export type BattleSeatView = {
  idx: number;
  wallet: string;
  paid: boolean;
  ripState: string;
  card?: { mint: string; name: string; rarity: string; insuredUsd: number; image?: string; back?: string; gradeCompany?: string; grade?: string; gradeNum?: string };
  refunded: boolean;
  settled: boolean;
};

export type BattleView = {
  id: string;
  status: "open" | "ripping" | "settling" | "settled" | "void" | "expired" | "cancelled";
  machineSlug: string;
  priceUsd: number;
  depositUsdc: string;
  seatsTotal: number;
  creator: string;
  visibility: "public" | "private";
  turbo?: boolean; // TURBO battle: pulls can cash out at CC buyback — the winner takes the pot in USDG
  cashPotUsd?: number; // what the winner was paid in cash (settled turbo battles)
  createdAt: number;
  expiresAt: number;
  rippingAt?: number;
  ripCursor: number;
  seats: BattleSeatView[];
  winnerSeat?: number;
  winnerWallet?: string;
  tieBreak?: string;
  note?: string;
};

export async function fetchBattles(workerUrl: string): Promise<BattleLobbyRow[]> {
  try {
    const r = await fetch(`${workerUrl}/battles`, { cache: "no-store" });
    if (!r.ok) return [];
    return ((await r.json()) as { battles?: BattleLobbyRow[] }).battles ?? [];
  } catch {
    return [];
  }
}

/** null means a REAL 404 (the battle doesn't exist). Transient failures (network blip,
 *  worker mid-deploy) THROW instead — a private battle's id is the holder's only key, and
 *  rendering "Battle not found" on a 30s deploy hiccup teaches them to discard it. */
export async function fetchBattle(workerUrl: string, id: string): Promise<BattleView | null> {
  const r = await fetch(`${workerUrl}/battle/${encodeURIComponent(id)}`, { cache: "no-store" });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`battle fetch ${r.status}`);
  return ((await r.json()) as { battle?: BattleView }).battle ?? null;
}

export async function postBattleCreate(
  workerUrl: string,
  input: { creator: `0x${string}`; machineSlug: string; seatsTotal: number; visibility: "public" | "private"; ts: number; sig: string }
): Promise<BattleView> {
  const r = await fetch(`${workerUrl}/battle/create`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const j = (await r.json()) as { battle?: BattleView; error?: string };
  if (!r.ok || !j.battle) throw new Error(j.error ?? `couldn't create the battle (${r.status})`);
  return j.battle;
}

export async function postBattleJoin(
  workerUrl: string,
  input: { battleId: string; wallet: `0x${string}`; sagaId: string; ts: number; sig: string }
): Promise<{ seatIdx: number; depositUsdc: string; machineSlug: string }> {
  const r = await fetch(`${workerUrl}/battle/join`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const j = (await r.json()) as { seatIdx?: number; depositUsdc?: string; machineSlug?: string; error?: string };
  if (!r.ok || j.seatIdx === undefined || !j.depositUsdc) throw new Error(j.error ?? `couldn't join the battle (${r.status})`);
  return { seatIdx: j.seatIdx, depositUsdc: j.depositUsdc, machineSlug: j.machineSlug ?? "" };
}

export async function postBattleCancel(
  workerUrl: string,
  input: { battleId: string; wallet: `0x${string}`; ts: number; sig: string }
): Promise<void> {
  const r = await fetch(`${workerUrl}/battle/cancel`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!r.ok) {
    const j = (await r.json().catch(() => ({}))) as { error?: string };
    throw new Error(j.error ?? `couldn't cancel (${r.status})`);
  }
}

export async function waitForMemberBuy(
  workerUrl: string,
  id: string,
  opts: { onUpdate?: (s: MemberBuyStatus) => void } = {}
): Promise<MemberBuyStatus> {
  for (;;) {
    let s: MemberBuyStatus = { found: false };
    try {
      const r = await fetch(`${workerUrl}/member-buy/${encodeURIComponent(id)}`, { cache: "no-store" });
      if (r.ok) s = (await r.json()) as MemberBuyStatus;
    } catch {
      /* transient */
    }
    if (s.found) {
      opts.onUpdate?.(s);
      if (s.status === "done" || s.status === "manual") return s;
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
}

/** ALL of a user's member listings (any status) — sold_* drives the inventory drop. */
export async function fetchUserListings(workerUrl: string, user: `0x${string}`): Promise<MemberListing[]> {
  try {
    const r = await fetch(`${workerUrl}/listings/${user}`, { cache: "no-store" });
    if (!r.ok) return [];
    const j = (await r.json()) as { listings?: MemberListing[] };
    return j.listings ?? [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// OFFERS — escrow-backed bids on CC-listed cards. The user's USDC deposits on Robinhood Chain (the
// deposit IS the authorization, like a rip), bridges, and backs the on-chain CC offer.
// ---------------------------------------------------------------------------

export type OfferInput = {
  id: `0x${string}`;
  user: { base: `0x${string}` };
  cardMint: string;
  ccCardId: string;
  priceUsd: number;
  offerUsdc: string; // stringified 6-dec base units (bid + bridge buffer)
  sellerWallet?: string;
  card?: { name?: string; image?: string; back?: string; insuredUsd?: number };
};

export type OfferStatus = {
  found: boolean;
  id?: string;
  state?: string;
  status?: "running" | "done" | "manual";
  cardMint?: string;
  priceUsd?: number;
  at?: number;
  cardName?: string;
  error?: string;
};

export const offerCancelMessage = (cardMint: string, sagaId: string, ts: number) =>
  `SCALPERS: cancel-offer ${cardMint} saga ${sagaId} ts ${ts}`;

/** Build the OfferInput + exact deposit: bid + the same few-cent bridge buffer as rips. */
export function buildOffer(
  cfg: RipLiveConfig,
  listing: { mint: string; ccId: string; priceRaw: number; sellerWallet?: string; card?: OfferInput["card"] },
  bidUsd: number,
  user: `0x${string}`
): { input: OfferInput; depositBase: bigint } {
  const bidBase = toUsdcBase(bidUsd);
  const bridged = bidBase + bridgeFeeBuffer(bidBase);
  return {
    depositBase: bridged,
    input: {
      id: genSagaId(),
      user: { base: user },
      cardMint: listing.mint,
      ccCardId: listing.ccId,
      priceUsd: bidUsd,
      offerUsdc: bridged.toString(),
      sellerWallet: listing.sellerWallet,
      card: listing.card,
    },
  };
}

export async function postOffer(workerUrl: string, input: OfferInput): Promise<void> {
  const r = await fetch(`${workerUrl}/offer`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!r.ok) {
    const j = (await r.json().catch(() => ({}))) as { error?: string };
    throw new Error(j.error ?? `offer start failed (${r.status})`);
  }
}

export async function pollOfferStatus(workerUrl: string, id: string): Promise<OfferStatus> {
  const r = await fetch(`${workerUrl}/offer/${encodeURIComponent(id)}`, { cache: "no-store" });
  if (r.status === 404) return { found: false };
  if (!r.ok) throw new Error(`worker /offer/${id} ${r.status}`);
  return (await r.json()) as OfferStatus;
}

/** Wait until the offer is PLACED (state open) or fails — placement takes ~1-2 min (bridge);
 *  the FILL can take days and is not waited on here. */
export async function waitForOfferPlacement(
  workerUrl: string,
  id: string,
  opts: { onUpdate?: (s: OfferStatus) => void } = {}
): Promise<OfferStatus> {
  for (;;) {
    const s = await pollOfferStatus(workerUrl, id).catch(() => ({ found: false }) as OfferStatus);
    if (s.found) {
      opts.onUpdate?.(s);
      if (s.state === "open" || s.status === "done" || s.status === "manual") return s;
    }
    await new Promise((r) => setTimeout(r, 4000));
  }
}

export async function fetchMyOffers(workerUrl: string, user: `0x${string}`): Promise<OfferStatus[]> {
  try {
    const r = await fetch(`${workerUrl}/offers-mine/${user}`, { cache: "no-store" });
    if (!r.ok) return [];
    const j = (await r.json()) as { offers?: OfferStatus[] };
    return j.offers ?? [];
  } catch {
    return [];
  }
}

export async function postOfferCancel(
  workerUrl: string,
  input: { user: `0x${string}`; id: string; cardMint: string; ts: number; sig: string }
): Promise<void> {
  const r = await fetch(`${workerUrl}/offer-cancel`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!r.ok) {
    const j = (await r.json().catch(() => ({}))) as { error?: string };
    throw new Error(j.error ?? `cancel failed (${r.status})`);
  }
}

export type RecentOpening = {
  mint?: string;
  name: string;
  image?: string;
  back?: string;
  rarity?: string;
  valueUsd: number;
  who: string;
  at?: number;
  packUsd?: number; // price of the pack this card came out of (absent on marketplace buys)
  turbo?: boolean; // auto-sold rip (turbo pack) — the feed tags it
  via?: string; // "x" => opened through the X bot
  // The tokenized stock this rip was paid with (or cashed out into) — client-reported at rip
  // time, since the on-chain deposit is byte-identical USDG. Absent for USDG/ETH-funded rips.
  paidWith?: { symbol: string; usd: number; side?: "pay" | "cashout" };
};

/** Best-effort: tell the worker a rip (mint) was funded with a stock, so the Recent Openings
 *  feed can render "$25 AAPL". Cosmetic and fire-and-forget — never blocks or throws into a rip. */
export async function postRipFunding(
  workerUrl: string,
  mint: string,
  symbol: string,
  usd: number,
  side: "pay" | "cashout" = "pay",
): Promise<void> {
  try {
    await fetch(`${workerUrl}/rip-funding`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mint, symbol, usd, side }),
    });
  } catch {
    /* the tag is decorative — a failed report just means the feed shows the plain pull */
  }
}

/** The global "Recent Openings" feed — packs ripped on FLETCHER across all users (OURS only,
 *  never CC's global activity). Best-effort; returns [] if the worker is unreachable. */
export async function fetchRecentOpenings(workerUrl: string): Promise<RecentOpening[]> {
  try {
    const r = await fetch(`${workerUrl}/recent-openings`, { next: { revalidate: 20 } });
    if (!r.ok) return [];
    const j = (await r.json()) as { openings?: RecentOpening[] };
    return j.openings ?? [];
  } catch {
    return [];
  }
}

/** Full CC card metadata by Solana mint — the real back + attributes (grade/set/year). The Card
 *  Details modal hydrates thin feeds (giveaway wins, recent pulls) from this. Best-effort: {} on any
 *  failure (the modal then falls back to name-parse). */
export async function fetchCardByMint(
  workerUrl: string,
  mint: string
): Promise<{ name?: string; image?: string; back?: string; valueUsd?: number; grade?: string; year?: string; attrs?: Record<string, string> }> {
  try {
    const r = await fetch(`${workerUrl}/card/${mint}`, { next: { revalidate: 3600 } });
    if (!r.ok) return {};
    return (await r.json()) as { name?: string; image?: string; back?: string; valueUsd?: number; grade?: string; year?: string; attrs?: Record<string, string> };
  } catch {
    return {};
  }
}

/** USDC (6 decimals) base units from a dollar amount. */
export function toUsdcBase(dollars: number): bigint {
  return BigInt(Math.round(dollars * 1_000_000));
}

/** Scale a canonical 6-dec amount to the ACTIVE chain's stablecoin units for on-chain calls
 *  (the Intake.deposit arg + the ERC-20 allowance compare). Robinhood/Base are 6-dec (factor 1,
 *  a no-op); BSC USDT/USDC are 18-dec (× 1e12). All worker-side accounting stays canonical 6-dec. */
export function toChainUnits(base6: bigint, decimals: number): bigint {
  return base6 * 10n ** BigInt(decimals - 6);
}

// ---------------------------------------------------------------------------
// INSTANT SELL (live): quote -> start sell saga -> poll until paid.
// The worker escrows the mirror, sells the real card back to CC, bridges CC's
// proceeds to Robinhood Chain, and pays the user from THOSE funds (no float).
// ---------------------------------------------------------------------------

export type SellStatus = {
  found: boolean;
  id?: string;
  state?: string;
  status?: "running" | "done" | "manual";
  payoutTx?: string;
  error?: string;
};

/** CC's LIVE buyback quote (USDC base units). The sell must use exactly this amount. */
export async function fetchSellQuote(workerUrl: string, mint: string): Promise<{ available: boolean; amountUsdc: bigint }> {
  const r = await fetch(`${workerUrl}/sell-quote/${encodeURIComponent(mint)}`, { cache: "no-store" });
  if (!r.ok) throw new Error(`quote failed (${r.status})`);
  const j = (await r.json()) as { available: boolean; amountUsdc: string };
  return { available: j.available, amountUsdc: BigInt(j.amountUsdc || "0") };
}

export async function postSell(
  workerUrl: string,
  input: {
    id: `0x${string}`;
    user: { base: `0x${string}` };
    mirrorTokenId: string;
    cardMint: string;
    quoteUsdc: string;
    cardName?: string;
    ts: number;
    sig: string;
  }
): Promise<void> {
  const r = await fetch(`${workerUrl}/sell`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!r.ok) throw new Error(`sell start failed (${r.status}): ${await r.text()}`);
}

/** Poll the sell saga until it settles (paid) or escalates. ~3 min budget. */
export async function waitForSell(workerUrl: string, id: string): Promise<SellStatus> {
  const deadline = Date.now() + 180_000;
  let last: SellStatus = { found: false };
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${workerUrl}/sell/${encodeURIComponent(id)}`, { cache: "no-store" });
      if (r.ok) {
        last = (await r.json()) as SellStatus;
        if (last.status === "done" || last.status === "manual") return last;
      }
    } catch {
      /* transient poll error — keep trying */
    }
    await new Promise((res) => setTimeout(res, 2500));
  }
  return { ...last, error: last.error ?? "sell timed out — check your wallet; the payout may still land" };
}

/** Bridge-fee buffer (Across: Robinhood USDG -> Solana USDC). Across charges a near-FIXED relayer
 *  cost (~$0.16, mostly Solana gas) plus a ~0.06% LP fee — it is NOT a flat percentage. Measured
 *  live on the real route (2026-07-11): $0.16 @ $2, $0.17 @ $20, $0.22 @ $100, $0.46 @ $500. We
 *  buffer with a ~1.5x safety margin — $0.25 fixed + 0.10% — so the FULL pack price survives the
 *  bridge; any leftover dust stays in the treasury. (The old ccBase/999 buffer was sized for CCTP's
 *  ~1bp fee and would leave every rip short on Solana under Across.) If the deposit ever arrives
 *  short (fee spike), the worker's auto-heal refunds the buyer — a failed rip, never lost funds. */
export function bridgeFeeBuffer(ccBase: bigint): bigint {
  return 250_000n + ccBase / 1000n; // $0.25 fixed + 0.10% variable (6-dec USDG base units)
}

/** CC's LIVE price for a machine, in USD — the only number money math may trust. */
export async function fetchLivePriceUsd(slug: string): Promise<number> {
  const r = await fetch(`/api/price?slug=${encodeURIComponent(slug)}`, { cache: "no-store" });
  if (!r.ok) {
    const body = (await r.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `price lookup failed (${r.status})`);
  }
  const j = (await r.json()) as { priceUsd: number };
  if (!(j.priceUsd > 0)) throw new Error("price lookup returned no price");
  return j.priceUsd;
}

/** 32-byte random saga id (bytes32) — the deposit tag + the worker's saga key. */
export function genSagaId(): `0x${string}` {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return ("0x" + Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")) as `0x${string}`;
}

/** Build the RipInput + the exact USDC deposit, from CC's LIVE price (never the UI grid's).
 *  deposit = pack price + bridge-fee buffer (a few cents) — the buffer is what keeps the FULL
 *  pack price intact after the Across fast-bridge fee. If CC's live price came in ABOVE what the
 *  UI displayed, we abort (never charge more than the user saw). */
/** Resolve a referral handle (from ?ref=) to its creator wallet. undefined = no/unknown ref (normal
 *  rip, no surcharge). Never throws — a bad ref just means a plain rip. */
export async function resolveReferralWallet(workerUrl: string, ref: string | null | undefined): Promise<{ wallet: string } | undefined> {
  const h = (ref ?? "").replace(/^@+/, "").toLowerCase();
  if (!h) return undefined;
  try {
    const r = await fetch(`${workerUrl}/referral/${encodeURIComponent(h)}`, { cache: "no-store" });
    if (!r.ok) return undefined;
    const j = (await r.json()) as { wallet?: string };
    return /^0x[0-9a-fA-F]{40}$/.test(j.wallet ?? "") ? { wallet: j.wallet as string } : undefined;
  } catch {
    return undefined;
  }
}

export async function buildRip(
  cfg: RipLiveConfig,
  machine: { slug: string; priceUsd: number },
  user: `0x${string}`,
  turbo = false,
  referral?: { wallet: string } // set => a referral rip: +1% of the pack price, wired to this creator
): Promise<{ input: RipInput; depositBase: bigint; livePriceUsd: number }> {
  const livePriceUsd = await fetchLivePriceUsd(machine.slug);
  // machine.priceUsd is the STICKER (CC base + our margin); the live quote is CC's raw price,
  // so the drift guard compares raw-to-raw or the margin would mask a real price jump
  if (livePriceUsd > machine.priceUsd - packFeeUsd(machine.slug) + 0.01) {
    throw new Error(
      `the pack price changed ($${machine.priceUsd} → $${livePriceUsd + packFeeUsd(machine.slug)}) — refresh the page to see current prices`
    );
  }
  const ccBase = toUsdcBase(livePriceUsd);
  const bridged = ccBase + bridgeFeeBuffer(ccBase); // burn amount: pack price survives the fee
  // Referral gacha: the buyer pays +1% of the pack price on top; that 1% does NOT bridge (it stays on
  // Robinhood and is wired to the creator after the rip). gachaCost (what bridges) is unchanged.
  const referralFee = referral ? ccBase / 100n : 0n;
  // FLETCHER margin ($2 starter / $5 the rest): charged on top, never bridges — the difference
  // between pricePaid and gachaCost stays in the treasury. Matches the sticker price on the card.
  const marginBase = toUsdcBase(packFeeUsd(machine.slug));
  const deposit = bridged + referralFee + marginBase;
  return {
    depositBase: deposit, // pack + margin + the few-cent network fee (+1% only on a referral link)
    livePriceUsd,
    input: {
      id: genSagaId(),
      user: { base: user },
      machineSlug: machine.slug,
      pricePaidUsdc: deposit.toString(),
      gachaCostUsdc: bridged.toString(), // all of the base bridges; CC takes the pack price on Solana
      vaultRecipient: cfg.vaultRecipient,
      turbo,
      ...(referral ? { referrer: referral.wallet, referralFeeUsdc: referralFee.toString() } : {}),
    },
  };
}

/** Build the RipInput for a $FLETCHER-funded rip: the pack margin is WAIVED (the discount),
 *  so the deposit is gachaCost only — CC's raw price + the bridge buffer, all of which
 *  bridges. No referral on this lane (the worker rejects it). The caller attaches
 *  payFletcher.swapTxHash after the funding swap confirms; until then the input must NOT be
 *  posted (the worker would 400 it). */
export async function buildFletcherRip(
  cfg: RipLiveConfig,
  machine: { slug: string; priceUsd: number },
  user: `0x${string}`,
  turbo = false
): Promise<{ input: RipInput; depositBase: bigint; livePriceUsd: number }> {
  const livePriceUsd = await fetchLivePriceUsd(machine.slug);
  // Same raw-to-raw drift guard as buildRip: the sticker includes the margin, the live quote
  // is CC's raw price.
  if (livePriceUsd > machine.priceUsd - packFeeUsd(machine.slug) + 0.01) {
    throw new Error(
      `the pack price changed ($${machine.priceUsd} → $${livePriceUsd + packFeeUsd(machine.slug)}) — refresh the page to see current prices`
    );
  }
  const ccBase = toUsdcBase(livePriceUsd);
  const deposit = ccBase + bridgeFeeBuffer(ccBase); // margin-free: gachaCost IS the deposit
  return {
    depositBase: deposit,
    livePriceUsd,
    input: {
      id: genSagaId(),
      user: { base: user },
      machineSlug: machine.slug,
      pricePaidUsdc: deposit.toString(),
      gachaCostUsdc: deposit.toString(), // everything bridges; the waived margin never existed
      vaultRecipient: cfg.vaultRecipient,
      turbo,
    },
  };
}

/** Build the RipInput for a MARKETPLACE BUY (a specific CC listing, not a random pack). The
 *  deposit = listing ask + the same few-cent bridge-fee buffer, so the full ask survives the
 *  Across fee and lands on Solana to pay the seller. Same no-float shape as buildRip; the worker
 *  branches on `listing` to buy this exact card. */
export function buildBuy(
  cfg: RipLiveConfig,
  listing: {
    nftAddress: string;
    priceUsd: number; // seller's USDC ask
    buyUsd: number; // what the user pays (ask + our fee; fee is 0 today, so == ask)
    currency?: string;
    tokenStandard?: string;
    sellerWallet?: string;
    card?: ListingBuyInput["card"];
  },
  user: `0x${string}`
): { input: RipInput; depositBase: bigint } {
  const ccBase = toUsdcBase(listing.buyUsd);
  const bridged = ccBase + bridgeFeeBuffer(ccBase); // ask survives the bridge fee
  return {
    depositBase: bridged,
    input: {
      id: genSagaId(),
      user: { base: user },
      machineSlug: "", // a buy has no gacha machine
      pricePaidUsdc: bridged.toString(),
      gachaCostUsdc: bridged.toString(), // all of it bridges; CC takes the ask on Solana
      vaultRecipient: cfg.vaultRecipient,
      listing: {
        nftAddress: listing.nftAddress,
        priceUsd: listing.priceUsd,
        currency: listing.currency ?? "USDC",
        tokenStandard: listing.tokenStandard,
        sellerWallet: listing.sellerWallet,
        card: listing.card,
      },
    },
  };
}

export async function postRip(workerUrl: string, input: RipInput): Promise<void> {
  const r = await fetch(`${workerUrl}/rip`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!r.ok) throw new Error(`worker /rip ${r.status}: ${await r.text()}`);
}

export async function pollRipStatus(workerUrl: string, id: string): Promise<RipStatus> {
  const r = await fetch(`${workerUrl}/rip/${encodeURIComponent(id)}`, { cache: "no-store" });
  if (r.status === 404) return { found: false };
  if (!r.ok) throw new Error(`worker /rip/${id} ${r.status}`);
  return (await r.json()) as RipStatus;
}

/** Poll until the saga is terminal (done = mirror minted, or manual = needs a human). */
export async function waitForRip(
  workerUrl: string,
  id: string,
  opts: { intervalMs?: number; timeoutMs?: number; onUpdate?: (s: RipStatus) => void } = {}
): Promise<RipStatus> {
  const interval = opts.intervalMs ?? 2500;
  const deadline = Date.now() + (opts.timeoutMs ?? 180_000);
  for (;;) {
    let s: RipStatus;
    try {
      s = await pollRipStatus(workerUrl, id);
    } catch {
      s = { found: false };
    }
    opts.onUpdate?.(s);
    if (s.found && (s.status === "done" || s.status === "manual")) return s;
    if (Date.now() > deadline) return { ...s, error: s.error ?? "timeout — still processing; check your inventory shortly" };
    await new Promise((r) => setTimeout(r, interval));
  }
}

// ---------------------------------------------------------------------------
// GIFT PACKS — buy now, a friend opens later (claim link). The CREATE is the same
// deposit rail as a rip (buildGift mirrors buildRip); the worker parks it until the
// recipient opens it. OPEN needs no deposit — the buyer already paid.
// ---------------------------------------------------------------------------
export type GiftBind = { wallet?: string; xHandle?: string }; // who may claim — empty = open link
export type GiftCreateInput = {
  id: `0x${string}`;
  payer: `0x${string}`;
  machineSlug: string;
  pricePaidUsdc: string;
  gachaCostUsdc: string;
  vaultRecipient: string;
  name?: string;
  image?: string;
  boundWallet?: string;
  boundXHandle?: string;
};

/** Build a gift's create-input + the exact USDC deposit, from CC's LIVE price (same fee buffer
 *  + price-moved guard as buildRip). The recipient never pays — this is all the buyer covers.
 *  `bind` locks who may claim: a wallet, an X @handle, or nothing (open link). */
export async function buildGift(
  cfg: RipLiveConfig,
  machine: { slug: string; priceUsd: number; name?: string; image?: string },
  payer: `0x${string}`,
  bind?: GiftBind
): Promise<{ input: GiftCreateInput; depositBase: bigint; livePriceUsd: number }> {
  const livePriceUsd = await fetchLivePriceUsd(machine.slug);
  // sticker (incl. margin) vs raw live quote — same raw-to-raw drift guard as buildRip
  if (livePriceUsd > machine.priceUsd - packFeeUsd(machine.slug) + 0.01) {
    throw new Error(`the pack price changed ($${machine.priceUsd} → $${livePriceUsd + packFeeUsd(machine.slug)}) — refresh the page to see current prices`);
  }
  const ccBase = toUsdcBase(livePriceUsd);
  const bridged = ccBase + bridgeFeeBuffer(ccBase);
  // the buyer pays the sticker: pack + margin; only the raw pack cost bridges
  const marginBase = toUsdcBase(packFeeUsd(machine.slug));
  const deposit = bridged + marginBase;
  return {
    depositBase: deposit,
    livePriceUsd,
    input: {
      id: genSagaId(),
      payer,
      machineSlug: machine.slug,
      pricePaidUsdc: deposit.toString(),
      gachaCostUsdc: bridged.toString(),
      vaultRecipient: cfg.vaultRecipient,
      name: machine.name,
      image: machine.image,
      boundWallet: bind?.wallet,
      boundXHandle: bind?.xHandle,
    },
  };
}

/** Register the gift + start its parked saga — returns the bearer claim token for the link. */
export async function postGiftCreate(workerUrl: string, input: GiftCreateInput): Promise<{ token: string; sagaId: string }> {
  const r = await fetch(`${workerUrl}/gift/create`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
  if (!r.ok) throw new Error(`gift create failed (${r.status}): ${await r.text()}`);
  return (await r.json()) as { token: string; sagaId: string };
}

export type GiftView = {
  found: boolean;
  token?: string;
  machineSlug?: string;
  name?: string;
  image?: string;
  amountUsd?: number;
  status?: "funding" | "unclaimed" | "claimed" | "opening" | "opened" | "reclaimed";
  claimedBy?: string;
  boundWallet?: string;
  boundXHandle?: string;
  expiresAt?: number;
};
/** Public claim-page view — never reveals the card (undetermined until opened). */
export async function fetchGiftByToken(workerUrl: string, token: string): Promise<GiftView> {
  try {
    const r = await fetch(`${workerUrl}/gift/${encodeURIComponent(token)}`, { cache: "no-store" });
    if (!r.ok) return { found: false };
    return (await r.json()) as GiftView;
  } catch {
    return { found: false };
  }
}

export async function postGiftClaim(workerUrl: string, token: string, wallet: `0x${string}`): Promise<{ ok: boolean; status?: string; error?: string }> {
  const r = await fetch(`${workerUrl}/gift/claim`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token, wallet }) });
  return (await r.json().catch(() => ({ ok: false, error: `claim failed (${r.status})` }))) as { ok: boolean; status?: string; error?: string };
}

export async function postGiftOpen(workerUrl: string, token: string, recipient: `0x${string}`): Promise<{ ok: boolean; sagaId?: string; error?: string }> {
  const r = await fetch(`${workerUrl}/gift/open`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token, recipient }) });
  return (await r.json().catch(() => ({ ok: false, error: `open failed (${r.status})` }))) as { ok: boolean; sagaId?: string; error?: string };
}

export type GiftSummary = { token: string; machineSlug: string; name?: string; image?: string; amountUsd: number; at: number; sagaId: string };
/** A wallet's UNOPENED gifts — feeds the nav bell + inventory. Best-effort. */
export async function fetchGiftsForUser(workerUrl: string, wallet: `0x${string}`): Promise<GiftSummary[]> {
  try {
    const r = await fetch(`${workerUrl}/gifts/${wallet}`, { cache: "no-store" });
    if (!r.ok) return [];
    return ((await r.json()) as { gifts?: GiftSummary[] }).gifts ?? [];
  } catch {
    return [];
  }
}

// Minimal ABIs for the two Robinhood Chain writes the browser makes.
export const ERC20_APPROVE_ABI = [
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "spender", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ type: "uint256" }] },
] as const;

export const INTAKE_DEPOSIT_ABI = [
  { type: "function", name: "deposit", stateMutability: "nonpayable", inputs: [{ name: "sagaId", type: "bytes32" }, { name: "amount", type: "uint256" }], outputs: [] },
] as const;
