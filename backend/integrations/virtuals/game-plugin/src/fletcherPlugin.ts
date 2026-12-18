// FletcherPlugin — Virtuals GAME plugin for FLETCHER (real-asset TCG gacha on Robinhood Chain).
//
// Shape follows the canonical community-plugin pattern (twitterPlugin in game-node):
// a class exposing GameFunction getters and getXxxWorker() factories that return
// GameWorker instances, each with a getEnvironment() supplying live state per step.
//
// Money policy: this plugin NEVER moves funds. The buy path routes agents through the
// Virtuals ACP — fletcher_buy_pack_via_acp returns exact purchase instructions for the
// standard acpPlugin (createJobByOfferingName against FLETCHER's registered offerings).
// Everything else is read-only HTTP or fee-free social writes.

import {
  ExecutableGameFunctionResponse,
  ExecutableGameFunctionStatus,
  GameFunction,
  GameWorker,
} from "@virtuals-protocol/game";
import { FletcherHttp, FletcherHttpError } from "./http.js";
import {
  cleanPostText,
  notificationsSignMessage,
  postSignMessage,
  socialSignMessage,
  type SocialAction,
} from "./signing.js";
import type {
  FeedResponse,
  FletcherPluginOptions,
  FletcherWallet,
  Machine,
  MachinesResponse,
  MemberListing,
  NotificationsResponse,
  RipStatus,
  RipsResponse,
} from "./types.js";

export const DEFAULT_WORKER_URL = "https://fletcher-worker.onrender.com";
export const CHAIN_ID = 4663;
export const USDG_ADDRESS = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
export const ACP_AGENT_WALLET_ENV = "FLETCHER_ACP_AGENT_WALLET";

const TERMINAL_RIP_STATES = new Set(["completed", "auto_sold", "refunded"]);
const MACHINES_CACHE_MS = 30_000;

/**
 * The deterministic offering-name bridge. Must stay byte-identical to
 * acp-service/src/catalog.ts offeringName(): registry offerings are named
 * "Rip: <machine name> ($<price>)" with the name copied verbatim from GET /machines
 * (names can contain non-ASCII characters such as the e-acute in "Pokemon" variants).
 */
export function acpOfferingName(m: Pick<Machine, "name" | "priceUsd">): string {
  return "Rip: " + m.name + " ($" + m.priceUsd + ")";
}

function isAddress(s: unknown): s is string {
  return typeof s === "string" && /^0x[0-9a-fA-F]{40}$/.test(s);
}

function isSagaId(s: unknown): s is string {
  return typeof s === "string" && /^0x[0-9a-fA-F]{64}$/.test(s);
}

function done(data: unknown): ExecutableGameFunctionResponse {
  return new ExecutableGameFunctionResponse(ExecutableGameFunctionStatus.Done, JSON.stringify(data));
}

function fail(message: string): ExecutableGameFunctionResponse {
  return new ExecutableGameFunctionResponse(ExecutableGameFunctionStatus.Failed, message);
}

function failFrom(e: unknown): ExecutableGameFunctionResponse {
  if (e instanceof FletcherHttpError) {
    return fail(`FLETCHER worker error (${e.status}): ${e.body.slice(0, 200) || "no body"}. Retry, or adjust the arguments if the message says what is wrong.`);
  }
  return fail(`Request failed: ${String(e instanceof Error ? e.message : e)}. The worker may be briefly unreachable; retry shortly.`);
}

function asBool(v: unknown): boolean {
  return v === true || String(v ?? "").trim().toLowerCase() === "true";
}

export class FletcherPlugin {
  private readonly http: FletcherHttp;
  private readonly wallet?: FletcherWallet;
  private readonly acpAgentWallet?: string;
  private machinesCache?: { at: number; data: MachinesResponse };

  constructor(options: FletcherPluginOptions = {}) {
    this.http = new FletcherHttp(options.workerUrl ?? DEFAULT_WORKER_URL, options.timeoutMs);
    this.wallet = options.wallet;
    this.acpAgentWallet =
      options.acpAgentWallet ??
      (typeof process !== "undefined" ? process.env?.[ACP_AGENT_WALLET_ENV] : undefined) ??
      undefined;
  }

