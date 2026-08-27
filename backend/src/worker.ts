// The orchestrator worker — the long-running off-chain process that drives the
// RIP/SELL sagas live. This is the "glue" that turns the pure reducers + durable
// engine into a running service.
//
// Responsibilities:
//   1. boot recovery — resume() every saga left mid-flight by the last process
//      (crash-safe, because state is in the durable FileStore).
//   2. deposit catch-up — replay Intake deposits that landed while we were down
//      and confirm the matching await_deposit rips (nothing missed).
//   3. live ingress — watch Intake for new deposits and confirm them.
//   4. programmatic API — startRip()/startSell() for the frontend/API to call.
//
// Transport (HTTP/queue) is intentionally NOT baked in: a thin server can wrap
// startRip/startSell. Keeping the worker transport-agnostic makes it testable
// against a local EVM with no network server (see integration/evm-live.ts).

import type { LiveConfig, LiveEngines } from "./wire.live";
import { buildLiveEngines } from "./wire.live";
import type { RipInput } from "./orchestrator/rip";
import { packMarginBase } from "./margin";
import type { SellInput } from "./orchestrator/sell";
import type { OfferInput } from "./orchestrator/offer";
import type { MemberBuyInput } from "./orchestrator/member-buy";
import type { DepositSeen } from "./adapters/intake.live";
import { fletcherDepositVerdict, countDailyUsd, dailySpentUsd, flDailyCapUsd } from "./fletcher-lane";
import type { CardRef, Hex } from "./orchestrator/types";
import { parseWon } from "./adapters/cc.live";
import { isReferralPaid, markReferralPaid } from "./referral";
import type { RedemptionQuote } from "./domain/shipping";
import { isRedeemPaid, markRedeemPaid, markMintRedeemed } from "./redeem-guards";

/** MirrorCard.State enum -> label (mirrors wrapper/contracts/MirrorCard.sol). Exposed on the
 *  tokenId-keyed integration endpoints so a consuming machine can gate on lifecycle. */
const MIRROR_STATE_LABELS: Record<number, string> = {
  0: "None",
  1: "Free",
  2: "ListedBase",
  3: "ListedCC",
  4: "Redeeming",
  5: "SellingToScalpers",
  6: "Syncing",
};

/** Defensive: older sagas stored CC's raw nftWon OBJECT as `name` (pre-parseWon bug, crashed
 *  the reveal). Sanitize on the way out so every API response carries plain strings. */
function sanitizeCard(card?: CardRef): CardRef | undefined {
  if (!card) return undefined;
  if (typeof card.name === "string") return card;
  const won = parseWon(card.name as unknown);
  return {
    ...card,
    name: won.name ?? "Graded Card",
    image: card.image ?? won.image,
    back: card.back ?? won.back,
    insuredUsd: card.insuredUsd || won.insuredUsd || 0,
  };
}

/** Public, JSON-safe snapshot of a rip for the frontend to poll (no bigints/secrets). */
export type RipStatus =
  | { found: false }
  | {
      found: true;
      id: string;
      state: string;
      status: "running" | "done" | "manual";
      machineSlug?: string;
      at?: number; // epoch ms the rip started (activity-feed timestamps)
      paidUsd?: number; // what the user actually paid for this rip, in USD
      card?: CardRef;
      mirror?: { tokenId: string; txHash: string };
      payoutTx?: string; // Robinhood tx that paid the user their turbo auto-sell cash (no mirror on that path)
      /** The user no longer owns this mirror ON-CHAIN (sold/transferred) — inventory drops it. */
      mirrorGone?: boolean;
      error?: string;
    };

export type WorkerOpts = { log?: (l: string) => void; bootFromBlock?: number };

/** A member's resale of a card they pulled — the REAL card is listed on CC at their price. */
export type MemberListing = {
  cardMint: string;
  mirrorTokenId: string;
  user: string; // Base address owed the proceeds when it sells
  priceUsd: number;
  status: "live" | "delisted" | "sold_pending_payout" | "sold_paid";
  listedAt: number;
  soldAt?: number;
  payoutTx?: string; // Base tx that paid the member their CC-fill proceeds
  ripAt?: number; // when the card was RIPPED — CC's 72h buyback follows this, not the resale
  txSig: string;
  name?: string;
  image?: string;
  back?: string; // card back art — without it the 3D card mirrors the front
  insuredUsd?: number;
};

// ---- SCALPERS POINTS (airdrop scoreboard) ----
// Every gacha buy, every HYPER PACK play, every SLABZ scratch ticket and every Grail
// Break hit earns points; the /leaderboard route aggregates all four and the airdrop
// ranks off that exact list. Rates MUST match SOLANA/lib/points.ts — otherwise the page
// would display different numbers than the leaderboard pays on.
//
// The rates are deliberate, not arbitrary:
//   - Gacha rips are a pass-through of CC's price (no markup) -> the BASELINE: 10 pts/$1.
//     Spend scales the score by itself: a $25 Starter is 250 pts, a $1,000 Grail pack 10,000.
//   - HYPER plays run against posted odds (blended ~70-80% RTP) — a hyper dollar is worth
//     more to the protocol than a gacha dollar, so it earns 1.5x: 15 pts/$1. Points accrue
//     at TICKET PURCHASE (win, lose or cash-out — the player paid either way).
//   - SLABZ scratch tickets run against posted odds too (~75% RTP at launch) — the same
//     house-edge premium as HYPER applies: 15 pts/$1, accrued at ticket purchase regardless
//     of outcome. Free compliance tickets have priceUsdc 0, so they add $0.
//   - Grail hits are paid in $SCALPERS (burned), which has no USD price pre-launch ->
//     flat 250 pts/hit, anchored at "one hit ~ one Starter pack". Revisit once the token trades.
export const POINTS_PER_USD_RIPPED = 10; // gacha: 10 pts per $1 paid
export const POINTS_PER_USD_HYPER = 15; // hyper: 15 pts per $1 paid (house-edge premium)
export const POINTS_PER_USD_SLABZ = 15; // slabz: 15 pts per $1 paid (posted-odds premium, like hyper)
export const POINTS_PER_GRAIL_HIT = 250; // grail: flat per hit (token-priced, not USD)

export type RipPointsEntry = { user: string; ripPoints: number; rips: number; spentUsd: number; lastAt?: number };

/** A user-filed support request (Support modal → durable store → admin page). */
export type SupportTicket = {
  id: string;
  at: number;
  wallet?: string;
  contact?: string; // email / telegram / discord — whatever they left
  category: "rip" | "payment" | "card" | "listing" | "other";
  message: string;
  status: "open" | "closed";
};

/** A request to ship the REAL slab out of CC's vault (Redeem → pay → we do CC by hand).
 *
 *  Lifecycle:  awaiting_payment → paid → escrowed → shipped
 *  (→ cancelled from awaiting_payment; → manual_review whenever money moved but the
 *  mirror didn't, which is the only state a human MUST resolve before shipping.)
 *
 *  Unlike SupportTicket this record holds PII (a real name + home address) and gates a
 *  payment, so: `wallet` is required (not optional), every write goes through the
 *  updatedAt-merge in persistRedemptions(), and payment→escrow is guarded by the
 *  redeem-paid sagaId set rather than by this record's own status field. */