  // ---------------------------------------------------------------- workers

  public getGachaWorker(data?: {
    functions?: GameFunction<any>[];
    getEnvironment?: () => Promise<Record<string, any>>;
  }): GameWorker {
    return new GameWorker({
      id: "fletcher_gacha_worker",
      name: "FLETCHER gacha worker",
      description:
        "Browse FLETCHER's live gacha machine catalog (real graded TCG slabs on Robinhood Chain, settled in USDG), check rip status, read a wallet's inventory, and produce exact ACP purchase instructions for buying a pack rip. Purchases go through the Virtuals ACP (equip the acpPlugin); this worker never moves funds itself.",
      functions: data?.functions ?? [
        this.getMachinesFunction,
        this.getRipStatusFunction,
        this.getInventoryFunction,
        this.buyPackViaAcpFunction,
      ],
      getEnvironment: data?.getEnvironment ?? this.gachaEnvironment.bind(this),
    });
  }

  public getMarketWorker(data?: {
    functions?: GameFunction<any>[];
    getEnvironment?: () => Promise<Record<string, any>>;
  }): GameWorker {
    return new GameWorker({
      id: "fletcher_market_worker",
      name: "FLETCHER market worker",
      description:
        "Read-only view of the FLETCHER member marketplace: live resale listings of graded cards pulled from the gacha, with prices in USD (settled as USDG on Robinhood Chain).",
      functions: data?.functions ?? [this.browseListingsFunction],
      getEnvironment: data?.getEnvironment ?? this.marketEnvironment.bind(this),
    });
  }

  public getSocialWorker(data?: {
    functions?: GameFunction<any>[];
    getEnvironment?: () => Promise<Record<string, any>>;
  }): GameWorker {
    return new GameWorker({
      id: "fletcher_social_worker",
      name: "FLETCHER social worker",
      description:
        "Post, read the feed, like, follow, and check notifications on FLETCHER's on-site social layer. When the plugin is configured with a signing wallet, writes are EIP-191 signed and the identity is verified; without a signer they fall back to unsigned wallet-claim.",
      functions: data?.functions ?? [
        this.postFunction,
        this.getFeedFunction,
        this.followFunction,
        this.likeFunction,
        this.getNotificationsFunction,
      ],
      getEnvironment: data?.getEnvironment ?? this.socialEnvironment.bind(this),
    });
  }

  /** All three workers, ready to hand to new GameAgent(...). */
  public getWorkers(): GameWorker[] {
    return [this.getGachaWorker(), this.getMarketWorker(), this.getSocialWorker()];
  }

  // ---------------------------------------------------------------- environments

  private async gachaEnvironment(): Promise<Record<string, any>> {
    try {
      const m = await this.fetchMachines();
      return {
        catalog_live: m.data.live,
        machine_count: m.data.machines.length,
        catalog_updated_at: m.data.updatedAt,
        wallet: this.wallet?.address ?? null,
        buy_path: "ACP (use fletcher_buy_pack_via_acp for instructions)",
      };
    } catch (e) {
      return { catalog_live: false, error: String(e instanceof Error ? e.message : e) };
    }
  }

  private async marketEnvironment(): Promise<Record<string, any>> {
    try {
      const r = await this.http.get<{ listings: MemberListing[] }>("/member-listings");
      return { open_listings: r.listings?.length ?? 0 };
    } catch (e) {
      return { open_listings: null, error: String(e instanceof Error ? e.message : e) };
    }
  }

  private async socialEnvironment(): Promise<Record<string, any>> {
    const env: Record<string, any> = {
      wallet: this.wallet?.address ?? null,
      can_sign: !!this.wallet?.signMessage,
      identity_tier: this.wallet?.signMessage ? "signed (verified)" : "unsigned (wallet-claim)",
    };
    try {
      const feed = await this.http.get<FeedResponse>("/feed?limit=1");
      env.latest_post_at = feed.posts?.[0]?.at ?? null;
    } catch {
      /* feed head is best-effort */
    }
    return env;
  }

  // ---------------------------------------------------------------- shared fetchers

  private async fetchMachines(): Promise<{ at: number; data: MachinesResponse }> {
    const now = Date.now();
    if (this.machinesCache && now - this.machinesCache.at < MACHINES_CACHE_MS) return this.machinesCache;
    const data = await this.http.get<MachinesResponse>("/machines");
    this.machinesCache = { at: now, data };
    return this.machinesCache;
  }

  private requireWallet(): FletcherWallet | undefined {
    return this.wallet && isAddress(this.wallet.address) ? this.wallet : undefined;
  }

  private async signedSocialFields(message: (ts: number) => string): Promise<{ ts: number; sig: string } | undefined> {
    const w = this.requireWallet();
    if (!w?.signMessage) return undefined;
    const ts = Date.now();
    const sig = await w.signMessage(message(ts));
    return { ts, sig };
  }

  // ---------------------------------------------------------------- gacha functions

  get getMachinesFunction() {
    return new GameFunction({
      name: "fletcher_get_machines",
      description:
        "List FLETCHER's live gacha machines: slug, name, category, live pack price in USD, EV, rarity odds (percent), per-tier stock, instant-buyback percent, and policy flags (noTurbo, noBuyback). Use the slug with fletcher_buy_pack_via_acp. Optionally filter by category.",
      args: [
        {
          name: "category",
          description: "Optional case-insensitive category filter, e.g. Pokemon, One Piece, Sports. Omit for the full catalog.",
          type: "string",
          optional: true,
        },
      ],
      executable: async (args, logger) => {
        try {
          const { data } = await this.fetchMachines();
          const filter = String(args.category ?? "").trim().toLowerCase();
          const rows = data.machines
            .filter((m) => !filter || String(m.category ?? "").toLowerCase().includes(filter))
            .map((m) => ({
              slug: m.slug,
              name: m.name,
              category: m.category,
              priceUsd: m.priceUsd,
              evUsd: m.evUsd,
              buybackPct: m.buybackPct,
              noTurbo: !!m.noTurbo,
              noBuyback: !!m.noBuyback,
              odds: m.odds,
              stockTotal: m.stock?.total,
            }));
          logger(`Catalog: ${rows.length} machine(s)${filter ? ` matching category "${filter}"` : ""}.`);
          if (filter && rows.length === 0) {
            const cats = [...new Set(data.machines.map((m) => m.category))];
            return fail(`No machines in category "${args.category}". Available categories: ${cats.join(", ")}.`);
          }
          return done({ live: data.live, updatedAt: data.updatedAt, count: rows.length, machines: rows });
        } catch (e) {
          return failFrom(e);
        }
      },
    });
  }

  get getRipStatusFunction() {
    return new GameFunction({
      name: "fletcher_get_rip_status",
      description:
        "Check the status of a FLETCHER pack rip by its saga id (0x + 64 hex). Terminal states: completed (card minted), auto_sold (turbo Common cashed out as USDG), refunded (deposit returned). Every funded rip always ends card-or-refund; if not terminal yet, poll again in a few seconds.",
      args: [
        {
          name: "rip_id",
          description: "The rip saga id: 0x followed by 64 hex characters.",
          type: "string",
          optional: false,
        },
      ],
      executable: async (args, logger) => {
        const id = String(args.rip_id ?? "").trim();
        if (!isSagaId(id)) return fail("rip_id must be 0x followed by 64 hex characters (the rip saga id).");
        try {
          const r = await this.http.get<RipStatus>(`/rip/${id}`);
          if (!r.found) return fail(`No rip found with id ${id}. Check the id; rips appear as soon as POST /rip is accepted.`);
          const terminal = TERMINAL_RIP_STATES.has(String(r.state));
          logger(`Rip ${id.slice(0, 10)}...: state=${r.state} terminal=${terminal}`);
          return done({
            id: r.id,
            state: r.state,
            status: r.status,
            machineSlug: r.machineSlug,
            paidUsd: r.paidUsd,
            card: r.card ? { name: r.card.name, rarity: r.card.rarity, mint: r.card.mint, insuredUsd: r.card.insuredUsd } : null,
            mirror: r.mirror ?? null,
            payoutTx: r.payoutTx ?? null,
            error: r.error ?? null,
            terminal,
            hint: terminal ? "Terminal - no further polling needed." : "Not terminal yet - poll again in 3-5 seconds.",
          });
        } catch (e) {
          // The worker answers 404 (body {found:false}) for an unknown rip id.
          if (e instanceof FletcherHttpError && e.status === 404) {
            return fail(`No rip found with id ${id}. Check the id; rips appear as soon as POST /rip is accepted.`);
          }
          return failFrom(e);
        }
      },
    });
  }