export type RedemptionShip = {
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

export type RedemptionRequest = {
  id: string;
  at: number;
  updatedAt: number; // drives the merge on concurrent writes — see persistRedemptions()
  wallet: string; // Base address that owns the mirror; verified against ownerOf at intake
  cardMint: string; // Solana mint of the real card
  mirrorTokenId: string;
  cardName: string;
  insuredUsd: number;
  quote: RedemptionQuote; // frozen at request time — what the user actually agreed to pay
  ship: RedemptionShip;
  sagaId: string; // the Intake deposit tag; also the key in redeem-paid.json
  status: "awaiting_payment" | "paid" | "escrowed" | "shipped" | "cancelled" | "manual_review";
  paidAt?: number;
  escrowTx?: string;
  trackingRef?: string;
  note?: string;
};

// ---------------------------------------------------------------------------
// PACK BATTLES — N players each buy the same pack; every pack is ripped; the
// highest-insured-value card takes ALL the cards.
// ---------------------------------------------------------------------------

/** One claimed seat. `sagaId` is a rip saga parked as a GIFT (deposit un-swept inside
 *  Intake) whose mirror recipient is the TREASURY — so mid-battle no player ever holds a
 *  card ("locked" is custody, not a flag someone could bypass), and an unfilled battle
 *  refunds cleanly because the money never moved. */
/** One slab as it appears on a holder's public profile — display data only, no saga internals. */
export type HolderSlab = {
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

export type BattleSeat = {
  wallet: string; // Base address that claimed (and pays for) the seat
  sagaId: string;
  claimedAt: number;
  ripState?: string; // last observed saga state — feeds the arena UI
  card?: { mint: string; name: string; rarity: string; insuredUsd: number; image?: string; back?: string; gradeCompany?: string; grade?: string; gradeNum?: string };
  tokenId?: string; // the minted mirror, held by the treasury until settle
  autoSoldUsd?: number; // TURBO: the pull cashed out at CC buyback — this much USDG joined the pot
  settleTx?: string; // transfer to the winner (settled) or back to this payer (void)
  refunded?: boolean;
};

export type Battle = {
  id: string; // unguessable — doubles as the bearer link for private battles (gift-token pattern)
  createdAt: number;
  updatedAt: number; // drives the on-disk merge, same rule as redemptions
  expiresAt: number; // unfilled past this → every paid seat auto-refunds
  creator: string;
  machineSlug: string;
  priceUsd: number; // CC base price, frozen at creation (server-priced, never client-supplied)
  depositUsdc: string; // atomic units per seat = base + bridge buffer, frozen
  feeBps: number; // battle-fee switch, frozen per battle. Always 0 until fee plumbing lands —
  // charging it needs a fee leg in the FUND_RIP sweep, not just arithmetic here.
  seatsTotal: number; // 2..4 (4 columns is the arena's UI ceiling, same as the case-battle sites)
  visibility: "public" | "private";
  /** TURBO battle: decided at creation when the machine has no regular stock but turbo fills.
   *  Rips run turbo (a Common cashes out at CC buyback, credited to the TREASURY — battle
   *  sagas' user.base IS the treasury), and settlement pays the winner the cash pot on top
   *  of any slabs that still landed. Frozen at creation — joiners see it before paying. */
  turbo?: boolean;
  cashPotUsd?: number; // summed auto-sold buybacks — what the winner was paid in USDG
  cashPayoutTx?: string; // the one idempotent treasury->winner USDG transfer
  status: "open" | "ripping" | "settling" | "settled" | "void" | "expired" | "cancelled";
  seats: BattleSeat[]; // claim order; seats.length <= seatsTotal
  /** Freed unpaid claims. Kept (not deleted) so a deposit that lands AFTER the seat was
   *  freed is still found parked and refunded — losing track of it would strand real money. */
  droppedSeats?: { wallet: string; sagaId: string }[];
  ripCursor: number; // which seat is ripping (strictly sequential — CC caps pending packs per player)
  rippingAt?: number;
  probeFailSince?: number; // machine-down retry window during ripping
  winnerSeat?: number;
  winnerWallet?: string;
  tieBreak?: string; // set when the sha256 tie-break decided it — recomputable by anyone
  resolved?: boolean; // terminal battles: all refunds/returns done, tick can skip
  note?: string;
};

/** Highest insured value wins; ties break on sha256(battleId | sorted mints) — the mints were
 *  fixed by CC's own VRF before anyone (us included) knew the values, so the tie-break is
 *  deterministic, publicly recomputable, and steerable by nobody. Never a pot split: the
 *  industry convention is a fair random tie-break, and splitting N cards doesn't divide. */
export function pickBattleWinner(
  battleId: string,
  cards: { mint: string; insuredUsd: number }[]
): { winnerSeat: number; tieBreak?: string } {
  if (!cards.length) throw new Error("no cards to judge");
  const max = Math.max(...cards.map((c) => c.insuredUsd));
  const tied = cards.map((c, i) => ({ c, i })).filter((x) => x.c.insuredUsd === max);
  if (tied.length === 1) return { winnerSeat: tied[0]!.i };
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const nodeCrypto = require("node:crypto") as typeof import("node:crypto");
  const digest = nodeCrypto
    .createHash("sha256")
    .update(`${battleId}|${cards.map((c) => c.mint).sort().join(",")}`)
    .digest();
  const pick = Number(digest.readBigUInt64BE(0) % BigInt(tied.length));
  return {
    winnerSeat: tied[pick]!.i,
    tieBreak: `${tied.length}-way tie at $${max} → sha256(battle|mints)=0x${digest.toString("hex").slice(0, 16)}… → seat ${tied[pick]!.i}`,
  };
}

/** A gift pack: the buyer pays now, a claim-link goes to a friend, the friend claims it (binds
 *  it to their wallet) and opens it whenever — the rip only runs at open time. The card is
 *  undetermined until then. The token is the bearer secret in the link; the saga (sagaId) holds
 *  the money in awaiting_open until REDEEM. Live status is DERIVED from the saga state. */
export type GiftRecord = {
  token: string; // bearer claim secret (in the link)
  sagaId: string; // the underlying rip saga (parked at awaiting_open until opened)
  machineSlug: string;
  payer: string; // who bought it (Base addr) — gets the refund on expiry
  amountUsd: number;
  name?: string; // machine display name (claim page / nav)
  image?: string; // pack art (claim page / nav)
  // WHO MAY CLAIM (set at create, mutually exclusive; neither => bearer, anyone with the link):
  boundWallet?: string; // only this Base address can claim/open
  boundXHandle?: string; // only the verified owner of this X @handle (lowercased, no @) can claim
  claimedBy?: string; // recipient wallet once claimed (then only they can open it)
  createdAt: number;
  expiresAt: number; // unopened past this -> auto-reclaimed (payer refunded)
};
/** Derived gift status, never stored: funding (awaiting deposit) -> unclaimed -> claimed ->
 *  opening -> opened; or reclaimed (expired + refunded). */
export type GiftStatus = "funding" | "unclaimed" | "claimed" | "opening" | "opened" | "reclaimed";

export class Worker {
  readonly engines: LiveEngines;
  private readonly cfg: LiveConfig;
  private readonly log: (l: string) => void;
  private unwatch?: () => void;
  private unwatchFletcher?: () => void;
  private readonly metaCache = new Map<string, Record<string, unknown>>();
  private readonly metaCachePath: string;

  constructor(cfg: LiveConfig, opts: WorkerOpts = {}) {
    this.cfg = cfg;
    this.log = opts.log ?? (() => {});
    this.engines = buildLiveEngines(cfg, this.log);
    // DISK-BACKED metadata cache: explorers crawl tokenURI exactly when we're least ready
    // (fresh mint, fresh redeploy). Persisting the cache makes /meta instant from first boot
    // second — metadata is immutable post-mint, so a stale entry can't lie.
    this.metaCachePath = `${cfg.dataDir}/meta-cache.json`;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const fs = require("node:fs") as typeof import("node:fs");
      if (fs.existsSync(this.metaCachePath)) {
        const m = JSON.parse(fs.readFileSync(this.metaCachePath, "utf8")) as Record<string, Record<string, unknown>>;
        for (const [k, v] of Object.entries(m)) this.metaCache.set(k, v);
      }
    } catch (e) {
      this.log(`meta cache load failed (continuing cold): ${String(e).slice(0, 100)}`);
    }
  }

  private persistMetaCache(): void {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const fs = require("node:fs") as typeof import("node:fs");
      const tmp = `${this.metaCachePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.metaCache)));
      fs.renameSync(tmp, this.metaCachePath); // atomic, same pattern as the saga stores
    } catch (e) {
      this.log(`meta cache persist failed: ${String(e).slice(0, 100)}`);
    }
  }

  /** Start a RIP saga in `await_deposit`; the deposit watcher confirms it later. */
  async startRip(input: RipInput): Promise<void> {
    await this.engines.rip.start(input);
    this.log(`startRip ${input.id} -> await_deposit`);
  }

  /** Start a SELL saga (escrow -> CC buyback -> pay the user). AUTH: the caller must OWN the
   *  mirror — without this check anyone knowing public token ids could trigger a sale with
   *  the payout routed to THEIR address. */
  async startSell(input: SellInput): Promise<void> {
    const { Contract } = await import("ethers");
    const mc = new Contract(this.cfg.mirror.address, ["function ownerOf(uint256) view returns (address)"], this.cfg.evm.signer) as unknown as {
      ownerOf(id: string | bigint): Promise<string>;
    };
    const owner = await mc.ownerOf(input.mirrorTokenId.toString());
    if (owner.toLowerCase() !== input.user.base.toLowerCase()) {
      throw new Error(`sell ${input.id}: caller ${input.user.base} does not own mirror #${input.mirrorTokenId}`);
    }
    await this.engines.sell.start(input);
    this.log(`startSell ${input.id}`);
  }

  /** Poll a sell by sagaId — the frontend calls this until status==="done" (paid) or "manual". */
  async sellStatus(id: string): Promise<
    | { found: false }
    | { found: true; id: string; state: string; status: "running" | "done" | "manual"; payoutTx?: string; error?: string }
  > {
    const inst = await this.engines.sellStore.load(id);
    if (!inst) return { found: false };
    return {
      found: true,
      id: inst.id,
      state: String(inst.state),
      status: inst.status,
      payoutTx: inst.ctx.payout?.txHash,
      error: inst.ctx.error,
    };
  }

  /** CC's live instant-buyback quote for a card we custody (USDC base units, JSON-safe).
   *  The SELL saga refuses to pay MORE than CC actually pays us — so the frontend must
   *  send exactly this quote. */
  async sellQuote(cardMint: string): Promise<{ available: boolean; amountUsdc: string }> {
    const q = await this.engines.deps.cc.buybackAvailable({ cardMint });
    return { available: q.available, amountUsdc: q.amountUsdc.toString() };
  }

  /** Poll a rip by sagaId — the frontend calls this until status==="done" (mirror minted)
   *  or "manual". Returns only public, JSON-safe fields. */
  async ripStatus(id: string): Promise<RipStatus> {
    const inst = await this.engines.ripStore.load(id);
    if (!inst) return { found: false };
    return {
      found: true,
      id: inst.id,
      state: String(inst.state),
      status: inst.status,
      machineSlug: inst.ctx.machineSlug,
      at: inst.ctx.startedAt,
      paidUsd: inst.ctx.pricePaidUsdc !== undefined ? Number(inst.ctx.pricePaidUsdc) / 1e6 : undefined,
      card: sanitizeCard(inst.ctx.card),
      mirror: inst.ctx.mirror ? { tokenId: inst.ctx.mirror.tokenId.toString(), txHash: inst.ctx.mirror.txHash } : undefined,
      // On the turbo auto-sell path the saga stores the buyback-payout tx in ctx.refund (it reuses that
      // field for the credit-to-user). For an auto_sold rip this IS the Robinhood tx that paid the user.
      payoutTx: inst.state === "auto_sold" ? inst.ctx.refund?.txHash : undefined,
      error: inst.ctx.error,
    };
  }

  /** REFERRAL PAYOUTS: wire each completed referral rip's 1% to its creator on Robinhood, exactly once.
   *  Funded by the buyer's +1% deposit (which sweeps to the treasury). Idempotent via a persisted
   *  paid-set + the payout store's idemKey, so a creator is never paid twice. Runs on the tick. */
  async payReferralFees(): Promise<void> {
    const all = this.engines.ripStore.list?.() ?? [];
    for (const i of all) {
      const fee = i.ctx.referralFeeUsdc;
      if ((i.state !== "completed" && i.state !== "auto_sold") || !i.ctx.referrer || !fee || BigInt(fee) <= 0n) continue;
      if (isReferralPaid(i.id)) continue;
      try {
        const r = await this.engines.deps.wallet.sendUsdc({ chain: "base", to: i.ctx.referrer, amount: BigInt(fee), idemKey: `ref:${i.id}` });
        markReferralPaid(i.id);
        this.log(`REFERRAL: paid ${(Number(fee) / 1e6).toFixed(4)} USDG to ${i.ctx.referrer.slice(0, 8)}… (rip ${i.id.slice(0, 10)}…) ${r.txHash.slice(0, 12)}…`);
      } catch (e) {
        this.log(`referral payout ${i.id.slice(0, 10)}… failed (retry next tick): ${String(e).slice(0, 120)}`);
      }
    }
  }

  /** Global "Recent Openings" feed — the most recent packs ripped on SCALPERS across ALL
   *  users (kept or turbo-sold), newest first. Only OUR openings, never CC's global activity.
   *  Lightweight + JSON-safe. */
  /** Memoized on-chain card lookups for openings whose stored record is incomplete (legacy
   *  turbo rows saved placeholder names and no art before parseWon landed). */
  private readonly openingMetaCache = new Map<string, { name?: string; image?: string; back?: string; rarity?: string }>();
  private readonly cardByMintCache = new Map<string, { name?: string; image?: string; back?: string; valueUsd: number; grade?: string; year?: string; attrs: Record<string, string> }>();

  /** Saga ids the auto-heal sweep has already acted on this process — one attempt per saga per
   *  worker lifetime, so a genuinely-stuck saga (alerted) doesn't re-fire every 45s tick. A
   *  success leaves manual_review (not re-scanned); a restart re-attempts once more. */
  private readonly healAttempted = new Set<string>();

  async recentOpenings(limit = 500): Promise<
    Array<{ mint: string; name: string; image?: string; back?: string; rarity?: string; valueUsd: number; who: string; at?: number; packUsd?: number; turbo?: boolean; via?: string; mirrorTx?: string }>
  > {
    type OpeningRow = { mint: string; name: string; image?: string; back?: string; rarity?: string; valueUsd: number; who: string; at?: number; packUsd?: number; turbo?: boolean; via?: string; mirrorTx?: string };
    const all = this.engines.ripStore.list?.() ?? [];
    const rows = all
      .filter((i) => (i.state === "completed" || i.state === "auto_sold") && i.ctx.card)
      .map((i): OpeningRow => {
        const c = sanitizeCard(i.ctx.card)!;
        const paid = i.ctx.pricePaidUsdc !== undefined ? Number(i.ctx.pricePaidUsdc) / 1e6 : 0;
        return {
          mint: c.mint,
          name: c.name,
          image: c.image,
          back: c.back,
          rarity: c.rarity,
          valueUsd: c.insuredUsd || paid,
          who: i.ctx.user?.base ?? "",
          at: i.ctx.startedAt,
          // Which pack it came out of — the price paid for the rip. Marketplace buys
          // (machineSlug "") are not pack pulls, so they carry no pack price.
          packUsd: i.ctx.machineSlug && paid > 0 ? paid : undefined,
          turbo: i.state === "auto_sold" || undefined,
          via: i.ctx.via, // "x" => opened via the X bot (the feed shows a badge)
          // The Robinhood-chain mirror-mint tx — the on-chain receipt. Absent for auto_sold pulls
          // (Commons that cashed out instantly never minted a mirror), so the caption drops the link.
          mirrorTx: i.ctx.mirror?.txHash,
        };
      })
      // Drop rows without a real Solana mint (32-44 base58 chars) — leftover mock/harness
      // records from the early history migration can't resolve to a card and never heal.
      .filter((o) => o.who && o.mint.length >= 32)
      .sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
      .slice(0, limit);
    // SELF-HEAL legacy rows: placeholder name / missing art -> resolve the real card from the
    // chain (Metaplex metadata via the mint), memoized so each mint is fetched at most once.
    for (const o of rows) {
      const placeholderName = !o.name || /instantly sold|^Common card$|^Graded Card$/i.test(o.name);
      // Heal when art OR the card BACK is missing: the CC gacha reveal often carries only the front
      // (files[0]); the on-chain lookup below has both (files[1] = back), so pulls get a real reverse
      // instead of the branded placeholder. Cards already complete (name+front+back) skip the fetch.
      if (o.image && o.back && !placeholderName) continue;
      let m = this.openingMetaCache.get(o.mint);
      if (!m) {
        try {
          const sol = await this.solanaNftMeta(o.mint);
          m = { name: sol.name, image: sol.image, back: sol.back, rarity: sol.rarity };
          this.openingMetaCache.set(o.mint, m); // only memoize successes — an RPC blip retries next request
        } catch {
          m = {};
        }
      }
      if (placeholderName && m.name) o.name = m.name;
      o.image = o.image || m.image;
      o.back = o.back || m.back;
      o.rarity = o.rarity || m.rarity;
    }
    return rows;
  }

  /** Per-user points from GACHA rips (terminal: kept or turbo-sold) — the rip half of the
   *  /leaderboard aggregation. Marketplace buys (machineSlug === "") earn nothing: points
   *  reward ripping and playing, not trading. JSON-safe. */
  pointsLeaderboard(excludeIds?: ReadonlySet<string>): RipPointsEntry[] {
    const byUser = new Map<string, RipPointsEntry>();
    for (const i of this.engines.ripStore.list?.() ?? []) {
      if (i.state !== "completed" && i.state !== "auto_sold") continue;
      if (!i.ctx.machineSlug) continue; // a marketplace buy, not a gacha rip
      // A HYPER win is fulfilled through a rip saga in the WINNER's name (hyperSagaId) —
      // the player already earned hyper points on the ticket; the prize rip is free and
      // must not double-count as a gacha buy.
      if (excludeIds?.has(i.id)) continue;
      const who = i.ctx.user?.base?.toLowerCase();
      if (!who) continue;
      const paidUsd = i.ctx.pricePaidUsdc !== undefined ? Number(i.ctx.pricePaidUsdc) / 1e6 : 0;
      const e = byUser.get(who) ?? { user: who, ripPoints: 0, rips: 0, spentUsd: 0 };
      e.ripPoints += Math.round(paidUsd * POINTS_PER_USD_RIPPED);
      e.rips += 1;
      e.spentUsd += paidUsd;
      if ((i.ctx.startedAt ?? 0) > (e.lastAt ?? 0)) e.lastAt = i.ctx.startedAt;
      byUser.set(who, e);
    }
    return [...byUser.values()];
  }

  /** A user's rip history (terminal outcomes) — the durable source of truth the frontend
   *  hydrates its inventory from. Survives any browser crash/refresh. JSON-safe. */
  async ripsForUser(base: string): Promise<Array<Exclude<RipStatus, { found: false }>>> {
    const all = this.engines.ripStore.list?.() ?? [];
    const mine = all.filter(
      (i) =>
        i.ctx.user?.base?.toLowerCase() === base.toLowerCase() &&
        (i.state === "completed" || i.state === "auto_sold")
    );
    const fromHistory: Array<Exclude<RipStatus, { found: false }>> = mine.map((inst) => ({
      found: true as const,
      id: inst.id,
      state: String(inst.state),
      status: inst.status,
      machineSlug: inst.ctx.machineSlug,
      at: inst.ctx.startedAt,
      paidUsd: inst.ctx.pricePaidUsdc !== undefined ? Number(inst.ctx.pricePaidUsdc) / 1e6 : undefined,
      card: sanitizeCard(inst.ctx.card),
      mirror: inst.ctx.mirror ? { tokenId: inst.ctx.mirror.tokenId.toString(), txHash: inst.ctx.mirror.txHash } : undefined,
      error: inst.ctx.error,
    }));
    // Merge with ON-CHAIN ownership (the durable truth): mirrors this worker never saw —
    // minted by another instance, restored state, transfers — still show up. History wins
    // on collisions (it carries rarity/back the chain path may lack). And the INVERSE: a
    // history entry whose mirror this user NO LONGER owns (member-buy, transfer) is tagged
    // mirrorGone — the chain, not our bookkeeping, decides what someone holds. The activity
    // feed keeps the rip; the inventory drops the card.
    try {
      const chainMirrors = await this.onChainMirrors(base);
      const owned = new Set(chainMirrors.map((m) => m.mirror?.tokenId).filter(Boolean));
      const seen = new Set(fromHistory.map((r) => r.mirror?.tokenId).filter(Boolean));
      for (const m of chainMirrors) {
        if (!seen.has(m.mirror?.tokenId)) fromHistory.push(m);
      }
      for (const r of fromHistory) {
        if (r.mirror?.tokenId && !owned.has(r.mirror.tokenId)) {
          (r as { mirrorGone?: boolean }).mirrorGone = true;
        }
      }
    } catch (e) {
      this.log(`ripsForUser: on-chain mirror scan failed: ${String(e).slice(0, 100)}`);
    }
    // NOTE: sold cards are NOT filtered here — the activity feed needs the full history
    // ("ripped → sold"). The frontend excludes sold mints from the INVENTORY grid using the
    // /sells list.
    return fromHistory;
  }

  /** ONE-SHOT history migration between instances/disks: merge raw FileStore snapshots
   *  (rip/sell) without clobbering existing ids. Token-gated at the route. */
  importHistory(rip?: string, sell?: string): { rips: number; sells: number } {
    return {
      rips: rip ? this.engines.ripStore.mergeRaw(rip) : 0,
      sells: sell ? this.engines.sellStore.mergeRaw(sell) : 0,
    };
  }

  /** OPERATOR: re-attempt the mirror mint of a manual_review rip (token-gated at the route).
   *  Only valid for mint-stage escalations — we hold a real, un-sold card and no mirror
   *  exists (e.g. the recycled-stock conflict the adapter now resolves by transferring the
   *  treasury-parked mirror). The reducer enforces the same guards; anything else no-ops. */
  async retryRipMint(id: string): Promise<{ ok: boolean; state: string; error?: string }> {
    const inst = await this.engines.ripStore.load(id);
    if (!inst) return { ok: false, state: "not_found", error: "unknown rip saga" };
    if (inst.state !== "manual_review") {
      return { ok: false, state: String(inst.state), error: `rip is ${String(inst.state)} — only manual_review can be retried` };
    }
    if (!inst.ctx.card || inst.ctx.card.autoSold || inst.ctx.mirror || inst.ctx.refund) {
      return { ok: false, state: String(inst.state), error: "not a mint-stage escalation (no held card, or already mirrored/refunded/auto-sold)" };
    }
    this.log(`retryRipMint ${id} — re-attempting MINT_MIRROR for ${inst.ctx.card.mint}`);
    const after = await this.engines.rip.dispatch(id, { type: "RETRY_MINT" });
    return { ok: after.state === "completed", state: String(after.state), error: after.ctx.error };
  }

  /** OPERATOR: re-drive a payout-stuck sell (token-gated at the route). Only valid for a
   *  manual_review sell where CC already bought the card (proceeds held on Solana) but the
   *  bridge-back/pay to the user failed — e.g. the relay Solana hex-decode bug. Re-issues
   *  PAY_USER, which the fixed bridge now completes. The reducer guards; anything else no-ops
   *  (already paid or no proceeds -> nothing happens, never double-pays). */
  async retrySellPayout(id: string): Promise<{ ok: boolean; state: string; error?: string }> {
    const inst = await this.engines.sellStore.load(id);
    if (!inst) return { ok: false, state: "not_found", error: "unknown sell saga" };
    if (inst.state !== "manual_review") {
      return { ok: false, state: String(inst.state), error: `sell is ${String(inst.state)} — only manual_review can be retried` };
    }
    if (inst.ctx.payout) {
      return { ok: false, state: String(inst.state), error: "already paid" };
    }
    // BUYBACK-STAGE stall: the mirror is escrowed but CC's buyback failed (e.g. CC Solana RPC
    // 503) so no proceeds exist. Re-drive the buyback (idempotent: the card was never sold).
    if (inst.ctx.escrow && !inst.ctx.proceeds) {
      this.log(`retrySellPayout ${id} — re-driving BUYBACK_CC (buyback-stage stall) for ${inst.ctx.cardMint}`);
      const after = await this.engines.sell.dispatch(id, { type: "RETRY_BUYBACK" });
      return { ok: after.state === "completed", state: String(after.state), error: after.ctx.error };
    }
    if (!inst.ctx.proceeds) {
      return { ok: false, state: String(inst.state), error: "not retryable (no escrowed mirror and no held proceeds)" };
    }
    this.log(`retrySellPayout ${id} — re-issuing PAY_USER for ${inst.ctx.cardMint} (owe user ${Number(inst.ctx.quoteUsdc) / 1e6} USDG)`);
    const after = await this.engines.sell.dispatch(id, { type: "RETRY_PAYOUT" });
    return { ok: after.state === "completed", state: String(after.state), error: after.ctx.error };
  }

  /** OPERATOR: refund a FUND-STAGE manual_review rip whose deposit never left Intake
   *  (token-gated at the route). The authoritative guard is ON-CHAIN: Intake.held(sagaId)
   *  must still hold the deposit — if the sweep actually landed (held == 0) this refuses,
   *  because the money is no longer in Intake and needs the bridge-back path instead.
   *  Intake.refund pays the ORIGINAL PAYER, enforced by the contract — this route cannot
   *  redirect funds anywhere else. The saga records the refund via INTAKE_REFUNDED (the
   *  reducer re-checks the same guards; anything else no-ops). */
  async refundRipDeposit(id: string): Promise<{ ok: boolean; state: string; txHash?: string; error?: string }> {
    const inst = await this.engines.ripStore.load(id);
    if (!inst) return { ok: false, state: "not_found", error: "unknown rip saga" };
    // Two refundable shapes: a fund-stage manual_review, or an ABANDONED await_deposit — the
    // deposit landed on-chain but the confirmation was missed (crash) and the saga slept while
    // Intake held the money. The 24h age gate keeps live rips (which resolve in minutes, and
    // whose seat claims free in 10) out of reach; the held() check below stays authoritative.
    const abandoned = inst.state === "await_deposit" && Date.now() - (inst.ctx.startedAt ?? 0) > 24 * 3_600_000;
    // "refunding" = a REFUND_USER that stalled (e.g. a nonce collision) with the deposit still
    // in Intake — the held() check below stays authoritative and keeps the refund exactly-once.
    if (inst.state !== "manual_review" && inst.state !== "refunding" && !abandoned) {
      return { ok: false, state: String(inst.state), error: `rip is ${String(inst.state)} — only manual_review, a stalled refunding, or an await_deposit older than 24h can be refunded` };
    }
    if (inst.ctx.funded || inst.ctx.card || inst.ctx.mirror || inst.ctx.refund) {
      return { ok: false, state: String(inst.state), error: "not a fund-stage escalation (already funded/bought/mirrored/refunded) — this route only returns deposits that never left Intake" };
    }
    // LANE-AWARE: a $FLETCHER-paid saga's deposit sits in the FletcherIntake, not the USDG
    // Intake — refunding the wrong contract would report "not in Intake" and strand the tokens.
    const isFletcher = inst.ctx.payLane === "fletcher";
    if (isFletcher && !this.cfg.fletcherIntake) {
      return { ok: false, state: String(inst.state), error: "this saga paid in $FLETCHER but FLETCHER_INTAKE_ADDR is not configured — set it, then retry" };
    }
    const { Contract } = await import("ethers");
    const intake = new Contract(
      isFletcher ? this.cfg.fletcherIntake!.address : this.cfg.intake.address,
      ["function held(bytes32) view returns (uint256)", "function refund(bytes32)"],
      this.cfg.evm.signer
    ) as unknown as { held(id: string): Promise<bigint>; refund(id: string): Promise<{ wait(): Promise<{ hash: string }> }> };
    const held = await intake.held(id);
    if (held === 0n) {
      return { ok: false, state: String(inst.state), error: "deposit is NOT in Intake (already swept or refunded) — reconcile via the bridge-back path, not this route" };
    }
    this.log(`refundRipDeposit ${id} — refunding ${isFletcher ? `${held} wei $FLETCHER` : `${Number(held) / 1e6} USDG`} from ${isFletcher ? "FletcherIntake" : "Intake"} to the original payer`);
    const rcpt = await (await intake.refund(id)).wait();
    // A "refunding" rip already emitted REFUND_USER, so its reducer accepts REFUND_CONFIRMED;
    // a fund-stage manual_review/await_deposit refund uses INTAKE_REFUNDED. Both land "refunded".
    const ev = inst.state === "refunding"
      ? ({ type: "REFUND_CONFIRMED", txHash: rcpt.hash as Hex } as const)
      : ({ type: "INTAKE_REFUNDED", txHash: rcpt.hash as Hex } as const);
    const after = await this.engines.rip.dispatch(id, ev);
    return { ok: after.state === "refunded", state: String(after.state), txHash: rcpt.hash, error: after.ctx.error };
  }

  /** ADMIN one-off: bridge trapped USDC out of the treasury's Solana ATA to Base and send it
   *  to a Base address. SAME proven legs as payoutSoldListings — the durable bridge store's
   *  double-burn guard + the payout store's pinned nonces make BOTH legs exactly-once, so a
   *  retry with the same `tag` is safe (no double-bridge, no double-pay). The Base treasury
   *  covers the tiny CCTP fee, so the recipient receives the full requested amount. Token-gated
   *  at the route. */
  async sweepTreasuryToBase(input: { to: string; amountUsdc: number; tag: string }): Promise<{
    ok: boolean;
    bridgeRef: string;
    payoutTx: string;
    amountUsdc: number;
    to: string;
  }> {
    const amount = BigInt(Math.round(input.amountUsdc * 1_000_000));
    if (amount <= 0n) throw new Error("amountUsdc must be > 0");
    const key = `treasury-sweep:${input.tag}`;
    this.log(`TREASURY SWEEP [${input.tag}]: bridging $${input.amountUsdc} Solana->Base, then sending to ${input.to}`);
    const b = await this.engines.deps.bridge.bridge({ from: "solana", to: "base", amount, idemKey: `${key}:bridge` });
    const r = await this.engines.deps.wallet.sendUsdc({ chain: "base", to: input.to as Hex, amount, idemKey: `${key}:pay` });
    this.log(`✅ TREASURY SWEEP [${input.tag}] DONE: $${input.amountUsdc} -> ${input.to} (bridge ${b.ref.slice(0, 12)}…, pay ${r.txHash.slice(0, 14)}…)`);
    return { ok: true, bridgeRef: b.ref, payoutTx: r.txHash, amountUsdc: input.amountUsdc, to: input.to };
  }


  /** AUTO-HEAL (maintenance tick): resolve every stuck (manual_review) rip with NO human.
   *   - mint-stage (we hold a real card, no mirror): RETRY_MINT — the adapter hands over a
   *     treasury-parked mirror from a recycled re-pull instead of conflicting.
   *   - buy-stage (funded, no card): AUTO_REFUND — bridge the swept USDC back + refund the user.
   *  Each saga is attempted at most once per process (healAttempted) so a genuinely-stuck one
   *  doesn't re-fire each tick; the dispatches are idempotent regardless (bridge/payout stores).
   *  Guarantee: a paid user ALWAYS ends with a card or a refund — never silently stranded. */
  async healStuckRips(): Promise<void> {
    // Operator override: saga ids settled OUTSIDE the saga (e.g. manually refunded from the
    // treasury) must never be auto-re-driven — completing them would double-spend. Comma-
    // separated env; survives restarts, which is exactly when the heal re-attempts.
    const skip = new Set(
      (process.env.HEAL_SKIP_IDS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
    );
    const stuck = (this.engines.ripStore.list?.() ?? []).filter((i) => i.state === "manual_review");
    for (const inst of stuck) {
      if (skip.has(inst.id.toLowerCase())) continue; // settled off-chain — a human said hands off
      if (this.healAttempted.has(inst.id)) continue;
      const c = inst.ctx;
      const mintStage = c.card && !c.card.autoSold && !c.mirror && !c.refund;
      const buyStage = c.funded && !c.card && !c.mirror && !c.refund;
      // Fund-stage: FUND_RIP failed at the sweep or the bridge (e.g. treasury float too thin
      // for deBridge's margin — 2026-08-26). Re-drive it forward; the executor's sweep leg is
      // idempotent. Age-gated to 48h so ancient escalations stay with a human (completing a
      // weeks-old rip out of nowhere would surprise everyone; those get operator refunds).
      const fundStage =
        !mintStage && !buyStage &&
        !c.funded && !c.card && !c.mirror && !c.refund &&
        Date.now() - (c.startedAt ?? 0) < 48 * 3_600_000;
      if (!mintStage && !buyStage && !fundStage) continue; // turbo-credit / other escalations stay with a human
      this.healAttempted.add(inst.id);
      const kind = mintStage ? "mint" : buyStage ? "refund" : "fund";
      try {
        this.log(`AUTO-HEAL ${inst.id} (${kind}) — ${mintStage ? "retrying mirror mint" : buyStage ? "bridging back + refunding the user" : "re-driving the fund/bridge leg"}`);
        const after = await this.engines.rip.dispatch(
          inst.id,
          mintStage ? { type: "RETRY_MINT" } : buyStage ? { type: "AUTO_REFUND" } : { type: "RETRY_FUND" }
        );
        const ok = after.state === "completed" || after.state === "refunded";
        this.log(`AUTO-HEAL ${inst.id} (${kind}) -> ${String(after.state)}${ok ? " ✓" : ""}`);
      } catch (e) {
        // Re-allow a retry next tick on a transient dispatch error (RPC blip, bridge timeout).
        this.healAttempted.delete(inst.id);
        this.log(`AUTO-HEAL ${inst.id} (${kind}) failed this tick: ${String(e).slice(0, 120)}`);
      }
    }
  }

  /** A user's instant-sell history (terminal outcomes) for the activity feed. JSON-safe. */
  async sellsForUser(base: string): Promise<
    Array<{ id: string; state: string; status: string; at?: number; cardName?: string; cardMint: string; payoutUsd: number }>
  > {
    return (this.engines.sellStore.list?.() ?? [])
      .filter(
        (i) =>
          i.ctx.user?.base?.toLowerCase() === base.toLowerCase() &&
          (i.state === "completed" || i.state === "aborted" || i.state === "manual_review")
      )
      .map((i) => ({
        id: i.id,
        state: String(i.state),
        status: i.status,
        at: i.ctx.startedAt,
        cardName: i.ctx.cardName,
        cardMint: i.ctx.cardMint,
        payoutUsd: Number(i.ctx.quoteUsdc) / 1e6,
      }));
  }

  /** Public trading PnL for a wallet. Three honest parts, never just "sold − spent":
   *   spent    = paid to acquire cards (rips, targeted CC-listing buys, marketplace resales
   *              bought, offers accepted)
   *   realized = cash actually received back (instant-sells that paid out, turbo cash-outs,
   *              marketplace resales sold)
   *   holding  = current value of slabs still held — CC INSURED value, an estimate, NOT a
   *              locked sell price (the 72h buyback window may have closed on older cards)
   *   net      = realized + holding − spent
   *  Each flow is attributed to the RIGHT wallet from its own store (a resale credits the
   *  seller and debits the buyer; a gift touches neither side's trading PnL). Reads the
   *  in-memory saga stores (no on-chain scan) + the 5-min-cached holders index, so it's
   *  cheap enough to fold into every profile load.
   *  NOT yet reflected (known v1 gaps): battle entries/winnings run under the treasury wallet,
   *  so a battle's spend/pot isn't attributed to players; a card WON in a battle or RECEIVED
   *  as a gift still shows in Holding (it is genuinely owned) with no matching spend. */
  async walletPnl(wallet: string): Promise<{
    spentUsd: number;
    realizedUsd: number;
    holdingUsd: number;
    netUsd: number;
    packs: number;
    sales: number;
  }> {
    const base = wallet.toLowerCase();
    let spent = 0;
    let realized = 0;
    let packs = 0;
    let sales = 0;

    // Rips (random packs) + targeted CC-listing buys. Gifts are excluded entirely: a gift the
    // wallet SENT was never its position to trade, and a gift RECEIVED was never its purchase
    // (the card still shows in Holding as owned). Skipping the saga avoids charging the
    // recipient — whose user.base the gift saga becomes — for money the gifter paid.
    for (const inst of this.engines.ripStore.list?.() ?? []) {
      if (inst.ctx.gift) continue;
      if (inst.ctx.user?.base?.toLowerCase() !== base) continue;
      if (inst.state !== "completed" && inst.state !== "auto_sold") continue;
      if (inst.ctx.pricePaidUsdc !== undefined) spent += Number(inst.ctx.pricePaidUsdc) / 1e6;
      if (!inst.ctx.listing) packs += 1; // only random packs count as "packs ripped"
      // turbo cash-out: the pull was instantly sold back to CC for USDC at rip time
      if (inst.ctx.card?.autoSold) {
        const cash = Number(inst.ctx.card.autoSoldUsd) || 0;
        if (cash > 0) {
          realized += cash;
          sales += 1;
        }
      }
    }

    // explicit instant-sells that ACTUALLY paid out (a manual_review/aborted sell never did)
    for (const inst of this.engines.sellStore.list?.() ?? []) {
      if (inst.ctx.user?.base?.toLowerCase() !== base) continue;
      if (inst.state !== "completed") continue;
      realized += Number(inst.ctx.quoteUsdc) / 1e6;
      sales += 1;
    }

    // marketplace resales (member-buy): buyer's ask is spend, seller's ask is realized proceeds
    for (const inst of this.engines.memberBuyStore.list?.() ?? []) {
      if (inst.state !== "completed") continue;
      const price = Number(inst.ctx.priceUsdc) / 1e6;
      if (inst.ctx.buyer?.base?.toLowerCase() === base) spent += price;
      if (inst.ctx.seller?.base?.toLowerCase() === base) {
        realized += price;
        sales += 1;
      }
    }

    // accepted offers (buy a specific card by bidding): the bid is spend for the bidder
    for (const inst of this.engines.offerStore.list?.() ?? []) {
      if (inst.state !== "completed") continue;
      if (inst.ctx.user?.base?.toLowerCase() === base) spent += Number(inst.ctx.priceUsd) || 0;
    }

    // current value of slabs still held (CC insured value — an estimate, same figure the
    // profile header shows as "insured value")
    const byOwner = await this.holdersByOwner();
    const holding = (byOwner.get(base) ?? []).reduce((s, x) => s + (x.insuredUsd || 0), 0);

    const cents = (n: number) => Math.round(n * 100) / 100;
    return {
      spentUsd: cents(spent),
      realizedUsd: cents(realized),
      holdingUsd: cents(holding),
      netUsd: cents(realized + holding - spent),
      packs,
      sales,
    };
  }

  /**
   * ERC-721 metadata for a mirror token — what MirrorCard.tokenURI(id) points at, so wallets
   * and explorers show the REAL card (name + art) instead of a blank NFT.
   * Source order: (1) this worker's saga history (has rarity/insured/back),
   * (2) ON-CHAIN: MirrorCard.solanaMint(tokenId) -> the real card's Metaplex metadata ->
   * its hosted JSON — so ANY worker instance can serve ANY token with zero local history.
   */
  async mirrorMeta(tokenId: string): Promise<Record<string, unknown> | undefined> {
    const cached = this.metaCache.get(tokenId);
    if (cached) return cached;

    const inst = (this.engines.ripStore.list?.() ?? []).find((i) => i.ctx.mirror?.tokenId?.toString() === tokenId);
    const card = sanitizeCard(inst?.ctx.card);
    let name = card?.name;
    let image = card?.image;
    let mint = card?.mint;
    const attributes: { trait_type: string; value: string | number }[] = [];
    if (card) {
      attributes.push({ trait_type: "Rarity", value: card.rarity });
      if (card.insuredUsd) attributes.push({ trait_type: "Insured Value (USD)", value: card.insuredUsd });
    }

    if (!mint || !image || !name) {
      try {
        const { Contract } = await import("ethers");
        const mc = new Contract(
          this.cfg.mirror.address,
          ["function solanaMint(uint256) view returns (bytes32)"],
          this.cfg.evm.signer
        ) as unknown as { solanaMint(id: string): Promise<string> };
        const b32 = await mc.solanaMint(tokenId);
        if (b32 && b32 !== "0x" + "0".repeat(64)) {
          // eslint-disable-next-line @typescript-eslint/no-var-requires
          const bs58 = require("bs58") as { encode(b: Buffer | Uint8Array): string };
          const m: string = mint ?? bs58.encode(Buffer.from(b32.slice(2), "hex"));
          mint = m;
          const sol = await this.solanaNftMeta(m);
          name = name || sol.name;
          image = image || sol.image;
          if (!card && sol.attributes) {
            for (const a of sol.attributes) {
              if (a && typeof a === "object" && "trait_type" in a) {
                const v = (a as { value?: unknown }).value;
                if (typeof v === "string" || typeof v === "number") {
                  attributes.push({ trait_type: String((a as { trait_type: unknown }).trait_type), value: v });
                }
              }
            }
          }
        }
      } catch (e) {
        // TRANSIENT (RPC blip) ≠ MISSING (token doesn't exist). A 404 here would be cached by
        // explorers as "permanently no metadata"; throw so the route answers 503 + retry-after.
        this.log(`mirrorMeta ${tokenId}: on-chain fallback failed: ${String(e).slice(0, 120)}`);
        throw new Error(`mirrorMeta ${tokenId}: transient lookup failure`);
      }
    }
    if (!mint) return undefined; // token doesn't exist

    const meta: Record<string, unknown> = {
      name: name || `SCALPERS Mirror #${tokenId}`,
      description: `Base mirror of a real graded card held 1:1 in the SCALPERS vault on Solana. Backing card mint: ${mint}.`,
      image,
      // non-standard but ours: the slab's BACK photo when the saga recorded one — the 3D
      // card views (inventory, Grail Break showcase) render both faces from this.
      ...(card?.back ? { back: card.back } : {}),
      external_url: `https://solscan.io/token/${mint}`,
      attributes: [...attributes, { trait_type: "Backing Solana Mint", value: mint }, { trait_type: "Custody", value: "SCALPERS vault (1:1)" }],
    };
    // Only cache COMPLETE metadata — caching an image-less blip would serve it until the next
    // redeploy (and downstream caches would hold it even longer).
    if (image) {
      this.metaCache.set(tokenId, meta);
      this.persistMetaCache();
    }
    return meta;
  }

  /** Public deploy config the frontend needs (escrow/approval target + contract), plus the
   *  deposit rail (intake/usdg/chainId/vaultRecipient) so browserless agents can self-serve
   *  rips without reading frontend env. All addresses are already public on-chain. */
  workerConfig(): { treasury: string; mirror: string; mover: string; intake: string; usdg: string; chainId: number; vaultRecipient?: string; fletcherIntake?: string; fletcherToken?: string } {
    // mover = the address users grant setApprovalForAll to. The SettlementDesk (a verified
    // contract) when deployed — NEVER the treasury EOA (wallet-security tools rightly flag
    // EOA approvals as a drainer pattern).
    return {
      treasury: this.cfg.treasury,
      mirror: this.cfg.mirror.address,
      mover: this.cfg.desk ?? this.cfg.treasury,
      intake: this.cfg.intake.address,
      usdg: this.cfg.usdc, // USDG on Robinhood Chain (the LiveConfig field predates the rename)
      chainId: 4663,
      ...(process.env.VAULT_ADDRESS ? { vaultRecipient: process.env.VAULT_ADDRESS } : {}),
      // $FLETCHER lane deposit rail (approval target + token) — present only when deployed.
      ...(this.cfg.fletcherIntake ? { fletcherIntake: this.cfg.fletcherIntake.address, fletcherToken: this.cfg.fletcherToken } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // MEMBER LISTINGS — a user lists their card for sale: we list the REAL card on CC's
  // marketplace at their price (treasury signs; it custodies the card). Durable store keyed
  // by cardMint so a future sale is attributed to the right member. NO mock state anywhere.
  // ---------------------------------------------------------------------------
  private listings = new Map<string, MemberListing>();
  private listingsPath = "";

  private loadListings(): void {
    if (this.listingsPath) return; // already loaded
    this.listingsPath = `${this.cfg.dataDir}/listings.json`;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const fs = require("node:fs") as typeof import("node:fs");
      if (fs.existsSync(this.listingsPath)) {
        const m = JSON.parse(fs.readFileSync(this.listingsPath, "utf8")) as Record<string, MemberListing>;
        for (const [k, v] of Object.entries(m)) this.listings.set(k, v);
      }
    } catch (e) {
      throw new Error(`listings store ${this.listingsPath} unreadable — fix/remove before serving: ${String(e)}`);
    }
  }

  private persistListings(): void {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fs = require("node:fs") as typeof import("node:fs");
    // MERGE-write: during a redeploy two instances overlap for ~60-90s, and a stale instance
    // flushing its full in-memory map can erase entries it never loaded (this ate a real
    // listing record on 2026-06-11). Unknown on-disk keys are preserved; our own keys win.
    try {
      if (fs.existsSync(this.listingsPath)) {
        const onDisk = JSON.parse(fs.readFileSync(this.listingsPath, "utf8")) as Record<string, MemberListing>;
        for (const [k, v] of Object.entries(onDisk)) if (!this.listings.has(k)) this.listings.set(k, v);
      }
    } catch {
      /* unreadable on-disk state — our memory map is the best we have */
    }
    const tmp = `${this.listingsPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.listings), null, 2));
    fs.renameSync(tmp, this.listingsPath); // atomic
  }

  // ===================== GIFT PACKS (pay now, friend opens later) =====================
  private gifts = new Map<string, GiftRecord>();
  private giftsPath = "";

  private loadGifts(): void {
    if (this.giftsPath) return;
    this.giftsPath = `${this.cfg.dataDir}/gifts.json`;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const fs = require("node:fs") as typeof import("node:fs");
      if (fs.existsSync(this.giftsPath)) {
        const m = JSON.parse(fs.readFileSync(this.giftsPath, "utf8")) as Record<string, GiftRecord>;
        for (const [k, v] of Object.entries(m)) this.gifts.set(k, v);
      }
    } catch (e) {
      throw new Error(`gifts store ${this.giftsPath} unreadable — fix/remove before serving: ${String(e)}`);
    }
  }
  private persistGifts(): void {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fs = require("node:fs") as typeof import("node:fs");
    try {
      if (fs.existsSync(this.giftsPath)) {
        const onDisk = JSON.parse(fs.readFileSync(this.giftsPath, "utf8")) as Record<string, GiftRecord>;
        for (const [k, v] of Object.entries(onDisk)) if (!this.gifts.has(k)) this.gifts.set(k, v);
      }
    } catch {
      /* unreadable on-disk state — our memory map is the best we have */
    }
    const tmp = `${this.giftsPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.gifts), null, 2));
    fs.renameSync(tmp, this.giftsPath); // atomic
  }

  /** Live gift status DERIVED from the underlying saga state (never stored, so it can't drift). */
  private giftStatusFrom(g: GiftRecord, inst: { state: string } | undefined): GiftStatus {
    if (!inst) return "funding";
    switch (inst.state) {
      case "await_deposit":
        return "funding";
      case "awaiting_open":
        return g.claimedBy ? "claimed" : "unclaimed";
      case "refunded":
        return "reclaimed";
      case "completed":
      case "auto_sold":
        return "opened";
      default:
        return "opening"; // fund_rip / gacha_purchasing / minting_mirror / manual_review
    }
  }
  private ripInst(sagaId: string): { state: string } | undefined {
    return (this.engines.ripStore.list?.() ?? []).find((i) => i.id === sagaId);
  }

  /** Create a gift: start the underlying rip saga in GIFT mode + register a bearer claim token.
   *  The frontend then deposits (tagged with sagaId); on confirm the saga parks at awaiting_open
   *  and the gift becomes claimable. The card is undetermined until the recipient opens it. */
  async createGift(input: {
    id: string;
    payer: string;
    machineSlug: string;
    pricePaidUsdc: string;
    gachaCostUsdc: string;
    vaultRecipient: string;
    name?: string;
    image?: string;
    boundWallet?: string; // lock to a Base address
    boundXHandle?: string; // lock to a verified X @handle
  }): Promise<{ token: string; sagaId: string }> {
    this.loadGifts();
    await this.engines.rip.start({
      id: input.id,
      user: { base: input.payer as Hex },
      machineSlug: input.machineSlug,
      pricePaidUsdc: input.pricePaidUsdc,
      gachaCostUsdc: input.gachaCostUsdc,
      vaultRecipient: input.vaultRecipient,
      gift: true,
      giftPayer: input.payer as Hex, // refunds (expiry / buy-fail) always go to the BUYER
    });
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const crypto = require("node:crypto") as typeof import("node:crypto");
    const token = crypto.randomBytes(18).toString("hex"); // 36-char bearer secret in the link
    const now = Date.now();
    // Normalize bindings (mutually exclusive; wallet wins if both somehow arrive).
    const boundWallet = input.boundWallet && /^0x[0-9a-fA-F]{40}$/.test(input.boundWallet) ? input.boundWallet.toLowerCase() : undefined;
    const boundXHandle = !boundWallet && input.boundXHandle ? input.boundXHandle.trim().replace(/^@/, "").toLowerCase() || undefined : undefined;
    const g: GiftRecord = {
      token,
      sagaId: input.id,
      machineSlug: input.machineSlug,
      payer: input.payer,
      amountUsd: Number(input.pricePaidUsdc) / 1e6,
      name: input.name,
      image: input.image,
      boundWallet,
      boundXHandle,
      createdAt: now,
      expiresAt: now + 30 * 24 * 60 * 60 * 1000, // 30 days
    };
    this.gifts.set(token, g);
    this.persistGifts();
    this.log(`🎁 GIFT created ${token.slice(0, 8)}… saga ${input.id} (${input.machineSlug}) by ${input.payer}${boundWallet ? ` -> wallet ${boundWallet}` : boundXHandle ? ` -> @${boundXHandle}` : " (open link)"}`);
    return { token, sagaId: input.id };
  }

  /** Is `wallet` (with its verified X handle, if any) allowed to claim/open this gift? Enforces
   *  the create-time binding: a wallet-lock, an X-handle-lock, or open (bearer). The xHandle MUST
   *  come from the server-verified wallet↔X link, never the client. */
  private giftBindingAllows(g: GiftRecord, wallet: string, xHandle?: string): { ok: boolean; error?: string } {
    if (g.boundWallet) {
      return g.boundWallet === wallet.toLowerCase()
        ? { ok: true }
        : { ok: false, error: "This gift is reserved for a specific wallet. Connect that wallet to open it." };
    }
    if (g.boundXHandle) {
      return xHandle && xHandle.replace(/^@/, "").toLowerCase() === g.boundXHandle
        ? { ok: true }
        : { ok: false, error: `This gift is reserved for @${g.boundXHandle}. Link that X account to your wallet to claim it.` };
    }
    return { ok: true };
  }

  /** Public claim-page view — NEVER reveals the card (it is undetermined until opened). Exposes
   *  the binding so the page can show "for 0xAB…CD" / "for @elon" and guide the claim. */
  async giftByToken(token: string): Promise<
    | { found: false }
    | { found: true; token: string; machineSlug: string; name?: string; image?: string; amountUsd: number; status: GiftStatus; claimedBy?: string; boundWallet?: string; boundXHandle?: string; expiresAt: number }
  > {
    this.loadGifts();
    const g = this.gifts.get(token);
    if (!g) return { found: false };
    return { found: true, token, machineSlug: g.machineSlug, name: g.name, image: g.image, amountUsd: g.amountUsd, status: this.giftStatusFrom(g, this.ripInst(g.sagaId)), claimedBy: g.claimedBy, boundWallet: g.boundWallet, boundXHandle: g.boundXHandle, expiresAt: g.expiresAt };
  }

  /** Bind a gift to the claimer's wallet (first claim wins, subject to the create-time binding).
   *  `xHandle` is the wallet's SERVER-VERIFIED linked X handle (the route resolves it). */
  claimGift(input: { token: string; wallet: string; xHandle?: string }): { ok: boolean; status: GiftStatus | "not_found"; error?: string } {
    this.loadGifts();
    const g = this.gifts.get(input.token);
    if (!g) return { ok: false, status: "not_found", error: "gift not found" };
    const status = this.giftStatusFrom(g, this.ripInst(g.sagaId));
    if (status === "funding") return { ok: false, status, error: "this gift isn't funded yet — try again in a moment" };
    if (status === "opened" || status === "opening") return { ok: false, status, error: "this gift has already been opened" };
    if (status === "reclaimed") return { ok: false, status, error: "this gift expired and was refunded to the sender" };
    if (g.claimedBy && g.claimedBy.toLowerCase() !== input.wallet.toLowerCase()) return { ok: false, status, error: "this gift was already claimed by another wallet" };
    const allowed = this.giftBindingAllows(g, input.wallet, input.xHandle);
    if (!allowed.ok) return { ok: false, status, error: allowed.error };
    g.claimedBy = input.wallet;
    this.persistGifts();
    this.log(`🎁 GIFT claimed ${input.token.slice(0, 8)}… by ${input.wallet}`);
    return { ok: true, status: "claimed" };
  }

  /** Open a claimed gift: dispatch REDEEM so the rip runs now and the mirror mints to the
   *  recipient. Returns the rip sagaId for the frontend to poll + play the reveal. */
  async openGift(input: { token: string; recipient: string; xHandle?: string }): Promise<{ ok: boolean; sagaId?: string; error?: string }> {
    this.loadGifts();
    const g = this.gifts.get(input.token);
    if (!g) return { ok: false, error: "gift not found" };
    const status = this.giftStatusFrom(g, this.ripInst(g.sagaId));
    if (status === "funding") return { ok: false, error: "this gift isn't funded yet" };
    if (status === "opened" || status === "opening") return { ok: false, error: "this gift has already been opened" };
    if (status === "reclaimed") return { ok: false, error: "this gift expired and was refunded to the sender" };
    if (g.claimedBy && g.claimedBy.toLowerCase() !== input.recipient.toLowerCase()) return { ok: false, error: "this gift belongs to another wallet" };
    const allowed = this.giftBindingAllows(g, input.recipient, input.xHandle); // bind-on-open must respect the lock too
    if (!allowed.ok) return { ok: false, error: allowed.error };
    // A gift ALWAYS opens NON-TURBO — the recipient gets a real card, never the turbo cash-out.
    // So if the machine is low on inventory (a normal rip would need turbo to open it), block the
    // open and leave the gift parked: they can try again when stock returns. The card stays
    // undetermined until it actually opens.
    if (this.engines.deps.cc.probeAvailability) {
      try {
        await this.engines.deps.cc.probeAvailability(g.machineSlug, false);
      } catch {
        return { ok: false, error: "This pack is low on inventory right now. Your gift is safe — try opening it again in a little while." };
      }
    }
    g.claimedBy = input.recipient; // bind-on-open when opened straight from the link
    this.persistGifts();
    this.log(`🎁 GIFT opening ${input.token.slice(0, 8)}… -> ${input.recipient} (rip ${g.sagaId})`);
    await this.engines.rip.dispatch(g.sagaId, { type: "REDEEM", recipient: input.recipient as Hex });
    return { ok: true, sagaId: g.sagaId };
  }

  /** A wallet's UNOPENED gifts (claimed, still parked) — feeds the nav bell + inventory. */
  giftsForUser(wallet: string): Array<{ token: string; machineSlug: string; name?: string; image?: string; amountUsd: number; at: number; sagaId: string }> {
    this.loadGifts();
    const insts = new Map((this.engines.ripStore.list?.() ?? []).map((i) => [i.id, i]));
    const out: Array<{ token: string; machineSlug: string; name?: string; image?: string; amountUsd: number; at: number; sagaId: string }> = [];
    for (const g of this.gifts.values()) {
      if (g.claimedBy?.toLowerCase() !== wallet.toLowerCase()) continue;
      if (this.giftStatusFrom(g, insts.get(g.sagaId)) !== "claimed") continue;
      out.push({ token: g.token, machineSlug: g.machineSlug, name: g.name, image: g.image, amountUsd: g.amountUsd, at: g.createdAt, sagaId: g.sagaId });
    }
    return out.sort((a, b) => b.at - a.at);
  }

  /** MAINTENANCE: auto-refund the payer for any unopened gift past its 30-day expiry — no human. */
  async reclaimExpiredGifts(): Promise<void> {
    this.loadGifts();
    const now = Date.now();
    for (const g of this.gifts.values()) {
      if (now < g.expiresAt) continue;
      const st = this.giftStatusFrom(g, this.ripInst(g.sagaId));
      if (st !== "unclaimed" && st !== "claimed") continue; // only still-parked, unopened gifts
      try {
        this.log(`🎁 GIFT EXPIRED ${g.token.slice(0, 8)}… — refunding payer ${g.payer}`);
        await this.engines.rip.dispatch(g.sagaId, { type: "GIFT_RECLAIM" });
      } catch (e) {
        this.log(`gift reclaim ${g.token.slice(0, 8)}… failed (retry next tick): ${String(e).slice(0, 100)}`);
      }
    }
  }

  /** List a member's card on CC's marketplace at their price. AUTH: the caller must OWN the
   *  mirror on Base, and the mirror must actually back this card mint. */
  async listCardForUser(input: { user: string; mirrorTokenId: string; cardMint: string; priceUsd: number }): Promise<{ txSig: string }> {
    this.loadListings();
    const price = Number(input.priceUsd);
    if (!Number.isFinite(price) || price < 1 || price > 50_000) throw new Error("price must be between $1 and $50,000");
    const existing = this.listings.get(input.cardMint);
    if (existing && existing.status === "live") throw new Error("this card is already listed");

    // AUTH on-chain: mirror owner == caller, and the mirror really backs this mint.
    const { Contract } = await import("ethers");
    const mc = new Contract(
      this.cfg.mirror.address,
      [
        "function ownerOf(uint256) view returns (address)",
        "function solanaMint(uint256) view returns (bytes32)",
        "function isApprovedForAll(address,address) view returns (bool)",
      ],
      this.cfg.evm.signer
    ) as unknown as {
      ownerOf(id: string): Promise<string>;
      solanaMint(id: string): Promise<string>;
      isApprovedForAll(o: string, op: string): Promise<boolean>;
    };
    const owner = await mc.ownerOf(input.mirrorTokenId);
    if (owner.toLowerCase() !== input.user.toLowerCase()) throw new Error("you don't own this card's mirror");
    // SETTLEABILITY: a listing must be sellable the moment a buyer pays — the internal
    // settlement transfers the mirror seller -> buyer, which needs the seller's one-time
    // approval. Enforced HERE so no listing can exist that a buyer's money gets stuck on.
    if (!(await mc.isApprovedForAll(input.user, this.cfg.desk ?? this.cfg.treasury))) {
      throw new Error("approval required: your wallet needs the one-time marketplace approval before listing — retry and approve the popup");
    }
    const b32 = await mc.solanaMint(input.mirrorTokenId);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const bs58 = require("bs58") as { encode(b: Buffer | Uint8Array): string };
    const backing = bs58.encode(Buffer.from(b32.slice(2), "hex"));
    if (backing !== input.cardMint) throw new Error("mirror does not back this card mint");

    const r = await this.engines.deps.cc.listCard({ nftAddress: input.cardMint, priceUsd: price, idemKey: `list:${input.cardMint}` });
    // Display data captured at list time (from rip history) so the marketplace tab is self-contained.
    const hist = (this.engines.ripStore.list?.() ?? []).find((i) => i.ctx.card?.mint === input.cardMint);
    const card = hist ? sanitizeCard(hist.ctx.card) : undefined;
    this.listings.set(input.cardMint, {
      cardMint: input.cardMint,
      mirrorTokenId: input.mirrorTokenId,
      user: input.user,
      priceUsd: price,
      status: "live",
      listedAt: Date.now(),
      txSig: r.txSig,
      name: card?.name,
      image: card?.image,
      back: card?.back,
      insuredUsd: card?.insuredUsd,
      ripAt: hist?.ctx.startedAt,
    });
    this.persistListings();
    this.log(`LISTED ${input.cardMint} at $${price} for ${input.user} (${r.txSig.slice(0, 12)})`);
    return { txSig: r.txSig };
  }

  /** Cancel a member's listing (only their own). */
  async delistCardForUser(input: { user: string; cardMint: string }): Promise<{ txSig: string }> {
    this.loadListings();
    const l = this.listings.get(input.cardMint);
    if (!l || l.status !== "live") throw new Error("no live listing for this card");
    if (l.user.toLowerCase() !== input.user.toLowerCase()) throw new Error("this listing isn't yours");
    const r = await this.engines.deps.cc.delistCard({ nftAddress: input.cardMint, idemKey: `delist:${input.cardMint}` });
    l.status = "delisted";
    this.persistListings();
    this.log(`DELISTED ${input.cardMint} for ${input.user}`);
    return { txSig: r.txSig };
  }

  /** ADMIN: patch a listing's status (manual reconciliation — e.g. a CC listing consumed
   *  outside the normal sale path). Token-gated at the route. */
  setListingStatus(cardMint: string, status: MemberListing["status"]): boolean {
    this.loadListings();
    const l = this.listings.get(cardMint);
    if (!l) return false;
    l.status = status;
    this.persistListings();
    this.log(`ADMIN listing ${cardMint} -> ${status}`);
    return true;
  }

  /** All live member listings (public, marketplace SCALPERS tab) — JSON-safe. Lazily
   *  backfills display fields (name/image/BACK) from rip history for entries created before
   *  a field existed — e.g. the first real listing predates `back`, which made the 3D card
   *  mirror its front. */
  memberListings(): MemberListing[] {
    this.loadListings();
    this.syncMemberBuys(); // sync-on-read: a just-completed buy reflects immediately
    const live = [...this.listings.values()].filter((l) => l.status === "live");
    let dirty = false;
    for (const l of live) {
      if (l.name && l.image && l.back) continue;
      const hist = (this.engines.ripStore.list?.() ?? []).find((i) => i.ctx.card?.mint === l.cardMint);
      const card = hist ? sanitizeCard(hist.ctx.card) : undefined;
      if (!card) continue;
      l.name = l.name ?? card.name;
      l.image = l.image ?? card.image;
      l.back = l.back ?? card.back;
      l.insuredUsd = l.insuredUsd ?? card.insuredUsd;
      l.ripAt = l.ripAt ?? hist?.ctx.startedAt;
      dirty = true;
    }
    if (dirty) this.persistListings();
    return live;
  }

  // ---------------------------------------------------------------------------
  // SUPPORT TICKETS — users file issues from the Support modal; the durable store lives on
  // the data disk (same atomic merge-write pattern as listings). Reading/closing is
  // ADMIN_TOKEN-gated; creation is public but validated + capped.
  // ---------------------------------------------------------------------------
  private tickets = new Map<string, SupportTicket>();
  private ticketsPath = "";

  private loadTickets(): void {
    if (this.ticketsPath) return;
    this.ticketsPath = `${this.cfg.dataDir}/tickets.json`;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const fs = require("node:fs") as typeof import("node:fs");
      if (fs.existsSync(this.ticketsPath)) {
        const m = JSON.parse(fs.readFileSync(this.ticketsPath, "utf8")) as Record<string, SupportTicket>;
        for (const [k, v] of Object.entries(m)) this.tickets.set(k, v);
      }
    } catch (e) {
      this.log(`tickets store load failed (continuing empty): ${String(e).slice(0, 100)}`);
    }
  }

  private persistTickets(): void {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fs = require("node:fs") as typeof import("node:fs");
    try {
      if (fs.existsSync(this.ticketsPath)) {
        const onDisk = JSON.parse(fs.readFileSync(this.ticketsPath, "utf8")) as Record<string, SupportTicket>;
        for (const [k, v] of Object.entries(onDisk)) if (!this.tickets.has(k)) this.tickets.set(k, v);
      }
    } catch {
      /* merge-write best effort */
    }
    const tmp = `${this.ticketsPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.tickets), null, 2));
    fs.renameSync(tmp, this.ticketsPath);
  }

  /** File a ticket (public; validated + capped). Returns the ticket id the user can quote. */
  createTicket(input: { wallet?: string; contact?: string; category?: string; message?: string }): { id: string } {
    this.loadTickets();
    const message = String(input.message ?? "").trim();
    if (message.length < 10) throw new Error("tell us a bit more — at least 10 characters");
    if (message.length > 2000) throw new Error("message too long (2000 characters max)");
    const open = [...this.tickets.values()].filter((t) => t.status === "open").length;
    if (open > 500) throw new Error("support is briefly overloaded — try again soon");
    const id = `t_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    const ticket: SupportTicket = {
      id,
      at: Date.now(),
      wallet: String(input.wallet ?? "").slice(0, 64) || undefined,
      contact: String(input.contact ?? "").slice(0, 200) || undefined,
      category: ["rip", "payment", "card", "listing", "other"].includes(String(input.category)) ? (String(input.category) as SupportTicket["category"]) : "other",
      message,
      status: "open",
    };
    this.tickets.set(id, ticket);
    this.persistTickets();
    this.log(`🎫 SUPPORT TICKET ${id} [${ticket.category}] from ${ticket.wallet ?? ticket.contact ?? "anonymous"}: ${message.slice(0, 120)}`);
    return { id };
  }

  /** ADMIN: all tickets, newest first. */
  listTickets(): SupportTicket[] {
    this.loadTickets();
    return [...this.tickets.values()].sort((a, b) => b.at - a.at);
  }

  /** ADMIN: open/close a ticket. */
  setTicketStatus(id: string, status: "open" | "closed"): boolean {
    this.loadTickets();
    const t = this.tickets.get(id);
    if (!t) return false;
    t.status = status;
    this.persistTickets();
    return true;
  }

  // ---------------------------------------------------------------------------
  // REDEMPTIONS — ship the real slab out of CC's vault. Same disk-store shape as
  // tickets, with two deliberate differences (both because this record gates money):
  //
  //  1) persistRedemptions() merges by updatedAt, NOT "keep whatever is in memory".
  //     persistTickets() re-adds an on-disk key only when it's absent from memory, so a
  //     concurrent write to a record we already hold is dropped on the next flush. On a
  //     ticket that loses a "closed" flag; here it would lose `paid` — i.e. re-charge or
  //     re-ship. Last-write-wins by updatedAt keeps the newer of the two.
  //  2) payment→escrow is guarded by redeem-paid.json (a sagaId Set, exactly the
  //     referral-paid.json pattern), not by this record's status. A status field that
  //     round-trips through JSON is not an idempotency key.
  // ---------------------------------------------------------------------------
  private redemptions = new Map<string, RedemptionRequest>();
  private redemptionsPath = "";

  private loadRedemptions(): void {
    if (this.redemptionsPath) return;
    this.redemptionsPath = `${this.cfg.dataDir}/redemptions.json`;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const fs = require("node:fs") as typeof import("node:fs");
      if (fs.existsSync(this.redemptionsPath)) {
        const m = JSON.parse(fs.readFileSync(this.redemptionsPath, "utf8")) as Record<string, RedemptionRequest>;
        for (const [k, v] of Object.entries(m)) this.redemptions.set(k, v);
      }
    } catch (e) {
      this.log(`redemptions store load failed (continuing empty): ${String(e).slice(0, 100)}`);
    }
  }

  private persistRedemptions(): void {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fs = require("node:fs") as typeof import("node:fs");
    try {
      if (fs.existsSync(this.redemptionsPath)) {
        const onDisk = JSON.parse(fs.readFileSync(this.redemptionsPath, "utf8")) as Record<string, RedemptionRequest>;
        for (const [k, v] of Object.entries(onDisk)) {
          const mine = this.redemptions.get(k);
          // Newer wins. Absent-from-memory always wins (it's news to us).
          if (!mine || (v.updatedAt ?? 0) > (mine.updatedAt ?? 0)) this.redemptions.set(k, v);
        }
      }
    } catch {
      /* merge-write best effort */
    }
    const tmp = `${this.redemptionsPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.redemptions), null, 2));
    fs.renameSync(tmp, this.redemptionsPath);
  }

  /** Open a redemption in `awaiting_payment`. Caller (server.ts) MUST have already proved
   *  wallet owns the mirror and that it's Free — this only validates + records. */
  createRedemption(input: {
    wallet: string;
    cardMint: string;
    mirrorTokenId: string;
    cardName: string;
    insuredUsd: number;
    quote: RedemptionQuote;
    ship: RedemptionShip;
    sagaId: string;
  }): { id: string } {
    this.loadRedemptions();

    // Per-wallet cap, not the global one tickets use: a global counter lets one griefer
    // lock every user out of redeeming (support has the same hole; don't copy it here).
    const mine = [...this.redemptions.values()].filter(
      (r) => r.wallet.toLowerCase() === input.wallet.toLowerCase() && (r.status === "awaiting_payment" || r.status === "paid")
    ).length;
    if (mine >= 5) throw new Error("you already have 5 redemptions in flight — finish or cancel one first");

    // One live redemption per card. Without this a user can open N requests for the same
    // mirror, pay them all, and we'd owe N shipments of a card that exists once.
    const dupe = [...this.redemptions.values()].find(
      (r) => r.cardMint === input.cardMint && ["awaiting_payment", "paid", "escrowed"].includes(r.status)
    );
    if (dupe) throw new Error(`this card already has a redemption in progress (${dupe.id})`);

    const now = Date.now();
    const id = `r_${now.toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    const rec: RedemptionRequest = {
      id,
      at: now,
      updatedAt: now,
      wallet: input.wallet,
      cardMint: input.cardMint,
      mirrorTokenId: input.mirrorTokenId,
      cardName: input.cardName,
      insuredUsd: input.insuredUsd,
      quote: input.quote,
      ship: input.ship,
      sagaId: input.sagaId,
      status: "awaiting_payment",
    };
    this.redemptions.set(id, rec);
    this.persistRedemptions();
    // Deliberately no address in the log line — this goes to ALERT_WEBHOOK (Discord/Slack).
    this.log(`📦 REDEMPTION ${id} opened by ${input.wallet} for ${input.cardName} → ${input.quote.region} · $${input.quote.totalUsd}`);
    return { id };
  }

  /** ADMIN: every redemption, newest first. Carries PII — the route is ADMIN_TOKEN-gated. */
  listRedemptions(): RedemptionRequest[] {
    this.loadRedemptions();
    return [...this.redemptions.values()].sort((a, b) => b.at - a.at);
  }

  redemptionBySaga(sagaId: string): RedemptionRequest | undefined {
    this.loadRedemptions();
    return [...this.redemptions.values()].find((r) => r.sagaId === sagaId);
  }

  /** Patch a redemption. Always bumps updatedAt so the merge above can order writes. */
  updateRedemption(id: string, patch: Partial<Omit<RedemptionRequest, "id" | "at">>): RedemptionRequest | undefined {
    this.loadRedemptions();
    const r = this.redemptions.get(id);
    if (!r) return undefined;
    Object.assign(r, patch, { updatedAt: Date.now() });
    this.persistRedemptions();
    return r;
  }

  /** Open a redemption for a card the caller owns. AUTH mirrors startSell(): the caller must own
   *  the mirror, or anyone knowing a public token id could file a redemption for someone else's
   *  card and have the slab posted to their own address.
   *
   *  Also re-checks the mirror is Free. MirrorCard's own `_update` gate is bypassed by movers
   *  (the treasury is one), which is exactly why PrizeVault.sol:71-73 and Buyback.sol:118 re-impose
   *  it themselves — a listed or already-redeeming card must not be redeemable. Doing it here means
   *  the user is refused BEFORE they pay, not after. */
  async openRedemption(input: {
    wallet: string;
    cardMint: string;
    mirrorTokenId: string;
    cardName: string;
    insuredUsd: number;
    quote: RedemptionQuote;
    ship: RedemptionShip;
    sagaId: string;
  }): Promise<{ id: string }> {
    const { Contract } = await import("ethers");
    const mc = new Contract(
      this.cfg.mirror.address,
      ["function ownerOf(uint256) view returns (address)", "function state(uint256) view returns (uint8)"],
      this.cfg.evm.signer
    ) as unknown as { ownerOf(id: string): Promise<string>; state(id: string): Promise<bigint> };

    const owner = await mc.ownerOf(input.mirrorTokenId);
    if (owner.toLowerCase() !== input.wallet.toLowerCase()) {
      throw new Error(`caller ${input.wallet} does not own mirror #${input.mirrorTokenId}`);
    }
    const MIRROR_FREE = 1n;
    const st = await mc.state(input.mirrorTokenId);
    if (BigInt(st) !== MIRROR_FREE) {
      throw new Error(`mirror #${input.mirrorTokenId} is not free (state ${st}) — delist or finish what's in flight first`);
    }
    return this.createRedemption(input);
  }

  /** ADMIN: move a redemption's status. Refuses shipped-before-escrowed — the mirror must be
   *  off the user before the slab leaves the vault, or they hold a tradeable claim on a card
   *  that's in their own hands. manual_review is always reachable (it's the escape hatch). */
  setRedemptionStatus(
    id: string,
    status: RedemptionRequest["status"],
    extra?: { trackingRef?: string; note?: string }
  ): { ok: boolean; error?: string } {
    this.loadRedemptions();
    const r = this.redemptions.get(id);
    if (!r) return { ok: false, error: "unknown redemption" };
    if (status === "shipped" && r.status !== "escrowed") {
      return { ok: false, error: `cannot ship from "${r.status}" — the mirror must be escrowed first` };
    }
    this.updateRedemption(id, {
      status,
      ...(extra?.trackingRef !== undefined ? { trackingRef: String(extra.trackingRef).slice(0, 200) } : {}),
      ...(extra?.note !== undefined ? { note: String(extra.note).slice(0, 500) } : {}),
    });
    this.log(`📦 REDEMPTION ${id} → ${status}`);
    return { ok: true };
  }

  // ---------------------------------------------------------------------------
  // PACK BATTLES — store + lifecycle. Same disk shape as redemptions (updatedAt
  // merge, atomic tmp/rename). The coordinator (battleTick) is deliberately an
  // INCREMENTAL state machine: each tick observes saga state and advances one
  // step, so a crash at any point resumes by re-observing — no long-running loop
  // holds battle state in memory only.
  // ---------------------------------------------------------------------------
  private battles = new Map<string, Battle>();
  private battlesPath = "";
  private battleBusy = false; // reentrancy latch, same as giveaway's

  private static readonly BATTLE_FILL_TTL_MS = 24 * 60 * 60 * 1000; // unfilled lobby lifetime
  private static readonly BATTLE_CLAIM_TTL_MS = 10 * 60 * 1000; // claimed-but-unpaid seat lifetime
  private static readonly BATTLE_PROBE_FAIL_TTL_MS = 30 * 60 * 1000; // machine-down patience before void

  // ---- COMMUNITY BATTLE CHAT ----
  // One wall for the battles hub. Auth is the CONNECTED WALLET's claim — no signature, by
  // explicit product decision (2026-07-18): connected = you. X-linked wallets post under
  // their @handle (resolved by the route at post time). Messages are a persisted ring
  // buffer (a lobby wall, not an archive).
  private chatMsgs: { wallet: string; handle?: string; text: string; at: number }[] = [];
  private chatPath = "";
  /** Realtime push: the WS host subscribes here and fans accepted messages out instantly. */
  readonly chatListeners = new Set<(m: { wallet: string; handle?: string; text: string; at: number }) => void>();

  private loadChat(): void {
    if (this.chatPath) return;
    this.chatPath = `${this.cfg.dataDir}/chat.json`;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const fs = require("node:fs") as typeof import("node:fs");
      if (fs.existsSync(this.chatPath)) this.chatMsgs = JSON.parse(fs.readFileSync(this.chatPath, "utf8")) as typeof this.chatMsgs;
    } catch {
      this.chatMsgs = [];
    }
  }

  chatPost(input: { wallet: string; text: string; handle?: string }): { ok: true } | { ok: false; error: string } {
    this.loadChat();
    const w = String(input.wallet ?? "").toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(w)) return { ok: false, error: "connect your wallet to chat" };
    // control chars out, whitespace collapsed, hard cap — the frontend escapes on render
    const text = String(input.text ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 240);
    if (!text) return { ok: false, error: "empty message" };
    const msg: { wallet: string; handle?: string; text: string; at: number } = { wallet: w, text, at: Date.now() };
    if (input.handle) msg.handle = String(input.handle).slice(0, 30);
    this.chatMsgs.push(msg);
    if (this.chatMsgs.length > 300) this.chatMsgs.splice(0, this.chatMsgs.length - 300);
    for (const fn of this.chatListeners) {
      try {
        fn(msg); // realtime fan-out — a broken listener never blocks the post
      } catch {
        /* listener's problem */
      }
    }
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const fs = require("node:fs") as typeof import("node:fs");
      const tmp = `${this.chatPath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.chatMsgs));
      fs.renameSync(tmp, this.chatPath);
    } catch {
      /* best effort — chat is not money */
    }
    return { ok: true };
  }

  chatList(afterAt?: number): { wallet: string; text: string; at: number }[] {
    this.loadChat();
    const from = Number(afterAt) || 0;
    const out = from ? this.chatMsgs.filter((m) => m.at > from) : this.chatMsgs;
    return out.slice(-100);
  }

  // ---- PER-BATTLE CHAT ----
  // One room per battle: only SEATED players may post, anyone may read (spectators watch),
  // and the room CLOSES when the battle reaches a terminal state. In-memory by design —
  // this is live table-talk, not an archive; the community wall is the persistent one.
  private battleChats = new Map<string, { wallet: string; handle?: string; text: string; at: number }[]>();
  /** Realtime push: the WS host fans battle-chat messages out tagged with their battleId. */
  readonly battleChatListeners = new Set<(battleId: string, m: { wallet: string; handle?: string; text: string; at: number }) => void>();

  battleChatPost(input: { battleId: string; wallet: string; text: string; handle?: string }): { ok: true } | { ok: false; error: string } {
    this.loadBattles();
    const b = this.battles.get(String(input.battleId ?? ""));
    if (!b) return { ok: false, error: "unknown battle" };
    if (["settled", "void", "expired", "cancelled"].includes(b.status)) return { ok: false, error: "battle is over — chat closed" };
    const w = String(input.wallet ?? "").toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(w)) return { ok: false, error: "connect your wallet to chat" };
    if (!b.seats.some((s) => s.wallet.toLowerCase() === w)) return { ok: false, error: "only players in this battle can chat" };
    const text = String(input.text ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 240);
    if (!text) return { ok: false, error: "empty message" };
    const msg: { wallet: string; handle?: string; text: string; at: number } = { wallet: w, text, at: Date.now() };
    if (input.handle) msg.handle = String(input.handle).slice(0, 30);
    const room = this.battleChats.get(b.id) ?? [];
    room.push(msg);
    if (room.length > 200) room.splice(0, room.length - 200);
    this.battleChats.set(b.id, room);
    for (const fn of this.battleChatListeners) {
      try {
        fn(b.id, msg);
      } catch {
        /* listener's problem */
      }
    }
    return { ok: true };
  }

  battleChatList(battleId: string): { wallet: string; handle?: string; text: string; at: number }[] {
    return (this.battleChats.get(String(battleId ?? "")) ?? []).slice(-100);
  }

  private loadBattles(): void {
    if (this.battlesPath) return;
    this.battlesPath = `${this.cfg.dataDir}/battles.json`;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const fs = require("node:fs") as typeof import("node:fs");
      if (fs.existsSync(this.battlesPath)) {
        const m = JSON.parse(fs.readFileSync(this.battlesPath, "utf8")) as Record<string, Battle>;
        for (const [k, v] of Object.entries(m)) this.battles.set(k, v);
      }
    } catch (e) {
      this.log(`battles store load failed (continuing empty): ${String(e).slice(0, 100)}`);
    }
  }

  private persistBattles(): void {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fs = require("node:fs") as typeof import("node:fs");
    try {
      if (fs.existsSync(this.battlesPath)) {
        const onDisk = JSON.parse(fs.readFileSync(this.battlesPath, "utf8")) as Record<string, Battle>;
        for (const [k, v] of Object.entries(onDisk)) {
          const mine = this.battles.get(k);
          if (!mine || (v.updatedAt ?? 0) > (mine.updatedAt ?? 0)) this.battles.set(k, v);
        }
      }
    } catch {
      /* merge-write best effort */
    }
    const tmp = `${this.battlesPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.battles), null, 2));
    fs.renameSync(tmp, this.battlesPath);
  }

  private touchBattle(b: Battle): void {
    b.updatedAt = Date.now();
    this.persistBattles();
  }

  /** Live CC price for the battle's machine — same lookup + slug-parse fallback as
   *  acp-rip/giveaway. Throws rather than guessing when the slug is unpriceable. */
  private async ccPackPriceUsd(machineSlug: string): Promise<number> {
    try {
      const base = process.env.CC_GACHA_URL ?? "https://gacha.collectorcrypt.com";
      const r = await fetch(`${base}/api/machines`, { headers: { accept: "application/json" } });
      const rows = ((await r.json()) as { machines?: { code: string; price: number }[] }).machines ?? [];
      const m = rows.find((x) => String(x.code) === machineSlug);
      if (m && Number(m.price) > 0) return Number(m.price);
    } catch {
      /* fall through to the tier default parsed from the slug */
    }
    const n = Number(machineSlug.split("_").pop());
    if (!(n > 0)) throw new Error(`unknown machine "${machineSlug}" — can't price a battle on it`);
    return n;
  }

  private async mirrorOwnerOf(tokenId: string): Promise<string> {
    const { Contract } = await import("ethers");
    const mc = new Contract(this.cfg.mirror.address, ["function ownerOf(uint256) view returns (address)"], this.cfg.evm.signer) as unknown as {
      ownerOf(id: string): Promise<string>;
    };
    return mc.ownerOf(tokenId);
  }

  /** Create a lobby. The price is frozen server-side at creation — the client never
   *  supplies it (same rule as redemption quotes). */
  async createBattle(input: { creator: string; machineSlug: string; seatsTotal: number; visibility: "public" | "private" }): Promise<Battle> {
    this.loadBattles();
    const creator = String(input.creator);
    const mine = [...this.battles.values()].filter(
      (b) => b.creator.toLowerCase() === creator.toLowerCase() && ["open", "ripping", "settling"].includes(b.status)
    ).length;
    if (mine >= 3) throw new Error("you already have 3 battles running — finish or cancel one first");
    const seatsTotal = Math.floor(Number(input.seatsTotal));
    if (!(seatsTotal >= 2 && seatsTotal <= 4)) throw new Error("battles are 2 to 4 players");

    const priceUsd = await this.ccPackPriceUsd(String(input.machineSlug));
    const baseUsdc = BigInt(Math.round(priceUsd * 1e6));
    // + bridge buffer ($0.25 + 0.10%), same formula as acp-rip.ts — battle rips are REAL
    // rips whose funds cross Across to Solana, unlike the redemption fee which stays home.
    // + the FLETCHER pack margin: a battle seat is a pack purchase like any other. The margin
    // rides pricePaid only (gachaCost at joinBattle stays raw), so it never bridges and stays
    // in the treasury — without this, a 2-seat self-battle would be a margin-free rip channel.
    const depositUsdc = (baseUsdc + 250_000n + baseUsdc / 1000n + packMarginBase(String(input.machineSlug))).toString();

    // TURBO DECISION — frozen at creation, before anyone pays. Regular stock → normal battle
    // (winner takes the slabs). No regular stock but turbo fills → a TURBO battle (pulls can
    // cash out; the winner takes the pot in USDG on top of any slab that lands). Neither →
    // refuse creation instead of collecting money for a battle that could only void.
    let turbo = false;
    const probe = this.engines.deps.cc.probeAvailability;
    if (probe) {
      const fillable = (t: boolean) => probe(String(input.machineSlug), t).then(() => true).catch(() => false);
      if (!(await fillable(false))) {
        if (await fillable(true)) turbo = true;
        else throw new Error("this machine is empty right now — try another pack or come back after restock");
      }
    }

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const nodeCrypto = require("node:crypto") as typeof import("node:crypto");
    const now = Date.now();
    const b: Battle = {
      id: `b_${nodeCrypto.randomBytes(18).toString("hex")}`,
      createdAt: now,
      updatedAt: now,
      expiresAt: now + Worker.BATTLE_FILL_TTL_MS,
      creator,
      machineSlug: String(input.machineSlug),
      priceUsd,
      depositUsdc,
      feeBps: 0,
      seatsTotal,
      visibility: input.visibility === "private" ? "private" : "public",
      turbo,
      status: "open",
      seats: [],
      ripCursor: 0,
    };
    this.battles.set(b.id, b);
    this.persistBattles();
    this.log(`⚔️ BATTLE ${b.id} created by ${creator}: ${b.machineSlug} x${seatsTotal} (${b.visibility}${turbo ? " · TURBO" : ""}) · $${priceUsd}/seat`);
    return b;
  }

  /** Claim a seat + arm its parked rip. The seat is pushed SYNCHRONOUSLY before any await —
   *  two concurrent joins interleave at await points, and a late length-check would let a
   *  5th player into a 4-seat battle. On startRip failure the placeholder is rolled back. */
  async joinBattle(input: { battleId: string; wallet: string; sagaId: string }): Promise<{ seatIdx: number; depositUsdc: string; machineSlug: string }> {
    this.loadBattles();
    const b = this.battles.get(input.battleId);
    if (!b) throw new Error("unknown battle");
    if (b.status !== "open") throw new Error(`this battle is ${b.status} — no more seats`);
    if (Date.now() > b.expiresAt) throw new Error("this battle expired before filling");
    if (b.seats.length >= b.seatsTotal) throw new Error("battle is full");
    const wallet = String(input.wallet);
    if (b.seats.some((s) => s.wallet.toLowerCase() === wallet.toLowerCase())) throw new Error("you already have a seat in this battle");
    const activeSeats = [...this.battles.values()].filter(
      (x) => !["settled", "void", "expired", "cancelled"].includes(x.status) && x.seats.some((s) => s.wallet.toLowerCase() === wallet.toLowerCase())
    ).length;
    if (activeSeats >= 5) throw new Error("you already have 5 battles in flight — finish one first");
    const sagaId = String(input.sagaId);
    if (!/^0x[0-9a-f]{64}$/i.test(sagaId)) throw new Error("bad saga id");
    if (await this.engines.ripStore.load(sagaId)) throw new Error("saga id already used");
    // Re-validate after the await above — a concurrent join may have taken the last seat,
    // and the SAME wallet may have raced a second join past the dup check. (Adversarial
    // review: the original re-check tested status+count but not the wallet, so one wallet
    // could occupy two seats by firing two joins concurrently.)
    if (b.status !== "open" || b.seats.length >= b.seatsTotal) throw new Error("battle filled while you were joining");
    if (b.seats.some((s) => s.wallet.toLowerCase() === wallet.toLowerCase())) throw new Error("you already have a seat in this battle");
    const vaultRecipient = process.env.VAULT_ADDRESS;
    if (!vaultRecipient) throw new Error("battles unavailable: VAULT_ADDRESS not configured");

    const seat: BattleSeat = { wallet, sagaId, claimedAt: Date.now() };
    b.seats.push(seat); // claim synchronously — rolled back below if the saga won't start
    try {
      await this.startRip({
        id: sagaId,
        user: { base: this.cfg.treasury as Hex }, // mirror mints to the TREASURY — custody is the card lock
        machineSlug: b.machineSlug,
        pricePaidUsdc: b.depositUsdc,
        gachaCostUsdc: BigInt(Math.round(b.priceUsd * 1e6)).toString(),
        vaultRecipient,
        turbo: !!b.turbo, // TURBO battles: a Common cashes out at buyback — into the pot (user.base = treasury)
        gift: true, // park at awaiting_open until the lobby fills — deposit stays refundable in Intake
        giftPayer: wallet as Hex, // every refund leg routes to the actual payer, never the treasury
        via: "battle",
      });
    } catch (e) {
      b.seats.splice(b.seats.indexOf(seat), 1);
      this.touchBattle(b);
      throw e;
    }
    this.touchBattle(b);
    this.log(`⚔️ BATTLE ${b.id}: seat ${b.seats.length}/${b.seatsTotal} claimed by ${wallet} (${sagaId.slice(0, 10)}…)`);
    return { seatIdx: b.seats.length - 1, depositUsdc: b.depositUsdc, machineSlug: b.machineSlug };
  }

  /** Creator cancels an unfilled lobby. Paid seats are reclaimed by the tick (observe-then-act). */
  cancelBattle(input: { battleId: string; wallet: string }): { ok: boolean; error?: string } {
    this.loadBattles();
    const b = this.battles.get(input.battleId);
    if (!b) return { ok: false, error: "unknown battle" };
    if (b.creator.toLowerCase() !== String(input.wallet).toLowerCase()) return { ok: false, error: "only the creator can cancel" };
    if (b.status !== "open") return { ok: false, error: `battle is ${b.status} — too late to cancel` };
    b.status = "cancelled";
    this.touchBattle(b);
    this.log(`⚔️ BATTLE ${b.id} cancelled by creator`);
    return { ok: true };
  }

  /** Public lobby list — open + running battles, newest first, plus a few recent results. */
  listBattles(): Array<Pick<Battle, "id" | "machineSlug" | "priceUsd" | "seatsTotal" | "status" | "createdAt" | "winnerWallet" | "creator"> & { seatsClaimed: number; prizeUsd?: number; turbo?: boolean }> {
    this.loadBattles();
    const pub = [...this.battles.values()].filter((b) => b.visibility === "public");
    const live = pub.filter((b) => ["open", "ripping", "settling"].includes(b.status)).sort((a, z) => z.createdAt - a.createdAt);
    const done = pub.filter((b) => b.status === "settled").sort((a, z) => z.updatedAt - a.updatedAt).slice(0, 12);
    return [...live, ...done].map((b) => ({
      id: b.id,
      machineSlug: b.machineSlug,
      priceUsd: b.priceUsd,
      seatsTotal: b.seatsTotal,
      seatsClaimed: b.seats.length,
      status: b.status,
      createdAt: b.createdAt,
      winnerWallet: b.winnerWallet,
      creator: b.creator,
      turbo: !!b.turbo,
      // the pot the winner took home — every card's insured value, summed. Only meaningful
      // once cards landed (settled); undefined while the battle is still open/ripping.
      prizeUsd:
        b.status === "settled"
          ? b.seats.reduce((s, x) => s + (x.card?.insuredUsd ?? 0), 0)
          : undefined,
    }));
  }

  /** Full battle state for the arena. Per-seat paid/ripping status is DERIVED from the saga
   *  (never stored twice — the saga is the truth), same trick as giftStatusFrom. Knowing a
   *  private battle's id grants view: the id is the bearer secret, like gift links. */
  async battleView(id: string): Promise<Record<string, unknown> | null> {
    this.loadBattles();
    const b = this.battles.get(id);
    if (!b) return null;
    const seats = await Promise.all(
      b.seats.map(async (s, i) => {
        const st = await this.ripStatus(s.sagaId);
        const state = st.found ? String(st.state) : "unknown";
        return {
          idx: i,
          wallet: s.wallet,
          paid: st.found && state !== "await_deposit",
          ripState: state,
          card: s.card,
          refunded: s.refunded ?? state === "refunded",
          settled: !!s.settleTx,
        };
      })
    );
    return {
      id: b.id,
      status: b.status,
      machineSlug: b.machineSlug,
      priceUsd: b.priceUsd,
      depositUsdc: b.depositUsdc,
      seatsTotal: b.seatsTotal,
      creator: b.creator,
      visibility: b.visibility,
      turbo: !!b.turbo,
      cashPotUsd: b.cashPotUsd,
      createdAt: b.createdAt,
      expiresAt: b.expiresAt,
      rippingAt: b.rippingAt,
      ripCursor: b.ripCursor,
      seats,
      winnerSeat: b.winnerSeat,
      winnerWallet: b.winnerWallet,
      tieBreak: b.tieBreak,
      note: b.note,
    };
  }

  /** Machine fillability for the battle-creation modal: can it serve a REGULAR rip, and if
   *  not, does TURBO fill? Probed via CC's own dry-run and cached 60s per slug (the modal
   *  polls on every pack selection — never hammer CC). Fails OPEN without a probe (mock env). */
  private machineStockCache = new Map<string, { at: number; regular: boolean; turbo: boolean }>();
  async machineStock(slug: string): Promise<{ regular: boolean; turbo: boolean }> {
    const hit = this.machineStockCache.get(slug);
    if (hit && Date.now() - hit.at < 60_000) return { regular: hit.regular, turbo: hit.turbo };
    const probe = this.engines.deps.cc.probeAvailability;
    let regular = true;
    let turbo = true;
    if (probe) {
      regular = await probe(slug, false).then(() => true).catch(() => false);
      // turbo is a strict superset of regular fills (it adds the Common cash-out escape
      // hatch), so only probe it when regular refused.
      turbo = regular ? true : await probe(slug, true).then(() => true).catch(() => false);
    }
    this.machineStockCache.set(slug, { at: Date.now(), regular, turbo });
    return { regular, turbo };
  }

  /** The coordinator. Runs on a short interval; the latch makes overlapping ticks a no-op.
   *  Every action is observe-state-then-act, so each is idempotent across crashes: a REDEEM
   *  or GIFT_RECLAIM is only dispatched when the saga is OBSERVED parked, and a transfer is
   *  only sent after an ownerOf check says the card is still ours to move. */
  async battleTick(): Promise<void> {
    if (this.battleBusy) return;
    this.battleBusy = true;
    try {
      this.loadBattles();
      for (const b of this.battles.values()) {
        if (b.resolved) continue;
        try {
          await this.advanceBattle(b);
        } catch (e) {
          this.log(`⚔️ battle ${b.id} tick error (will retry): ${String(e).slice(0, 160)}`);
        }
      }
    } finally {
      this.battleBusy = false;
    }
  }

  private async advanceBattle(b: Battle): Promise<void> {
    const now = Date.now();

    // A freed seat's late deposit can mine in ANY battle state — the claimant's tx confirms
    // whenever it confirms. Sweep tombstones on EVERY pass, and never resolve a battle while
    // one is outstanding. (Adversarial review: the original open/terminal-only sweep stranded
    // a late deposit forever the moment the battle settled — resolved=true skips the battle,
    // and battle sagas never enter the gifts store, so nothing else could reclaim it.)
    await this.sweepDroppedSeats(b);
    if (b.status === "settled") {
      if (!b.resolved && !(b.droppedSeats ?? []).length) {
        b.resolved = true;
        this.touchBattle(b);
      }
      return;
    }

    if (b.status === "open") {
      if (now > b.expiresAt) {
        b.status = "expired";
        b.note = "lobby didn't fill in time — every paid seat is refunded";
        this.touchBattle(b);
        return; // the terminal sweep below runs next tick
      }
      // Free stale unpaid claims so a squatter can't hold a seat hostage. The claim is kept
      // as a tombstone: if their deposit lands late, the sweep still finds it parked and refunds.
      const stale = b.seats.filter((s) => now - s.claimedAt > Worker.BATTLE_CLAIM_TTL_MS);
      let changed = false;
      for (const s of stale) {
        const st = await this.ripStatus(s.sagaId);
        if (!st.found || String(st.state) === "await_deposit") {
          b.seats.splice(b.seats.indexOf(s), 1);
          (b.droppedSeats ??= []).push({ wallet: s.wallet, sagaId: s.sagaId });
          this.log(`⚔️ BATTLE ${b.id}: freed unpaid seat of ${s.wallet}`);
          changed = true;
        }
      }
      if (b.seats.length === b.seatsTotal) {
        const states = await Promise.all(b.seats.map((s) => this.ripStatus(s.sagaId)));
        // Re-check AFTER the await: a creator cancel can land while we were reading saga
        // states, and flipping to "ripping" here would silently clobber a cancel the UI
        // already reported as "refunded". (Adversarial review finding.)
        if ((b.status as Battle["status"]) !== "open") {
          if (changed) this.touchBattle(b);
          return;
        }
        if (states.every((st) => st.found && String(st.state) === "awaiting_open")) {
          b.status = "ripping";
          b.ripCursor = 0;
          b.rippingAt = now;
          this.log(`⚔️ BATTLE ${b.id}: all ${b.seatsTotal} seats paid — ripping begins`);
          changed = true;
        }
      }
      if (changed) this.touchBattle(b);
      return;
    }

    if (b.status === "ripping") {
      const seat = b.seats[b.ripCursor];
      if (!seat) {
        b.status = "settling";
        this.touchBattle(b);
        return;
      }
      const st = await this.ripStatus(seat.sagaId);
      if (!st.found) {
        // We started this saga ourselves — absence means store damage. Void loudly.
        b.status = "void";
        b.note = `seat ${b.ripCursor}'s saga ${seat.sagaId.slice(0, 10)}… vanished from the store — void`;
        this.touchBattle(b);
        return;
      }
      const state = String(st.state);
      if (seat.ripState !== state) {
        seat.ripState = state;
        this.touchBattle(b);
      }
      if (state === "awaiting_open") {
        // Not yet redeemed (or a prior dispatch died before landing — re-observing heals it).
        // Probe the battle's OWN mode: regular battles need regular stock; TURBO battles
        // only need turbo to fill.
        if (this.engines.deps.cc.probeAvailability) {
          try {
            await this.engines.deps.cc.probeAvailability(b.machineSlug, !!b.turbo);
          } catch {
            b.probeFailSince ??= now;
            if (now - b.probeFailSince > Worker.BATTLE_PROBE_FAIL_TTL_MS) {
              b.status = "void";
              b.note = `machine ${b.machineSlug} went down mid-battle — ripped cards go to their own pullers, everyone else is refunded`;
              this.log(`⚔️ BATTLE ${b.id}: VOID (machine down > 30min at seat ${b.ripCursor})`);
            }
            this.touchBattle(b);
            return;
          }
        }
        b.probeFailSince = undefined;
        this.log(`⚔️ BATTLE ${b.id}: ripping seat ${b.ripCursor + 1}/${b.seatsTotal} (${seat.wallet})`);
        await this.engines.rip.dispatch(seat.sagaId, { type: "REDEEM", recipient: this.cfg.treasury as Hex });
        this.touchBattle(b);
        return;
      }
      if (st.status === "running") return; // mid-flight (bridge/buy/mint) — wait
      if (state === "completed") {
        if (!st.card || !st.mirror) {
          b.status = "void";
          b.note = `seat ${b.ripCursor} completed without card/mirror data — manual look needed`;
          this.touchBattle(b);
          return;
        }
        seat.card = {
          mint: st.card.mint,
          name: st.card.name,
          rarity: String(st.card.rarity ?? "Rare"),
          insuredUsd: Number(st.card.insuredUsd) || 0,
          image: st.card.image,
          back: st.card.back,
          gradeCompany: st.card.gradeCompany,
          grade: st.card.grade,
          gradeNum: st.card.gradeNum,
        };
        seat.tokenId = st.mirror.tokenId;
        b.ripCursor += 1;
        if (b.ripCursor >= b.seats.length) b.status = "settling";
        this.log(`⚔️ BATTLE ${b.id}: seat pulled ${seat.card.name} ($${seat.card.insuredUsd})${b.status === "settling" ? " — all packs ripped, settling" : ""}`);
        this.touchBattle(b);
        return;
      }
      if (state === "auto_sold" && b.turbo) {
        // TURBO cash-out: the pull instantly sold back to CC; its buyback was credited to
        // the TREASURY (battle sagas' user.base IS the treasury), so the money is already
        // in the pot. The card still competes at its insured value — no mirror to hold.
        const cashUsd = Number((st.card as { autoSoldUsd?: number } | undefined)?.autoSoldUsd) || 0;
        if (!st.card || !(cashUsd > 0)) {
          b.status = "void";
          b.note = `seat ${b.ripCursor} auto-sold without card/amount data — manual look needed`;
          this.touchBattle(b);
          return;
        }
        seat.card = {
          mint: st.card.mint,
          name: st.card.name,
          rarity: String(st.card.rarity ?? "Common"),
          insuredUsd: Number(st.card.insuredUsd) || cashUsd,
          image: st.card.image,
          back: st.card.back,
          gradeCompany: st.card.gradeCompany,
          grade: st.card.grade,
          gradeNum: st.card.gradeNum,
        };
        seat.autoSoldUsd = cashUsd;
        b.ripCursor += 1;
        if (b.ripCursor >= b.seats.length) b.status = "settling";
        this.log(`⚔️ BATTLE ${b.id}: seat pulled ${seat.card.name} — TURBO cash-out $${cashUsd} into the pot${b.status === "settling" ? " — all packs ripped, settling" : ""}`);
        this.touchBattle(b);
        return;
      }
      // refunded (probe-fail auto-refund inside FUND_RIP), manual_review, or anything else
      // terminal-and-wrong: the battle can't complete fairly. Void it.
      b.status = "void";
      b.note = `seat ${b.ripCursor} rip ended ${state}${st.error ? ` (${String(st.error).slice(0, 120)})` : ""} — void: ripped cards to their pullers, the rest refunded`;
      this.log(`⚔️ BATTLE ${b.id}: VOID (seat ${b.ripCursor} → ${state})`);
      this.touchBattle(b);
      return;
    }

    if (b.status === "settling") {
      if (b.winnerSeat === undefined) {
        const cards = b.seats.map((s) => s.card);
        if (cards.some((c) => !c)) {
          b.status = "void";
          b.note = "settling with a missing card — void";
          this.touchBattle(b);
          return;
        }
        // FAIRNESS GUARD: CC occasionally returns no insured value for a just-won card (the
        // pool listing may no longer contain it). A $0 card can't win, so settling would hand
        // the pot to whoever's card HAPPENED to have data — the genuinely best card could
        // lose to a data gap. Void instead: everyone keeps their own pull. (Review finding.)
        if (cards.some((c) => !((c as { insuredUsd: number }).insuredUsd > 0))) {
          b.status = "void";
          b.note = "a pulled card came back from CC with no insured value — voided for fairness: everyone keeps their own pull";
          this.log(`⚔️ BATTLE ${b.id}: VOID (zero/missing insured value on a pull — never settle on a data gap)`);
          this.touchBattle(b);
          return;
        }
        const r = pickBattleWinner(b.id, cards as { mint: string; insuredUsd: number }[]);
        b.winnerSeat = r.winnerSeat;
        b.winnerWallet = b.seats[r.winnerSeat]!.wallet;
        b.tieBreak = r.tieBreak;
        this.log(`🏆 BATTLE ${b.id}: winner seat ${r.winnerSeat} (${b.winnerWallet})${r.tieBreak ? ` — ${r.tieBreak}` : ""}`);
        this.touchBattle(b);
      }
      const winner = b.winnerWallet!;
      for (const [i, seat] of b.seats.entries()) {
        if (seat.settleTx || !seat.tokenId) continue;
        const owner = (await this.mirrorOwnerOf(seat.tokenId)).toLowerCase();
        if (owner === winner.toLowerCase()) {
          seat.settleTx = "(already delivered)"; // crash between transfer and persist — heal
        } else if (owner === this.cfg.treasury.toLowerCase()) {
          const r = await this.engines.deps.mirror.transferTo({ tokenId: BigInt(seat.tokenId), to: winner, idemKey: `battle:${b.id}:seat${i}` });
          seat.settleTx = r.txHash;
        } else {
          // Neither ours nor the winner's — something external moved it. Loud + retried, never silent.
          b.note = `mirror #${seat.tokenId} (seat ${i}) is held by ${owner} — cannot deliver, investigate`;
          this.log(`🚨 BATTLE ${b.id}: ${b.note}`);
        }
        this.touchBattle(b);
      }
      // TURBO cash pot: every auto-sold buyback was credited to the treasury during the rips —
      // pay the winner the whole pot in ONE transfer. The wallet journal keys on the battle id,
      // so a crash between transfer and persist can never double-pay.
      const potUsdc = b.seats.reduce((sum, s) => sum + BigInt(Math.round((s.autoSoldUsd ?? 0) * 1e6)), 0n);
      if (potUsdc > 0n && !b.cashPayoutTx) {
        const r = await this.engines.deps.wallet.sendUsdc({
          chain: "base",
          to: winner as Hex,
          amount: potUsdc,
          idemKey: `battle:${b.id}:cashpot`,
        });
        b.cashPayoutTx = r.txHash;
        b.cashPotUsd = Number(potUsdc) / 1e6;
        this.log(`⚔️ BATTLE ${b.id}: TURBO cash pot $${b.cashPotUsd} paid to ${winner} (${r.txHash})`);
        this.touchBattle(b);
      }
      if (b.seats.every((s) => !s.tokenId || s.settleTx) && (potUsdc === 0n || b.cashPayoutTx)) {
        b.status = "settled";
        // Only fully resolved once no freed-seat tombstone is outstanding — a late deposit
        // must still be findable after settlement (the top-of-tick sweep handles it).
        b.resolved = !(b.droppedSeats ?? []).length;
        const total = b.seats.reduce((sum, s) => sum + (s.card?.insuredUsd ?? 0), 0);
        b.note = undefined;
        this.log(`🏆 BATTLE ${b.id} SETTLED: ${winner} takes ${b.seats.length} cards ($${total} insured${b.cashPotUsd ? ` · $${b.cashPotUsd} cash pot` : ""})`);
        this.touchBattle(b);
      }
      return;
    }

    // Terminal-with-cleanup states: void / expired / cancelled.
    if (b.status === "void" || b.status === "expired" || b.status === "cancelled") {
      let unresolved = 0;
      for (const seat of b.seats) {
        if (seat.settleTx || seat.refunded) continue;
        // A ripped card in a void battle goes back to ITS OWN puller — nobody takes anyone's cards.
        if (seat.tokenId) {
          const owner = (await this.mirrorOwnerOf(seat.tokenId)).toLowerCase();
          if (owner === seat.wallet.toLowerCase()) {
            seat.settleTx = "(already returned)";
          } else if (owner === this.cfg.treasury.toLowerCase()) {
            const r = await this.engines.deps.mirror.transferTo({ tokenId: BigInt(seat.tokenId), to: seat.wallet, idemKey: `battle:${b.id}:return${seat.sagaId.slice(0, 10)}` });
            seat.settleTx = r.txHash;
            this.log(`⚔️ BATTLE ${b.id}: returned ${seat.card?.name ?? "card"} to its puller ${seat.wallet}`);
          } else {
            unresolved++;
          }
          this.touchBattle(b);
          continue;
        }
        const st = await this.ripStatus(seat.sagaId);
        const state = st.found ? String(st.state) : "unknown";
        if (state === "refunded") {
          seat.refunded = true;
          this.touchBattle(b);
        } else if (state === "awaiting_open") {
          await this.engines.rip.dispatch(seat.sagaId, { type: "GIFT_RECLAIM" });
          this.log(`⚔️ BATTLE ${b.id}: refunding parked seat of ${seat.wallet}`);
          unresolved++;
        } else if (!st.found || state === "await_deposit") {
          // Never paid — nothing to give back TODAY. But their deposit tx may still mine
          // later (join → wallet prompt → battle cancelled → tx confirms), so tombstone the
          // claim: the sweep finds the saga parked then and refunds it. Marking refunded
          // WITHOUT the tombstone stranded exactly that late deposit. (Adversarial review.)
          seat.refunded = true;
          (b.droppedSeats ??= []).push({ wallet: seat.wallet, sagaId: seat.sagaId });
          this.touchBattle(b);
        } else if (st.found && state === "completed" && st.mirror?.tokenId) {
          // The rip auto-healed to completed AFTER the void, so the seat never recorded its
          // mirror and the delivery path skipped it (card stranded at treasury). Record it now;
          // the tokenId branch above hands it to its puller on the next tick — idempotent transfer.
          seat.tokenId = st.mirror.tokenId;
          if (st.card) {
            seat.card = {
              mint: st.card.mint,
              name: st.card.name,
              rarity: String(st.card.rarity ?? "Rare"),
              insuredUsd: Number(st.card.insuredUsd) || 0,
              image: st.card.image,
              back: st.card.back,
              gradeCompany: st.card.gradeCompany,
              grade: st.card.grade,
              gradeNum: st.card.gradeNum,
            };
          }
          this.log(`⚔️ BATTLE ${b.id}: seat ${seat.wallet} rip healed post-void — delivering card #${st.mirror.tokenId} to its puller`);
          this.touchBattle(b);
          unresolved++;
        } else if (st.found && st.status === "manual") {
          unresolved++; // a human owns that saga; the battle stays visible until it resolves
        } else {
          unresolved++; // refunding in flight etc. — re-observe next tick
        }
      }
      await this.sweepDroppedSeats(b);
      if (unresolved === 0 && !(b.droppedSeats ?? []).length) {
        b.resolved = true;
        this.touchBattle(b);
      }
      return;
    }
  }

  /** A freed unpaid claim whose deposit landed late is real money parked in a saga no seat
   *  references — refund it. Tombstones clear once their saga is refunded or never funded. */
  private async sweepDroppedSeats(b: Battle): Promise<void> {
    if (!(b.droppedSeats ?? []).length) return;
    const keep: { wallet: string; sagaId: string }[] = [];
    for (const d of b.droppedSeats!) {
      const st = await this.ripStatus(d.sagaId);
      const state = st.found ? String(st.state) : "unknown";
      if (state === "awaiting_open") {
        await this.engines.rip.dispatch(d.sagaId, { type: "GIFT_RECLAIM" });
        this.log(`⚔️ BATTLE ${b.id}: late deposit on freed seat (${d.wallet}) — refunding`);
        keep.push(d); // until observed refunded
      } else if (state === "refunding" || (st.found && st.status === "running")) {
        keep.push(d);
      }
      // refunded / never-paid / unknown → tombstone clears
    }
    if (keep.length !== b.droppedSeats!.length) {
      b.droppedSeats = keep;
      this.touchBattle(b);
    }
  }

  // ---------------------------------------------------------------------------
  // MEMBER-BUY — buying a member's resale settles entirely on Base: CC listing cancelled,
  // mirror transfers seller -> buyer, seller paid from the buyer's deposit. The deposit is
  // the buyer's authorization (like rips). ALL settleability checks run BEFORE the buyer
  // deposits a cent.
  // ---------------------------------------------------------------------------

  async startMemberBuy(input: MemberBuyInput): Promise<void> {
    this.loadListings();
    const l = this.listings.get(input.cardMint);
    if (!l || l.status !== "live") throw new Error("this listing is no longer live");
    if (l.user.toLowerCase() !== input.seller.base.toLowerCase()) throw new Error("seller mismatch with the listing");
    if (String(l.mirrorTokenId) !== String(input.mirrorTokenId)) throw new Error("mirror mismatch with the listing");
    const askBase = BigInt(Math.round(l.priceUsd * 1_000_000));
    if (BigInt(input.priceUsdc) !== askBase) throw new Error(`price mismatch: the ask is $${l.priceUsd}`);
    // On-chain settleability: the seller still owns the mirror AND has approved the treasury
    // (collected at list time). Without these the transfer would revert AFTER the buyer paid.
    const { Contract } = await import("ethers");
    const mc = new Contract(
      this.cfg.mirror.address,
      ["function ownerOf(uint256) view returns (address)", "function isApprovedForAll(address,address) view returns (bool)"],
      this.cfg.evm.signer
    ) as unknown as { ownerOf(id: string): Promise<string>; isApprovedForAll(o: string, op: string): Promise<boolean> };
    const owner = await mc.ownerOf(String(input.mirrorTokenId));
    if (owner.toLowerCase() !== input.seller.base.toLowerCase()) throw new Error("the seller no longer owns this card's mirror");
    if (!(await mc.isApprovedForAll(input.seller.base, this.cfg.desk ?? this.cfg.treasury))) {
      throw new Error("this listing isn't settleable yet (the seller's approval is missing) — ask them to relist");
    }
    await this.engines.memberBuy.start(input);
    this.log(`startMemberBuy ${input.id} -> await_deposit (${l.name ?? input.cardMint} at $${l.priceUsd})`);
  }

  /** Poll a member-buy by saga id (public, JSON-safe). */
  async memberBuyStatus(id: string): Promise<Record<string, unknown>> {
    const inst = await this.engines.memberBuyStore.load(id);
    if (!inst) return { found: false };
    return {
      found: true,
      id: inst.id,
      state: String(inst.state),
      status: inst.status,
      cardMint: inst.ctx.cardMint,
      mirrorTokenId: inst.ctx.mirrorTokenId.toString(),
      at: inst.ctx.startedAt,
      card: inst.ctx.card,
      // The Robinhood tx that moved the mirror to the buyer (set from MIRROR_TRANSFERRED; always
      // present on "completed"). The ACP market-buy deliverable needs a real tx hash — without
      // this the seller can't distinguish a delivered member buy from a no-card outcome.
      transferTx: inst.ctx.transfer?.txHash,
      error: inst.ctx.error,
    };
  }

  /** Member-listing entry for a card in ANY status (undefined = never member-listed). The ACP
   *  market-buy quote uses this as a SELF-BUY guard: a mint tracked "live" or "delisted" is a
   *  card WE custody, so a CC-marketplace listing for it is (or just was) the treasury's own —
   *  never buyable. sold_* entries are NOT ours anymore (CC-filled; the buyer may relist). */
  memberListingFor(cardMint: string): MemberListing | undefined {
    this.loadListings();
    return this.listings.get(cardMint);
  }

  /** ALL of a user's member listings (any status) — the inventory uses sold_* to drop cards
   *  whose mirror left them via a marketplace sale. */
  listingsForUser(base: string): MemberListing[] {
    this.loadListings();
    this.syncMemberBuys(); // sync-on-read: the seller sees the sale instantly
    return [...this.listings.values()].filter((l) => l.user.toLowerCase() === base.toLowerCase());
  }

  /** AUTO-PAYOUT for CC-filled sales (maintenance tick): a listing the watcher marked
   *  sold_pending_payout gets its proceeds bridged Solana->Base and paid to the member —
   *  no human in the loop. Amount = ask minus CC's 2% fill fee (the exact split observed
   *  on-chain: a $20 fill pays the seller-side $19.60). Both legs are exactly-once (the
   *  durable bridge store's double-burn guard + the payout store's pinned nonces), so a
   *  crash or failed tick simply retries next tick without double-paying. */
  async payoutSoldListings(): Promise<void> {
    this.loadListings();
    for (const l of this.listings.values()) {
      if (l.status !== "sold_pending_payout") continue;
      const net = BigInt(Math.round(l.priceUsd * 0.98 * 1_000_000)); // ask - CC 2% fill fee
      try {
        await this.engines.deps.bridge.bridge({ from: "solana", to: "base", amount: net, idemKey: `salepay:${l.cardMint}:bridge` });
        const r = await this.engines.deps.wallet.sendUsdc({ chain: "base", to: l.user as Hex, amount: net, idemKey: `salepay:${l.cardMint}` });
        l.status = "sold_paid";
        l.payoutTx = r.txHash;
        this.persistListings();
        this.log(`✅ MEMBER SALE PAID OUT: ${l.name ?? l.cardMint} — $${(Number(net) / 1e6).toFixed(2)} to ${l.user} (${r.txHash.slice(0, 14)}…)`);
      } catch (e) {
        // Transient (bridge mid-flight, RPC) -> retried next tick; the idempotent legs make
        // that safe. Stays loudly pending until it lands.
        this.log(`sale payout pending for ${l.cardMint} (retrying next tick): ${String(e).slice(0, 140)}`);
      }
    }
  }

  /** Sync member-buy completions into the listings store (maintenance tick): a completed
   *  buy means the seller was PAID by the saga — mark sold_paid; a failed transfer after the
   *  CC cancel leaves the listing delisted (member relists in one click). */
  syncMemberBuys(): void {
    this.loadListings();
    let dirty = false;
    for (const inst of this.engines.memberBuyStore.list?.() ?? []) {
      const l = this.listings.get(inst.ctx.cardMint);
      if (!l || l.status !== "live") continue;
      if (inst.state === "completed") {
        l.status = "sold_paid";
        l.soldAt = Date.now();
        dirty = true;
        this.log(`MEMBER SALE SETTLED: ${l.name ?? l.cardMint} at $${l.priceUsd} — seller ${l.user} paid on Base (${inst.ctx.payout?.txHash ?? ""})`);
      } else if (inst.state === "refunded") {
        l.status = "delisted"; // CC listing was cancelled mid-flight; the member can relist
        dirty = true;
        this.log(`member buy ${inst.id} refunded — listing ${l.cardMint} marked delisted (relistable)`);
      }
    }
    if (dirty) this.persistListings();
  }

  // ---------------------------------------------------------------------------
  // OFFERS — a user's escrow-backed bid on a CC-listed card (offer saga). The deposit on
  // Base IS the start authorization (same as rips); cancel is signature-gated at the route.
  // ---------------------------------------------------------------------------

  /** Start an OFFER saga in await_deposit. One open offer per card globally — CC escrow is
   *  per-wallet (our treasury places all offers), so concurrent bids on one card collide. */
  async startOffer(input: OfferInput): Promise<void> {
    const open = (this.engines.offerStore.list?.() ?? []).find(
      (i) => i.ctx.cardMint === input.cardMint && i.status === "running"
    );
    if (open) throw new Error(`an offer on ${input.cardMint} is already open (${open.id})`);
    await this.engines.offer.start(input);
    this.log(`startOffer ${input.id} -> await_deposit ($${input.priceUsd} on ${input.cardMint})`);
  }

  /** Signed user action: cancel an open offer -> CC escrow releases -> refund bridges back. */
  async requestOfferCancel(input: { user: string; id: string }): Promise<void> {
    const inst = await this.engines.offerStore.load(input.id);
    if (!inst) throw new Error("unknown offer");
    if (inst.ctx.user.base.toLowerCase() !== input.user.toLowerCase()) throw new Error("this offer isn't yours");
    if (inst.state !== "open") throw new Error(`offer is ${String(inst.state)} — only open offers can be cancelled`);
    await this.engines.offer.dispatch(input.id, { type: "CANCEL_REQUESTED" });
  }

  /** Poll an offer by saga id (public, JSON-safe). */
  async offerStatus(id: string): Promise<Record<string, unknown>> {
    const inst = await this.engines.offerStore.load(id);
    if (!inst) return { found: false };
    return {
      found: true,
      id: inst.id,
      state: String(inst.state),
      status: inst.status,
      cardMint: inst.ctx.cardMint,
      priceUsd: inst.ctx.priceUsd,
      at: inst.ctx.startedAt,
      card: inst.ctx.card,
      mirror: inst.ctx.mirror ? { tokenId: inst.ctx.mirror.tokenId.toString(), txHash: inst.ctx.mirror.txHash } : undefined,
      error: inst.ctx.error,
    };
  }

  /** A user's offers (open + terminal) for the UI. JSON-safe. */
  offersForUser(base: string): Array<Record<string, unknown>> {
    return (this.engines.offerStore.list?.() ?? [])
      .filter((i) => i.ctx.user.base.toLowerCase() === base.toLowerCase())
      .map((i) => ({
        id: i.id,
        state: String(i.state),
        status: i.status,
        cardMint: i.ctx.cardMint,
        priceUsd: i.ctx.priceUsd,
        at: i.ctx.startedAt,
        cardName: i.ctx.card?.name,
        error: i.ctx.error,
      }));
  }

  /** FILL DETECTION (maintenance tick): an open offer fills when the seller accepts on CC —
   *  the card lands in OUR Solana custody. Two signals like the sale watcher? Not needed
   *  here: gaining custody of a card we bid on has exactly one cause. */
  async checkOffers(): Promise<void> {
    const custody = this.engines.deps.custody;
    if (!custody) return;
    for (const inst of this.engines.offerStore.list?.() ?? []) {
      if (inst.state !== "open") continue;
      try {
        if (await custody.holdsCard(inst.ctx.cardMint)) {
          this.log(`OFFER FILLED: ${inst.ctx.cardMint} at $${inst.ctx.priceUsd} for ${inst.ctx.user.base} — minting mirror`);
          await this.engines.offer.dispatch(inst.id, { type: "OFFER_FILLED" });
        }
      } catch {
        /* transient RPC — next tick */
      }
    }
  }

  /** SALE DETECTION (maintenance tick): if a live-listed card's real NFT has LEFT our Solana
   *  custody, it sold on CC — the proceeds sit in the treasury and the member is owed. Until
   *  the payout saga ships, mark it loudly for manual payout (never silent). */
  async checkListings(): Promise<void> {
    this.loadListings();
    const custody = this.engines.deps.custody;
    if (!custody) return;
    for (const l of this.listings.values()) {
      // Watch LIVE listings AND delisted ones: "delisted" can be a database fiction while the
      // on-chain CC listing stays fillable (exactly how the Piplup sold invisibly on
      // 2026-06-11 — our store said delisted, a real buyer filled the still-active listing).
      // Custody loss on any not-yet-sold listing means it sold SOMEWHERE; flag it.
      if (l.status !== "live" && l.status !== "delisted") continue;
      try {
        // TWO independent signals before declaring a sale: the NFT left our Solana wallet AND
        // CC no longer associates the card with us. (A listing may ESCROW the NFT out of our
        // wallet without any sale — one signal alone would false-alarm.)
        const held = await custody.holdsCard(l.cardMint);
        if (held) continue;
        // An INSTANT SELL (CC buyback) also takes the card out of custody — but the sell saga
        // already paid the member. Close the listing quietly instead of flagging a payout.
        const instantSold = (this.engines.sellStore.list?.() ?? []).some(
          (i) => i.ctx.cardMint === l.cardMint && i.state === "completed"
        );
        if (instantSold) {
          l.status = "sold_paid";
          this.persistListings();
          continue;
        }
        const stillOurs = await this.engines.deps.cc.ownsCardOnCc(l.cardMint);
        if (stillOurs) continue; // escrowed for the listing, not sold
        l.status = "sold_pending_payout";
        l.soldAt = Date.now();
        this.persistListings();
        this.log(
          `🚨 MEMBER LISTING SOLD: ${l.name ?? l.cardMint} at $${l.priceUsd} — owed to ${l.user}. ` +
            `Proceeds are in the Solana treasury; pay out manually until the payout saga ships.`
        );
      } catch {
        /* transient RPC — next tick */
      }
    }
  }

  /** Warm the metadata cache for every minted mirror (boot-time, best-effort, sequential —
   *  a handful of tokens today; revisit if nextId grows past a few hundred). */
  async prewarmMeta(): Promise<void> {
    const { Contract } = await import("ethers");
    const mc = new Contract(this.cfg.mirror.address, ["function nextId() view returns (uint256)"], this.cfg.evm.signer) as unknown as {
      nextId(): Promise<bigint>;
    };
    const next = Number(await mc.nextId());
    for (let id = 1; id < Math.min(next, 500); id++) {
      try {
        await this.mirrorMeta(String(id));
      } catch {
        /* transient — the route's 503 path handles live requests */
      }
    }
    this.log(`meta prewarm: ${Math.max(0, next - 1)} token(s) cached`);
  }

  /**
   * The user's mirrors straight from the CHAIN (ownerOf scan over nextId) — works on a fresh
   * worker with zero saga history. The card's metadata resolves from the backing Solana asset.
   */
  private async onChainMirrors(base: string): Promise<Array<Exclude<RipStatus, { found: false }>>> {
    // Reuse the 5-min-cached holders index (ONE shared mirror scan) instead of re-issuing an
    // ownerOf per token on every /rips load — that per-request scan was ~270 sequential RPC
    // round-trips (~12s, the profile/inventory slowness). holdersByOwner already excludes
    // treasury/desk custody and carries the enriched card (with the Solana-metadata fallback
    // already resolved during the scan), so a wallet's owned mirrors are now a map lookup.
    const byOwner = await this.holdersByOwner();
    const slabs = byOwner.get(base.toLowerCase()) ?? [];
    const cardByTokenId = this.ripCardIndex();
    return slabs.map((s) => {
      // The rip record is the RICHER source (adds the card back art); fall back to the slab's
      // own fields (already enriched by the holders scan) when there is no local mint record.
      const known = cardByTokenId.get(s.tokenId)?.card;
      const card: CardRef = known ?? {
        mint: s.mint,
        name: s.name,
        rarity: s.rarity ?? "Uncommon",
        insuredUsd: s.insuredUsd,
        image: s.image,
        gradeCompany: s.gradeCompany,
        grade: s.grade,
        gradeNum: s.gradeNum,
      };
      return {
        found: true as const,
        id: `mirror-${s.tokenId}`,
        state: "completed",
        status: "done",
        card,
        mirror: { tokenId: s.tokenId, txHash: "" as Hex },
      };
    });
  }

  /** Rip history indexed by mirror tokenId — the RICH source for a mirror's card. Every
   *  mint lands in some rip saga with full name/value/art/grade, WHATEVER wallet that saga
   *  ran under (battle rips run under the TREASURY, so a battle-won mirror is in no
   *  player's own history). Newest record wins per tokenId. */
  private ripCardIndex(): Map<string, { card: CardRef; at: number }> {
    const cardByTokenId = new Map<string, { card: CardRef; at: number }>();
    for (const i of this.engines.ripStore.list?.() ?? []) {
      const tid = i.ctx.mirror?.tokenId?.toString();
      const card = sanitizeCard(i.ctx.card);
      if (!tid || !card) continue;
      const at = i.ctx.startedAt ?? 0;
      const prev = cardByTokenId.get(tid);
      if (!prev || at >= prev.at) cardByTokenId.set(tid, { card, at });
    }
    return cardByTokenId;
  }

  // ---- HOLDERS: every wallet holding a SLAB on the app ----
  private holdersCache: { at: number; byOwner: Map<string, HolderSlab[]> } | null = null;
  private holdersScanInflight: Promise<Map<string, HolderSlab[]>> | null = null;

  /** Full mirror scan grouped by owner (lowercased), enriched from the rip records.
   *  SLABS only — this never looks at token balances. Treasury custody (battles in
   *  flight, sale escrow, parked orphans) is NOT "holding" and is excluded. The scan is
   *  one ownerOf per token, so it's cached for 5 minutes and deduped in-flight. */
  async holdersByOwner(): Promise<Map<string, HolderSlab[]>> {
    const now = Date.now();
    if (this.holdersCache && now - this.holdersCache.at < 5 * 60_000) return this.holdersCache.byOwner;
    if (this.holdersScanInflight) return this.holdersScanInflight;
    this.holdersScanInflight = (async () => {
      const { Contract } = await import("ethers");
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const bs58 = require("bs58") as { encode(b: Buffer | Uint8Array): string };
      const mc = new Contract(
        this.cfg.mirror.address,
        [
          "function nextId() view returns (uint256)",
          "function ownerOf(uint256) view returns (address)",
          "function solanaMint(uint256) view returns (bytes32)",
        ],
        this.cfg.evm.signer
      ) as unknown as { nextId(): Promise<bigint>; ownerOf(id: number): Promise<string>; solanaMint(id: number): Promise<string> };
      const next = Number(await mc.nextId());
      const index = this.ripCardIndex();
      const treasury = this.cfg.treasury.toLowerCase();
      const desk = this.cfg.desk?.toLowerCase();
      const byOwner = new Map<string, HolderSlab[]>();
      // Scan EVERY minted token. This was capped at `Math.min(next, 500)`, so once supply passed
      // 500 any tokenId >= 500 silently vanished from inventory / holders / profile even though the
      // owner still held it. ownerOf is batched in parallel chunks so the full scan stays fast as
      // supply grows (still one scan per 5-min cache window). A card only lands under a wallet when
      // that wallet is its CURRENT on-chain owner, so sold and custody cards are excluded here.
      const OWNER_CHUNK = 40;
      for (let start = 1; start < next; start += OWNER_CHUNK) {
        const ids: number[] = [];
        for (let id = start; id < Math.min(start + OWNER_CHUNK, next); id++) ids.push(id);
        const owners = await Promise.all(ids.map((id) => mc.ownerOf(id).then((o) => o.toLowerCase()).catch(() => null)));
        for (let k = 0; k < ids.length; k++) {
          const id = ids[k]!;
          const owner = owners[k];
          if (!owner || owner === treasury || owner === desk) continue; // burned / sold / custody — not holding
          let card = index.get(String(id))?.card;
          if (!card) {
            // minted by another instance / restored state — the Solana metadata is the fallback
            try {
              const b32 = await mc.solanaMint(id);
              const mint = bs58.encode(Buffer.from(b32.slice(2), "hex"));
              const sol = await this.solanaNftMeta(mint);
              card = { mint, name: sol.name ?? "Graded Card", rarity: sol.rarity ?? "Uncommon", insuredUsd: sol.insuredUsd ?? 0, image: sol.image, back: sol.back };
            } catch {
              continue; // metadata unresolvable — skip this token
            }
          }
          const slab: HolderSlab = {
            tokenId: String(id),
            mint: card.mint,
            name: card.name,
            insuredUsd: card.insuredUsd,
            image: card.image,
            rarity: card.rarity,
            gradeCompany: card.gradeCompany,
            grade: card.grade,
            gradeNum: card.gradeNum,
          };
          const list = byOwner.get(owner) ?? [];
          list.push(slab);
          byOwner.set(owner, list);
        }
      }
      this.holdersCache = { at: Date.now(), byOwner };
      return byOwner;
    })().finally(() => {
      this.holdersScanInflight = null;
    });
    return this.holdersScanInflight;
  }

  // ---- $FLETCHER holdings (profile stat + the gold verified badge) ----
  private fletcherPxCache: { at: number; px: number } | null = null;

  /** DexScreener price for $FLETCHER, cached 5 min — profiles must never hammer the API.
   *  A miss returns 0 (tokens still display; the USD figure just reads $0 until it heals). */
  private async fletcherPriceUsd(): Promise<number> {
    if (this.fletcherPxCache && Date.now() - this.fletcherPxCache.at < 5 * 60_000) return this.fletcherPxCache.px;
    const token = process.env.FLETCHER_TOKEN || "0x5f18b02b8320ef1c5b7d7a5a8bad482a767f4716";
    try {
      const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${token}`, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(8000),
      });
      if (r.ok) {
        const pairs = ((await r.json()) as { pairs?: { baseToken?: { address?: string }; priceUsd?: string; liquidity?: { usd?: number } }[] }).pairs ?? [];
        const mine = pairs
          .filter((p) => String(p?.baseToken?.address ?? "").toLowerCase() === token.toLowerCase() && Number(p?.priceUsd) > 0)
          .sort((a, b) => Number(b?.liquidity?.usd ?? 0) - Number(a?.liquidity?.usd ?? 0));
        const px = Number(mine[0]?.priceUsd);
        if (Number.isFinite(px) && px > 0) {
          this.fletcherPxCache = { at: Date.now(), px };
          return px;
        }
      }
    } catch {
      /* price feed blip — fall through */
    }
    return this.fletcherPxCache?.px ?? 0;
  }

  /** A wallet's $FLETCHER position: whole tokens + USD value. The profile shows it as the
   *  HODL stat, and >= $50 earns the gold verified badge (same floor as giveaway eligibility). */
  async fletcherHoldings(wallet: string): Promise<{ tokens: number; usd: number }> {
    const token = process.env.FLETCHER_TOKEN || "0x5f18b02b8320ef1c5b7d7a5a8bad482a767f4716";
    const { Contract, formatUnits } = await import("ethers");
    const erc = new Contract(token, ["function balanceOf(address) view returns (uint256)"], this.cfg.evm.signer) as unknown as {
      balanceOf(a: string): Promise<bigint>;
    };
    const bal = await erc.balanceOf(wallet);
    const tokens = Number(formatUnits(bal, 18));
    const px = await this.fletcherPriceUsd();
    return { tokens, usd: tokens * px };
  }

  /** Read the real card's Metaplex metadata (raw RPC, no DAS dependency) + its hosted JSON. */
  private async solanaNftMeta(
    mint: string
  ): Promise<{ name?: string; image?: string; back?: string; insuredUsd?: number; rarity?: string; attributes?: unknown[] }> {
    if (!this.cfg.bridge?.solanaRpc) return {};
    const { Connection, PublicKey } = await import("@solana/web3.js");
    const conn = new Connection(this.cfg.bridge.solanaRpc, "confirmed");
    const META_PROG = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
    const [pda] = PublicKey.findProgramAddressSync(
      [Buffer.from("metadata"), META_PROG.toBuffer(), new PublicKey(mint).toBuffer()],
      META_PROG
    );
    const acc = await conn.getAccountInfo(pda);
    if (!acc) return {};
    // Metaplex layout: key(1) updateAuth(32) mint(32), then borsh strings name/symbol/uri
    // (u32 length + zero-padded utf8).
    const d = acc.data;
    let o = 1 + 32 + 32;
    const readStr = () => {
      const len = d.readUInt32LE(o);
      o += 4;
      const s = d.subarray(o, o + len).toString("utf8").replace(/\0+$/g, "");
      o += len;
      return s;
    };
    const onChainName = readStr();
    readStr(); // symbol
    const uri = readStr();
    if (!uri) return { name: onChainName };
    try {
      const j = (await (await fetch(uri, { signal: AbortSignal.timeout(8000) })).json()) as {
        name?: string;
        image?: string;
        attributes?: unknown[];
        properties?: { files?: { uri?: string; cc_cdn?: string }[] };
      };
      const files = j.properties?.files ?? [];
      const attrs = new Map(
        (j.attributes ?? [])
          .filter((a): a is { trait_type?: unknown; value?: unknown } => !!a && typeof a === "object")
          .map((a) => [String(a.trait_type), a.value])
      );
      const insured = Number(attrs.get("Insured Value"));
      const rarity = attrs.get("Rarity");
      return {
        name: j.name || onChainName,
        image: files[0]?.cc_cdn || j.image,
        back: files[1]?.cc_cdn || files[1]?.uri,
        insuredUsd: Number.isFinite(insured) && insured > 0 ? insured : undefined,
        rarity: typeof rarity === "string" && rarity ? rarity : undefined,
        attributes: j.attributes,
      };
    } catch {
      return { name: onChainName };
    }
  }

  /** Full CC card metadata by Solana mint — the REAL back (files[1]) + the full attribute set
   *  (grade, set, year, …). The thin feeds (giveaway wins, recent pulls) only carry name/image/value,
   *  so the Card Details modal hydrates from this by mint. Metadata is immutable post-mint -> memoized;
   *  a miss (RPC unset/blip -> no attributes) is NOT cached so it retries. Returns null on a miss. */
  async cardByMint(mint: string): Promise<{ name?: string; image?: string; back?: string; valueUsd: number; grade?: string; year?: string; attrs: Record<string, string> } | null> {
    const cached = this.cardByMintCache.get(mint);
    if (cached) return cached;
    const meta = await this.solanaNftMeta(mint);
    const attributes = Array.isArray(meta.attributes) ? meta.attributes : [];
    if (attributes.length === 0) return null; // unresolved (no RPC / bad uri) — don't cache, let it retry
    const attrs: Record<string, string> = {};
    for (const a of attributes as { trait_type?: unknown; value?: unknown }[]) {
      if (a && a.trait_type != null) attrs[String(a.trait_type)] = String(a.value);
    }
    const company = attrs["Grading Company"];
    const gradeNum = attrs["GradeNum"];
    const grade = (company && gradeNum ? `${company} ${gradeNum}` : attrs["The Grade"]) || undefined;
    const out = {
      name: meta.name,
      image: meta.image,
      back: meta.back,
      valueUsd: meta.insuredUsd ?? (Number(attrs["Insured Value"]) || 0),
      grade,
      year: attrs["Year"] || undefined,
      attrs,
    };
    this.cardByMintCache.set(mint, out);
    return out;
  }

  /** Resolve a mirror TOKEN ID to its backing Solana mint + on-chain state + owner. Returns null for
   *  a non-existent/burned token (ownerOf reverts). Shared by cardByToken/valueByToken. */
  private async mirrorOnChain(tokenId: string): Promise<{ mint: string; state: number; owner: string } | null> {
    const { Contract } = await import("ethers");
    const mc = new Contract(
      this.cfg.mirror.address,
      [
        "function solanaMint(uint256) view returns (bytes32)",
        "function state(uint256) view returns (uint8)",
        "function ownerOf(uint256) view returns (address)",
      ],
      this.cfg.evm.signer
    ) as unknown as {
      solanaMint(id: string): Promise<string>;
      state(id: string): Promise<bigint>;
      ownerOf(id: string): Promise<string>;
    };
    let b32: string;
    let st: bigint;
    let owner: string;
    try {
      [b32, st, owner] = await Promise.all([mc.solanaMint(tokenId), mc.state(tokenId), mc.ownerOf(tokenId)]);
    } catch {
      return null; // token doesn't exist / burned — ownerOf reverts
    }
    if (!b32 || b32 === "0x" + "0".repeat(64)) return null;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const bs58 = require("bs58") as { encode(b: Buffer | Uint8Array): string };
    return { mint: bs58.encode(Buffer.from(b32.slice(2), "hex")), state: Number(st), owner };
  }

  /** Public integration endpoint (GET /card-by-token/<id>): normalized card for a mirror TOKEN ID —
   *  the shape an external machine (e.g. the RWA acquisition machine) reads to display/price a
   *  deposited or won mirror. Discrete grade/set/year fields, the full raw attribute map (authoritative),
   *  and the live on-chain state + owner. Returns null for an unknown token. */
  async cardByToken(tokenId: string): Promise<
    | {
        tokenId: string;
        mint: string;
        name?: string;
        image?: string;
        back?: string;
        gradingCompany?: string;
        grade?: string;
        gradeNum?: string;
        set?: string;
        year?: string;
        insuredUsd: number;
        state: number;
        stateLabel: string;
        owner: string;
        attrs: Record<string, string>;
      }
    | null
  > {
    const on = await this.mirrorOnChain(tokenId);
    if (!on) return null;
    const card = await this.cardByMint(on.mint).catch(() => null); // RPC blip -> null; still return on-chain facts
    const a = card?.attrs ?? {};
    return {
      tokenId: String(tokenId),
      mint: on.mint,
      name: card?.name,
      image: card?.image,
      back: card?.back,
      gradingCompany: a["Grading Company"] || undefined,
      grade: card?.grade,
      gradeNum: a["GradeNum"] || undefined,
      set: a["Set"] || a["Set Name"] || undefined,
      year: card?.year,
      insuredUsd: card?.valueUsd ?? 0,
      state: on.state,
      stateLabel: MIRROR_STATE_LABELS[on.state] ?? String(on.state),
      owner: on.owner,
      attrs: a,
    };
  }

  /** Public integration endpoint (GET /value/<id>): live USD value for a mirror TOKEN ID — the CC
   *  insured value plus the LIVE buyback quote (what it actually cashes out for right now). An external
   *  machine prices prizes / cash-outs off this. Returns null for an unknown token. */
  async valueByToken(tokenId: string): Promise<
    | { tokenId: string; mint: string; insuredUsd: number; buyback: { available: boolean; usdc: string; usd: number }; state: number; stateLabel: string }
    | null
  > {
    const on = await this.mirrorOnChain(tokenId);
    if (!on) return null;
    const [card, quote] = await Promise.all([
      this.cardByMint(on.mint).catch(() => null),
      this.sellQuote(on.mint).catch(() => ({ available: false, amountUsdc: "0" })),
    ]);
    return {
      tokenId: String(tokenId),
      mint: on.mint,
      insuredUsd: card?.valueUsd ?? 0,
      buyback: { available: quote.available, usdc: quote.amountUsdc, usd: Number(quote.amountUsdc) / 1e6 },
      state: on.state,
      stateLabel: MIRROR_STATE_LABELS[on.state] ?? String(on.state),
    };
  }

  /**
   * Ops/migration: import TERMINAL rip instances from another worker instance (e.g. moving
   * history onto a new host). Running sagas are refused (they'd fight the source worker);
   * existing ids are skipped, so the call is idempotent.
   */
  async importRips(instances: unknown[]): Promise<{ imported: number; skipped: number }> {
    const TERMINAL = new Set(["completed", "auto_sold", "refunded", "manual_review"]);
    let imported = 0;
    let skipped = 0;
    for (const raw of instances) {
      const inst = raw as { id?: string; state?: string; status?: string; ctx?: Record<string, unknown> };
      if (!inst?.id || !inst.state || !TERMINAL.has(String(inst.state)) || !inst.ctx) {
        skipped++;
        continue;
      }
      if (await this.engines.ripStore.load(inst.id)) {
        skipped++;
        continue;
      }
      await this.engines.ripStore.save({
        id: inst.id,
        kind: "rip",
        state: inst.state,
        ctx: inst.ctx,
        status: inst.status === "manual" ? "manual" : "done",
        history: ["imported"],
      } as never);
      imported++;
    }
    this.log(`importRips: ${imported} imported, ${skipped} skipped`);
    return { imported, skipped };
  }

  /** A confirmed Intake deposit -> confirm the matching rip OR offer saga. Unknown/duplicate
   * deposits are ignored (the reducer treats a re-delivered event as a no-op). */
  async onDeposit(d: DepositSeen): Promise<void> {
    const inst = await this.engines.ripStore.load(d.sagaId);
    if (inst) {
      if (inst.status !== "running") return;
      // CROSS-LANE GUARD: a $FLETCHER-lane saga must only ever be confirmed by the
      // FletcherIntake watcher. A USDG deposit tagged with a fletcher saga id (client bug or
      // margin-dodge attempt — the fletcher quote is margin-free) is auto-refunded on the spot:
      // the saga stays at await_deposit for its real token deposit, nothing confirms here.
      if (inst.ctx?.payLane === "fletcher") {
        this.log(`🚨 ALERT — USDG deposit ${d.sagaId} tagged a $FLETCHER-lane saga; auto-refunding the USDG, saga unconfirmed`);
        try {
          await this.engines.intake.refund(d.sagaId);
        } catch (e) {
          if (!/nothing/i.test(String(e))) this.log(`   USDG misdeposit refund failed (deposit parked in Intake): ${String(e).slice(0, 160)}`);
        }
        return;
      }
      // UNDERPAYMENT GATE: the saga's declared pricePaidUsdc is what refunds pay out and what
      // the margin sweep is computed from — confirming a deposit SMALLER than declared would
      // let a hostile caller under-deposit past the /rip margin check and, on a failed buy, be
      // refunded treasury money they never paid. Hold the saga instead (deposit stays safe in
      // Intake; the alert is the operator's cue). Overpayment is fine — sweep takes what's held.
      const declared = inst.ctx?.pricePaidUsdc !== undefined ? BigInt(inst.ctx.pricePaidUsdc) : 0n;
      if (d.amount !== undefined && declared > 0n && BigInt(d.amount) < declared) {
        this.log(
          `🚨 ALERT — needs a human: deposit ${d.sagaId} UNDERPAID (${d.amount} < declared ${declared}) — saga held, deposit parked in Intake`,
        );
        return;
      }
      this.log(`deposit ${d.sagaId} confirmed (${d.txHash.slice(0, 12)}…)`);
      await this.engines.rip.dispatch(d.sagaId, { type: "DEPOSIT_CONFIRMED", txHash: d.txHash as Hex });
      return;
    }
    const off = await this.engines.offerStore.load(d.sagaId);
    if (off) {
      if (off.status !== "running") return;
      this.log(`offer deposit ${d.sagaId} confirmed (${d.txHash.slice(0, 12)}…)`);
      await this.engines.offer.dispatch(d.sagaId, { type: "DEPOSIT_CONFIRMED", txHash: d.txHash as Hex });
      return;
    }
    const mb = await this.engines.memberBuyStore.load(d.sagaId);
    if (mb) {
      if (mb.status !== "running") return;
      this.log(`member-buy deposit ${d.sagaId} confirmed (${d.txHash.slice(0, 12)}…)`);
      await this.engines.memberBuy.dispatch(d.sagaId, { type: "DEPOSIT_CONFIRMED", txHash: d.txHash as Hex });
      return;
    }
    const red = this.redemptionBySaga(d.sagaId);
    if (red) {
      await this.onRedemptionPaid(red, d);
      return;
    }
    this.log(`deposit for unknown saga ${d.sagaId} (frontend must start the saga first) — ignored`);
  }

  /** A deposit seen on the FLETCHER Intake -> confirm the matching $FLETCHER-lane rip saga.
   *  Judged ONLY against the token amount frozen in the saga at quote time and the saga's age —
   *  never a live re-price (the TTL bounds price exposure; a re-price would refund users on
   *  every feed blip). Re-delivered events are no-ops downstream, same as onDeposit. */
  async onFletcherDeposit(d: DepositSeen): Promise<void> {
    const fintake = this.engines.fletcherIntake;
    if (!fintake) return; // watcher is only wired when the intake exists, but stay safe
    const inst = await this.engines.ripStore.load(d.sagaId);
    if (!inst) {
      this.log(`$FLETCHER deposit for unknown saga ${d.sagaId} — ignored (frontend must start the saga first)`);
      return;
    }
    if (inst.status !== "running") return;
    // CROSS-LANE GUARD (mirror of onDeposit's): tokens tagged with a USDG-lane saga would be
    // valued as 6dp USDG by everything downstream — 10^12 off. Auto-refund, never confirm.
    if (inst.ctx?.payLane !== "fletcher") {
      this.log(`🚨 ALERT — $FLETCHER deposit ${d.sagaId} tagged a USDG-lane saga; auto-refunding the tokens, saga unconfirmed`);
      try {
        await fintake.refund(d.sagaId);
      } catch (e) {
        if (!/nothing/i.test(String(e))) this.log(`   token misdeposit refund failed (parked in FletcherIntake): ${String(e).slice(0, 160)}`);
      }
      return;
    }
    // STATE GUARD (load-bearing): past await_deposit the deposit may be mid-sweep — a
    // re-delivered event (boot replay) that hit the expiry branch here would refund tokens
    // the sweep is about to take, and the sweep's idempotent "nothing" catch would then let
    // the bridge move treasury USDG with no deposit behind it. Later-state re-deliveries are
    // strict no-ops.
    if (String(inst.state) !== "await_deposit") return;
    const declared = inst.ctx.fletcherAmountWei !== undefined ? BigInt(inst.ctx.fletcherAmountWei) : 0n;
    if (declared <= 0n) {
      this.log(`🚨 ALERT — $FLETCHER saga ${d.sagaId} has no declared token amount; deposit parked, needs a human`);
      return;
    }
    const verdict = fletcherDepositVerdict(declared, BigInt(d.amount), inst.ctx.startedAt ?? 0);
    if (verdict === "underpaid") {
      this.log(
        `🚨 ALERT — needs a human: $FLETCHER deposit ${d.sagaId} UNDERPAID (${d.amount} < declared ${declared} − tolerance) — saga held, tokens parked in FletcherIntake`,
      );
      return;
    }
    // DAILY CAP — enforced HERE, where money actually arrives, and counted in the SAME
    // synchronous block as the check (no await between them, so N concurrent deposit events
    // cannot all read the pre-drain counter — Node runs this section atomically). The cap is
    // the stated bound on the lane's oracle risk: without it, a burst of pre-opened sagas
    // funded inside one TTL window would front unbounded treasury USDG at a stale price.
    // A past-cap deposit takes the same in-kind refund exit as an expired one.
    const stickerUsd = Number(BigInt(inst.ctx.pricePaidUsdc ?? 0n)) / 1e6;
    const pastCap = dailySpentUsd() + stickerUsd > flDailyCapUsd();
    if (!pastCap && verdict === "confirm") countDailyUsd(stickerUsd);
    if (verdict === "expired" || pastCap) {
      // Past the quote TTL + grace, the frozen price can no longer be trusted; past the cap,
      // the exposure budget is spent. Either way: refund the EXACT tokens (on-chain idempotent)
      // and settle the saga cleanly; INTAKE_REFUNDED is the await_deposit reducer's
      // operator-refund event, reused verbatim.
      this.log(`$FLETCHER deposit ${d.sagaId} ${pastCap ? "landed past the daily cap" : "arrived past quote TTL+grace"} — auto-refunding tokens, saga -> refunded`);
      try {
        const r = await fintake.refund(d.sagaId);
        await this.engines.rip.dispatch(d.sagaId, { type: "INTAKE_REFUNDED", txHash: r.txHash });
      } catch (e) {
        if (/nothing/i.test(String(e))) {
          // Refund already landed (a prior attempt whose INTAKE_REFUNDED dispatch was lost to a
          // crash, or a re-delivered event) — settle the saga instead of leaving a zombie.
          await this.engines.rip.dispatch(d.sagaId, { type: "INTAKE_REFUNDED", txHash: `0x${"0".repeat(64)}` as Hex });
          return;
        }
        this.log(`🚨 ALERT — ${pastCap ? "past-cap" : "expired"} $FLETCHER deposit ${d.sagaId} refund FAILED (${String(e).slice(0, 160)}) — tokens parked, needs a human`);
      }
      return;
    }
    // Record what was ACTUALLY deposited (tolerance allows up to 50bps under; overpays happen
    // too) — every later in-kind refund pays this, never the quoted figure, so the treasury
    // can neither over-refund an underpayer nor pocket an overpayer's excess.
    if (BigInt(d.amount) !== declared) {
      inst.ctx.fletcherAmountWei = BigInt(d.amount);
      await this.engines.ripStore.save(inst);
    }
    this.log(`$FLETCHER deposit ${d.sagaId} confirmed (${d.txHash.slice(0, 12)}…)`);
    await this.engines.rip.dispatch(d.sagaId, { type: "DEPOSIT_CONFIRMED", txHash: d.txHash as Hex });
  }

  /** The redemption shipping fee landed. Take the mirror off the user, then let a human ship.
   *
   *  Order is payment → escrow (not escrow → payment) so an abandoned request never strands
   *  someone's mirror: nothing moves until they've actually paid. The mirror is ESCROWED to the
   *  treasury, never burned — MirrorCard.redeem() parks a token in `Redeeming` whose only exit
   *  is a Wormhole ack that adapters/acks.solana.ts cannot yet publish, so calling it would
   *  brick the token permanently. Escrow is what the SELL saga already does and it is reversible.
   *
   *  Idempotent via redeem-paid.json: the Intake watcher re-delivers on restart/catch-up. */
  private async onRedemptionPaid(red: RedemptionRequest, d: DepositSeen): Promise<void> {
    if (isRedeemPaid(d.sagaId)) {
      this.log(`redemption ${red.id}: deposit ${d.sagaId} already processed — ignoring redelivery`);
      return;
    }
    this.log(`📦 REDEMPTION ${red.id} paid (${d.txHash.slice(0, 12)}…) — escrowing mirror #${red.mirrorTokenId}`);
    this.updateRedemption(red.id, { status: "paid", paidAt: Date.now() });

    try {
      const r = await this.engines.deps.mirror.escrow({ tokenId: BigInt(red.mirrorTokenId), idemKey: `redeem:${red.id}` });
      // Mark the mint BEFORE flipping to escrowed: mirror.live.ts's recycle branch may hand a
      // treasury-parked mirror to the next ripper, and this card is never returning to the vault.
      markMintRedeemed(red.cardMint);
      markRedeemPaid(d.sagaId);
      this.updateRedemption(red.id, { status: "escrowed", escrowTx: r.txHash });
      this.log(`📦 REDEMPTION ${red.id} → escrowed (${String(r.txHash).slice(0, 12)}…) — ready to ship by hand`);
    } catch (e) {
      // Money is in the treasury but the mirror is still the user's. Do NOT mark paid — a retry
      // (or a redelivered deposit) should be able to escrow again. A human resolves: retry the
      // escrow, or refund. setRedemptionStatus() refuses to ship from this state.
      this.updateRedemption(red.id, { status: "manual_review", note: `escrow failed: ${String(e).slice(0, 300)}` });
      this.log(`🚨 REDEMPTION ${red.id}: PAID but escrow FAILED — ${String(e).slice(0, 200)} (manual review; do not ship)`);
    }
  }

  /** Boot: resume in-flight sagas, catch up missed deposits, then watch live. */
  async start(fromBlock = 0): Promise<void> {
    // ROLLBACK GUARD: if FLETCHER_INTAKE_ADDR was unset while token-lane sagas are still in
    // flight, this boot is DEAF to their deposits and their refunds cannot run. Scream on every
    // boot (the alert webhook carries it) — the fix is always to restore the env, never to wait.
    if (!this.engines.fletcherIntake) {
      const stranded = [];
      for (const id of this.engines.ripStore.runningIds()) {
        const i = await this.engines.ripStore.load(id);
        if (i?.ctx?.payLane === "fletcher") stranded.push(id);
      }
      if (stranded.length) {
        this.log(
          `🚨 ALERT — ${stranded.length} in-flight $FLETCHER saga(s) but FLETCHER_INTAKE_ADDR is UNSET — their deposits/refunds are STRANDED until it is restored: ${stranded.slice(0, 5).join(", ")}${stranded.length > 5 ? "…" : ""}`,
        );
      }
    }
    for (const id of this.engines.ripStore.runningIds()) {
      this.log(`resume rip ${id}`);
      await this.engines.rip.resume(id);
    }
    for (const id of this.engines.sellStore.runningIds()) {
      this.log(`resume sell ${id}`);
      await this.engines.sell.resume(id);
    }
    for (const id of this.engines.offerStore.runningIds()) {
      this.log(`resume offer ${id}`);
      await this.engines.offer.resume(id);
    }
    for (const id of this.engines.memberBuyStore.runningIds()) {
      this.log(`resume member-buy ${id}`);
      await this.engines.memberBuy.resume(id);
    }
    for (const d of await this.engines.intake.pastDeposits(fromBlock)) {
      await this.onDeposit(d);
    }
    this.unwatch = this.engines.intake.watch((d) => {
      void this.onDeposit(d).catch((e) => this.log(`onDeposit error: ${String(e)}`));
    });
    // $FLETCHER Intake watcher — runs whenever the address is configured, INDEPENDENT of the
    // FLETCHER_LANE mode: a rollback (lane off) must never go deaf to an already-sent deposit.
    // Same catch-up cursor as the main intake (same chain, replay is idempotent).
    if (this.engines.fletcherIntake) {
      for (const d of await this.engines.fletcherIntake.pastDeposits(fromBlock)) {
        await this.onFletcherDeposit(d);
      }
      this.unwatchFletcher = this.engines.fletcherIntake.watch((d) => {
        void this.onFletcherDeposit(d).catch((e) => this.log(`onFletcherDeposit error: ${String(e)}`));
      });
      this.log("worker live — watching FletcherIntake deposits too");
    }
    this.log("worker live — watching Intake deposits");
  }

  stop(): void {
    this.unwatch?.();
    this.unwatch = undefined;
    this.unwatchFletcher?.();
    this.unwatchFletcher = undefined;
    this.log("worker stopped");
  }
}