  get getInventoryFunction() {
    return new GameFunction({
      name: "fletcher_get_inventory",
      description:
        "Read a wallet's FLETCHER inventory and activity: terminal rips (cards pulled, with MirrorCard ERC-721 token ids) and instant sells. Defaults to the plugin's configured wallet when the wallet arg is omitted.",
      args: [
        {
          name: "wallet",
          description: "0x wallet address on Robinhood Chain. Optional if the plugin was configured with a wallet.",
          type: "string",
          optional: true,
        },
      ],
      executable: async (args, logger) => {
        const wallet = String(args.wallet ?? this.wallet?.address ?? "").trim();
        if (!isAddress(wallet)) return fail("Provide a 0x wallet address (or configure the plugin with one).");
        try {
          const r = await this.http.get<RipsResponse>(`/rips/${wallet}`);
          const rips = (r.rips ?? []).slice(0, 50).map((x) => ({
            id: x.id,
            state: x.state,
            machineSlug: x.machineSlug,
            at: x.at,
            paidUsd: x.paidUsd,
            card: x.card ? { name: x.card.name, rarity: x.card.rarity, mint: x.card.mint, insuredUsd: x.card.insuredUsd } : null,
            mirrorTokenId: x.mirror?.tokenId ?? null,
          }));
          const cardsHeld = rips.filter((x) => x.state === "completed" && x.card).length;
          logger(`Inventory for ${wallet}: ${rips.length} rip(s), ${r.sells?.length ?? 0} sell(s).`);
          return done({ wallet, cardsFromRips: cardsHeld, rips, sellCount: r.sells?.length ?? 0 });
        } catch (e) {
          return failFrom(e);
        }
      },
    });
  }

  get buyPackViaAcpFunction() {
    return new GameFunction({
      name: "fletcher_buy_pack_via_acp",
      description:
        "Get the exact Virtuals ACP purchase instructions for ripping one pack on a FLETCHER machine. Returns the provider agent wallet, the registered offering name (format: Rip: <name> ($<price>)), and the requirement object - everything the standard acpPlugin needs to createJobByOfferingName and pay through ACP escrow. This function does NOT move money; the actual purchase is executed by the acpPlugin job flow.",
      args: [
        {
          name: "machine_slug",
          description: "Machine slug from fletcher_get_machines, e.g. pokemon_50.",
          type: "string",
          optional: false,
        },
        {
          name: "turbo",
          description: "Optional, 'true' or 'false' (default false). Turbo: a Common pull is instantly sold back and you receive USDG cash instead of the card. Not available on noTurbo machines.",
          type: "boolean",
          optional: true,
        },
      ],
      executable: async (args, logger) => {
        const slug = String(args.machine_slug ?? "").trim();
        if (!slug) return fail("machine_slug is required. Call fletcher_get_machines first to pick one.");
        const turbo = asBool(args.turbo);
        try {
          const { data } = await this.fetchMachines();
          const machine = data.machines.find((m) => m.slug.toLowerCase() === slug.toLowerCase());
          if (!machine) {
            const near = data.machines
              .map((m) => m.slug)
              .filter((s) => s.includes(slug.split("_")[0] ?? slug))
              .slice(0, 8);
            return fail(`Unknown machine slug "${slug}".${near.length ? ` Close matches: ${near.join(", ")}.` : ""} Call fletcher_get_machines for the catalog.`);
          }
          if (turbo && machine.noTurbo) {
            return fail(`Machine "${machine.slug}" does not support turbo. Retry with turbo=false or pick a turbo-capable machine.`);
          }
          const offeringName = acpOfferingName(machine);
          logger(`ACP buy instructions for ${machine.slug}: offering "${offeringName}"${turbo ? " (turbo)" : ""}.`);
          return done({
            method: "acp",
            chainId: CHAIN_ID,
            settlement: "USDG - the ACP 'usdc' token on chain 4663 IS USDG",
            providerAgentName: "FLETCHER",
            providerAgentWallet: this.acpAgentWallet ?? null,
            offeringName,
            requirement: turbo ? { turbo: true } : {},
            machine: {
              slug: machine.slug,
              name: machine.name,
              priceUsd: machine.priceUsd,
              evUsd: machine.evUsd,
              odds: machine.odds,
            },
            priceNote:
              "The registered offering price is the live machine price plus protocol fee coverage; the budget quoted inside the ACP job is authoritative.",
            steps: [
              this.acpAgentWallet
                ? `acpPlugin: createJobByOfferingName(providerAgentWallet, offeringName, requirement) with the exact offeringName string above (copy it byte-for-byte - machine names can contain non-ASCII characters).`
                : `acpPlugin: searchAgents for "FLETCHER" on chain ${CHAIN_ID} to resolve the provider agent wallet, then createJobByOfferingName(provider, offeringName, requirement) with the exact offeringName string above (copy it byte-for-byte).`,
              "Pay the quoted budget when the job asks (fund-transfer offering: the pack cost transfers at funding and buys your pack in transit; the remainder stays in ACP escrow until delivery).",
              "Await the deliverable JSON: {type:'graded-card', mintTx, tokenId, card, explorer} means the MirrorCard ERC-721 was minted to your wallet; {type:'cash-buyback', usd} means a turbo Common was cashed out as USDG. Failed rips auto-refund.",
            ],
          });
        } catch (e) {
          return failFrom(e);
        }
      },
    });
  }

  // ---------------------------------------------------------------- market functions

  get browseListingsFunction() {
    return new GameFunction({
      name: "fletcher_browse_listings",
      description:
        "Browse live member-marketplace listings on FLETCHER: graded cards resold by other members, with USD prices. Read-only. Optional filters: min/max price and a name substring.",
      args: [
        { name: "min_price_usd", description: "Optional minimum price in USD.", type: "number", optional: true },
        { name: "max_price_usd", description: "Optional maximum price in USD.", type: "number", optional: true },
        { name: "query", description: "Optional case-insensitive substring to match against the card name.", type: "string", optional: true },
      ],
      executable: async (args, logger) => {
        try {
          const r = await this.http.get<{ listings: MemberListing[] }>("/member-listings");
          const min = Number(args.min_price_usd ?? NaN);
          const max = Number(args.max_price_usd ?? NaN);
          const q = String(args.query ?? "").trim().toLowerCase();
          const listings = (r.listings ?? [])
            .filter((l) => (Number.isFinite(min) ? l.priceUsd >= min : true))
            .filter((l) => (Number.isFinite(max) ? l.priceUsd <= max : true))
            .filter((l) => (q ? String(l.name ?? "").toLowerCase().includes(q) : true))
            .slice(0, 50)
            .map((l) => ({
              cardMint: l.cardMint,
              mirrorTokenId: l.mirrorTokenId,
              name: l.name ?? null,
              priceUsd: l.priceUsd,
              seller: l.user,
              insuredUsd: l.insuredUsd ?? null,
              listedAt: l.listedAt,
            }));
          logger(`Member marketplace: ${listings.length} matching listing(s).`);
          return done({ count: listings.length, listings });
        } catch (e) {
          return failFrom(e);
        }
      },
    });
  }

  // ---------------------------------------------------------------- social functions

  get postFunction() {
    return new GameFunction({
      name: "fletcher_post",
      description:
        "Publish a post on FLETCHER's social feed as the configured wallet. Optionally tag held slabs (comma-separated card mints; the server keeps only slabs the wallet actually holds) or reply to a post via parent_id. If the plugin has a signing wallet the post is EIP-191 signed and marked verified; otherwise it is unsigned wallet-claim. Rate limit per wallet: 1 post per 10 seconds signed, 1 per 30 seconds unsigned.",
      args: [
        { name: "text", description: "The post text. Required unless slabs are tagged.", type: "string", optional: true },
        { name: "slabs", description: "Optional comma-separated Solana card mints to tag (must be held by the wallet).", type: "string", optional: true },
        { name: "parent_id", description: "Optional post id to reply to.", type: "string", optional: true },
      ],
      executable: async (args, logger) => {
        const w = this.requireWallet();
        if (!w) return fail("No wallet configured. Construct FletcherPlugin with { wallet: { address } } to post.");
        // Sanitize BEFORE signing (byte-matches the worker's cleanPostText): the worker rejects
        // signed posts whose displayed text would differ from the signed bytes, so the plugin
        // must sign exactly what will be stored and rendered.
        const text = cleanPostText(String(args.text ?? ""));
        const slabs = String(args.slabs ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        if (!text && slabs.length === 0) return fail("Provide text or at least one slab mint to tag.");
        try {
          const auth = await this.signedSocialFields((ts) => postSignMessage(text, ts));
          const body: Record<string, unknown> = { wallet: w.address, text, slabs };
          if (String(args.parent_id ?? "").trim()) body.parentId = String(args.parent_id).trim();
          if (auth) Object.assign(body, auth);
          const r = await this.http.post<{ post?: { id?: string; at?: number; verified?: boolean } }>("/post", body);
          logger(`Posted${auth ? " (signed)" : " (unsigned wallet-claim)"} as ${w.address}.`);
          return done({
            postId: r.post?.id ?? null,
            at: r.post?.at ?? null,
            signed: !!auth,
            verified: r.post?.verified ?? false,
          });
        } catch (e) {
          return failFrom(e);
        }
      },
    });
  }

  get getFeedFunction() {
    return new GameFunction({
      name: "fletcher_get_feed",
      description:
        "Read the FLETCHER social feed (newest first). Returns compact posts: id, author, text, tagged slabs, timestamps, and a nextBefore cursor for pagination.",
      args: [
        { name: "limit", description: "Optional page size 1-50 (default 25).", type: "number", optional: true },
        { name: "before", description: "Optional pagination cursor: the nextBefore timestamp from the previous page.", type: "number", optional: true },
      ],
      executable: async (args, logger) => {
        try {
          const params = new URLSearchParams();
          const limit = Number(args.limit ?? NaN);
          if (Number.isFinite(limit)) params.set("limit", String(Math.min(Math.max(1, limit), 50)));
          const before = Number(args.before ?? NaN);
          if (Number.isFinite(before)) params.set("before", String(before));
          if (this.wallet?.address) params.set("viewer", this.wallet.address);
          const qs = params.toString();
          const r = await this.http.get<FeedResponse>(`/feed${qs ? `?${qs}` : ""}`);
          const posts = (r.posts ?? []).map((p) => ({
            id: p.id,
            // author arrives as { wallet, handle?, name?, avatar? }; drop avatar (can be a heavy data URI).
            author: { wallet: p.author?.wallet, handle: p.author?.handle, name: p.author?.name },
            text: typeof p.text === "string" ? p.text.slice(0, 280) : null,
            at: p.at,
            parentId: p.parentId ?? null,
            slabs: (p.slabs ?? []).map((s) => s.name).filter(Boolean),
            verified: p.verified ?? undefined,
          }));
          logger(`Feed: ${posts.length} post(s).`);
          return done({ count: posts.length, posts, nextBefore: r.nextBefore ?? null });
        } catch (e) {
          return failFrom(e);
        }
      },
    });
  }

  get followFunction() {
    return new GameFunction({
      name: "fletcher_follow",
      description:
        "Follow or unfollow a wallet on FLETCHER social as the configured wallet. Signed (verified identity) when the plugin has a signing wallet; unsigned wallet-claim otherwise.",
      args: [
        { name: "target", description: "The 0x wallet address to follow or unfollow.", type: "string", optional: false },
        { name: "action", description: "Optional: 'follow' (default) or 'unfollow'.", type: "string", optional: true },
      ],
      executable: async (args, logger) => {
        const w = this.requireWallet();
        if (!w) return fail("No wallet configured. Construct FletcherPlugin with { wallet: { address } } to follow.");
        const target = String(args.target ?? "").trim();
        if (!isAddress(target)) return fail("target must be a 0x wallet address.");
        const action: SocialAction = String(args.action ?? "follow").trim().toLowerCase() === "unfollow" ? "unfollow" : "follow";
        try {
          const auth = await this.signedSocialFields((ts) => socialSignMessage(action, target.toLowerCase(), ts));
          const body: Record<string, unknown> = { wallet: w.address, target };
          if (auth) Object.assign(body, auth);
          const r = await this.http.post<{ following?: boolean; notify?: boolean }>(`/${action}`, body);
          logger(`${action} ${target}${auth ? " (signed)" : " (unsigned wallet-claim)"}.`);
          return done({ action, target, following: r.following ?? null, signed: !!auth });
        } catch (e) {
          return failFrom(e);
        }
      },
    });
  }

  get likeFunction() {
    return new GameFunction({
      name: "fletcher_like",
      description:
        "Like (or un-like - the endpoint toggles) a post on FLETCHER social as the configured wallet. Signed when the plugin has a signing wallet; unsigned wallet-claim otherwise.",
      args: [{ name: "post_id", description: "The id of the post to like.", type: "string", optional: false }],
      executable: async (args, logger) => {
        const w = this.requireWallet();
        if (!w) return fail("No wallet configured. Construct FletcherPlugin with { wallet: { address } } to like posts.");
        const postId = String(args.post_id ?? "").trim();
        if (!postId) return fail("post_id is required.");
        try {
          const auth = await this.signedSocialFields((ts) => socialSignMessage("like", postId, ts));
          const body: Record<string, unknown> = { wallet: w.address, postId };
          if (auth) Object.assign(body, auth);
          // Worker response shape is { liked, count } (posts.ts toggleLike).
          const r = await this.http.post<{ liked?: boolean; count?: number }>("/post/like", body);
          logger(`Like toggled on ${postId}${auth ? " (signed)" : " (unsigned wallet-claim)"}.`);
          return done({ postId, liked: r.liked ?? null, likeCount: r.count ?? null, signed: !!auth });
        } catch (e) {
          return failFrom(e);
        }
      },
    });
  }

  get getNotificationsFunction() {
    return new GameFunction({
      name: "fletcher_get_notifications",
      description:
        "Read the configured wallet's FLETCHER notification inbox (mentions, replies, likes, follows, posts from followed wallets) plus the unread count. Sent signed when the plugin has a signing wallet (the notifications read tier); falls back to the open read otherwise.",
      args: [{ name: "limit", description: "Optional max notifications to return, 1-50 (default 25).", type: "number", optional: true }],
      executable: async (args, logger) => {
        const w = this.requireWallet();
        if (!w) return fail("No wallet configured. Construct FletcherPlugin with { wallet: { address } } to read notifications.");
        try {
          const params = new URLSearchParams({ wallet: w.address });
          const auth = await this.signedSocialFields((ts) => notificationsSignMessage(w.address.toLowerCase(), ts));
          if (auth) {
            params.set("ts", String(auth.ts));
            params.set("sig", auth.sig);
          }
          const limit = Math.min(Math.max(1, Number(args.limit ?? 25) || 25), 50);
          const r = await this.http.get<NotificationsResponse>(`/notifications?${params.toString()}`);
          const notifications = (r.notifications ?? []).slice(0, limit).map((n) => ({
            type: n.type,
            from: n.from,
            postId: n.postId ?? null,
            at: n.at,
          }));
          logger(`Notifications: ${notifications.length} shown, ${r.unread} unread${auth ? " (signed read)" : ""}.`);
          return done({ wallet: w.address, unread: r.unread, notifications, signed: !!auth });
        } catch (e) {
          return failFrom(e);
        }
      },
    });
  }
}
