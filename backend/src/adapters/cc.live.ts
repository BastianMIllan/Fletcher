// Live Collector Crypt adapter. Drives the documented gacha buy flow:
//   generatePack -> (sign) -> submitTransaction -> openPack
// Payment is USDC transferred from our treasury (the `playerAddress`); the
// pulled NFT is routed to our vault via `altPlayerAddress`.
//
// Endpoint shapes per https://docs.collectorcrypt.com/gacha/api (2026-06-03).
// NOTE: the buy flow is validated live on devnet via src/probe/cc-devnet.ts —
// signing details (versioned vs legacy tx) are confirmed there before mainnet.

import type { CardRef } from "../orchestrator/types";
import { PermanentError } from "../orchestrator/runner";
import type { CcAdapter } from "./cc";
import type { Signer } from "./signer";

const HOSTS = {
  devnet: "https://dev-gacha.collectorcrypt.com",
  mainnet: "https://gacha.collectorcrypt.com",
} as const;

// The MARKETPLACE API is a DIFFERENT host from the gacha one (buying a listed card lives here).
const MARKET_HOSTS = {
  devnet: "https://dev-api.collectorcrypt.com",
  mainnet: "https://api.collectorcrypt.com",
} as const;

export type CcLiveConfig = {
  // OPTIONAL. The gacha flow works keyless; a key only attributes revenue share.
  apiKey?: string;
  // Turbo mode AUTO-SELLS a Common win for USDC instead of giving the card. DEFAULT OFF —
  // the user wants the real card, not instant cash. A machine that's low on *Common* cards
  // returns 500 "Machine is empty" with turbo off (try again / another machine / restock);
  // turbo on lets it always fulfill by auto-selling the common. We expose it as a per-rip
  // choice; the auto-sell path only runs when the user explicitly opts in.
  turbo?: boolean;
  // Payment token symbol CC charges the player in (we pay from bridged USDC on Solana).
  // CC's own frontend sends this. Default "USDC".
  token?: string;
  network: "devnet" | "mainnet";
  player: Signer; // our Solana treasury = the "player" that won the card; signs the buyback
  baseUrl?: string;
  // Marketplace API host (api.collectorcrypt.com). Distinct from the gacha `baseUrl`.
  marketUrl?: string;
  // The wallet that HOLDS won cards (the vault). Used as `wallet` for the buyback
  // eligibility check. Defaults to `player.address` if the treasury also custodies.
  vault?: string;
  // Where CC sends the buyback USDC (`altRecipient`). Defaults to the player. We bridge
  // from here to Base to pay the user.
  buybackRecipient?: string;
  /** Durable pull-state file (REQUIRED in production): persists each pull's memo/signedTx/result
   *  keyed by idemKey, so a crash or transient error between paying CC and opening the pack
   *  NEVER buys a second pack on retry — the retry recovers the SAME pack. */
  stateFile?: string;
};

type PullState = { memo?: string; signedTx?: string; result?: CardRef };

/** Tiny durable map for pull recovery (atomic temp+rename writes, same as the bridge store). */
function pullStore(path?: string) {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("node:fs") as typeof import("node:fs");
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { dirname } = require("node:path") as typeof import("node:path");
  let m: Record<string, PullState> = {};
  if (path) {
    try {
      if (fs.existsSync(path)) m = JSON.parse(fs.readFileSync(path, "utf8")) as Record<string, PullState>;
      else fs.mkdirSync(dirname(path), { recursive: true });
    } catch (e) {
      throw new Error(`cc pull-state file ${path} is unreadable/corrupt — fix or remove it before serving: ${String(e)}`);
    }
  }
  const flush = () => {
    if (!path) return;
    const tmp = `${path}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(m, null, 2));
    fs.renameSync(tmp, path);
  };
  return {
    get: (k?: string): PullState | undefined => (k ? m[k] : undefined),
    merge: (k: string | undefined, v: PullState) => {
      if (!k) return;
      m[k] = { ...m[k], ...v };
      flush();
    },
  };
}

/** Thrown when a card is past CC's 72h buyback window (or never eligible). The SELL
 *  saga treats this as a clean "do not pay" — return the mirror, route to a listing.
 *  PermanentError: a CC decline is deterministic; retrying it 3x just delays the abort. */
export class BuybackNotAvailableError extends PermanentError {
  readonly code = "BUYBACK_NOT_AVAILABLE";
  constructor(mint: string) {
    super(`CC buyback not available for ${mint} (past the 72h window or not a pack pull)`);
  }
}

type GenerateResp = { memo: string; transaction: string };
type SubmitResp = { success: boolean; signature: string; confirmationStatus: string };
type OpenResp = {
  success: boolean;
  transactionSignature: string;
  nft_address: string;
  nftWon: unknown; // a DAS asset OBJECT (see parseWon) — never render/store it raw
  rarity: string;
  points: number;
  roll: string;
  code?: string; // "TURBO_MODE_BUYBACK" when a Common was auto-sold for cash
  buybackAmount?: number; // USDC base units (6dp) paid back when turbo auto-sells a Common
};

async function post<T>(url: string, apiKey: string | undefined, body: unknown): Promise<T> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (apiKey) headers["x-api-key"] = apiKey; // only sent for revenue-share attribution
  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`CC POST ${url} -> ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

/** POST that tolerates CC's marketplace endpoints returning either JSON or a RAW base64
 *  transaction string (documented: "the unsigned transaction as a base64 string" — it is NOT
 *  JSON-quoted; parsing it as JSON crashed the first live member listing). */
async function postLoose<T>(url: string, apiKey: string | undefined, body: unknown): Promise<T | string> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (apiKey) headers["x-api-key"] = apiKey;
  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`CC POST ${url} -> ${res.status}: ${text.slice(0, 300)}`);
  try {
    return JSON.parse(text) as T;
  } catch {
    return text.trim(); // raw base64 tx (or other plain-text payload)
  }
}

/** Broadcast a signed marketplace tx. Tolerant of JSON ({success, signature}) AND raw-text
 *  responses — a parse crash AFTER the chain accepted the tx would report a false failure on
 *  a listing/buy that actually went live. */
async function broadcastMarket(
  marketBase: string,
  apiKey: string | undefined,
  wallet: string,
  signedTransaction: string,
  nftAddress: string
): Promise<{ success: boolean; signature: string }> {
  const raw = await postLoose<{ success?: boolean; signature?: string; message?: string }>(
    `${marketBase}/marketplace/broadcast`,
    apiKey,
    { wallet, signedTransaction, nftAddress }
  );
  if (typeof raw === "string") return { success: raw.length > 0, signature: raw }; // raw signature
  if (!raw.success) throw new Error(`CC marketplace/broadcast failed: ${JSON.stringify(raw).slice(0, 200)}`);
  return { success: true, signature: raw.signature ?? "" };
}

async function get<T>(url: string): Promise<T> {
  const res = await fetch(url, { method: "GET" });
  if (!res.ok) throw new Error(`CC GET ${url} -> ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

type CcNft = { nft_address?: string; name?: string; image?: string; insured_value?: number | string };

// openPack's `nftWon` is a full DAS asset OBJECT (content.metadata/files) — NOT a string,
// despite our original typing. Rendering it raw crashed the first kept-card reveal. This is
// the PRIMARY metadata source for the won card (the pool listing often no longer contains a
// just-won card, so enrich() can miss).
type DasNft = {
  content?: {
    json_uri?: string;
    files?: { uri?: string; cc_cdn?: string; cdn_uri?: string }[];
    links?: { image?: string };
    metadata?: { name?: string; attributes?: { trait_type?: string; value?: unknown }[] };
  };
};

export type WonCard = {
  name?: string;
  image?: string;
  back?: string;
  insuredUsd?: number;
  gradeCompany?: string;
  grade?: string;
  gradeNum?: string;
  jsonUri?: string;
};

/** CC attribute rows -> the explicit grading fields. Shared by the DAS payload and the
 *  hosted-JSON fallback — both carry the same trait_type names. */
function gradingFromAttrs(attributes?: { trait_type?: string; value?: unknown }[]): Pick<WonCard, "gradeCompany" | "grade" | "gradeNum" | "insuredUsd"> {
  const attrs = new Map((attributes ?? []).map((a) => [String(a?.trait_type), a?.value]));
  const str = (k: string) => {
    const v = attrs.get(k);
    return typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" ? String(v) : undefined;
  };
  const insured = Number(attrs.get("Insured Value"));
  return {
    gradeCompany: str("Grading Company"),
    grade: str("The Grade"),
    gradeNum: str("GradeNum"),
    insuredUsd: Number.isFinite(insured) && insured > 0 ? insured : undefined,
  };
}

export function parseWon(nftWon: unknown): WonCard {
  if (typeof nftWon === "string") return { name: nftWon || undefined };
  if (!nftWon || typeof nftWon !== "object") return {};
  const das = nftWon as DasNft;
  const meta = das.content?.metadata;
  const img = (f?: { uri?: string; cc_cdn?: string; cdn_uri?: string }) => f?.cc_cdn || f?.cdn_uri || f?.uri;
  return {
    name: meta?.name || undefined,
    image: img(das.content?.files?.[0]) || das.content?.links?.image,
    back: img(das.content?.files?.[1]), // CC convention: files[1] = the card's back
    ...gradingFromAttrs(meta?.attributes),
    jsonUri: das.content?.json_uri || undefined,
  };
}

/** The on-chain Metaplex name is capped at 32 BYTES — CC names routinely truncate the
 *  grade clean off ("2020 Pokemon Japanese Sword & Sh"). When the DAS payload looks
 *  truncated or lacks grading attrs, the hosted JSON is the authority: full name + the
 *  same attribute rows. Best-effort with a hard timeout — cosmetic, never stalls a rip. */
async function enrichFromJsonUri(won: WonCard): Promise<Partial<WonCard>> {
  const suspicious = !won.name || Buffer.byteLength(won.name, "utf8") >= 30 || !won.gradeCompany;
  if (!won.jsonUri || !suspicious) return {};
  try {
    const res = await fetch(won.jsonUri, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return {};
    const j = (await res.json()) as { name?: string; attributes?: { trait_type?: string; value?: unknown }[] };
    const g = gradingFromAttrs(j.attributes);
    return {
      name: typeof j.name === "string" && j.name.trim() ? j.name.trim() : undefined,
      gradeCompany: g.gradeCompany,
      grade: g.grade,
      gradeNum: g.gradeNum,
      insuredUsd: g.insuredUsd,
    };
  } catch {
    return {}; // metadata host down — the DAS fields still carry the rip
  }
}

/** Look the won card up in CC's getNfts pool (by machine + rarity, matched on nft_address)
 *  for its real insured value + image. Returns undefined on any miss — never throws. */
async function enrich(
  base: string,
  machineSlug: string,
  rarity: string,
  nftAddress: string
): Promise<{ name?: string; image?: string; insuredUsd: number } | undefined> {
  const urls = [
    `${base}/api/getNfts?code=${encodeURIComponent(machineSlug)}&rarity=${encodeURIComponent(String(rarity).toLowerCase())}`,
    `${base}/api/getNfts?code=${encodeURIComponent(machineSlug)}`,
  ];
  for (const url of urls) {
    try {
      // Hard 8s timeout per attempt — enrichment is cosmetic; it must never stall a PAID rip.
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) continue;
      const r = (await res.json()) as { nfts?: CcNft[] };
      const hit = (r.nfts ?? []).find((n) => n.nft_address === nftAddress);
      if (hit) {
        return { name: hit.name, image: hit.image, insuredUsd: Number(hit.insured_value) || 0 };
      }
    } catch {
      /* best-effort */
    }
  }
  return undefined;
}

export function liveCc(cfg: CcLiveConfig): CcAdapter {
  const base = cfg.baseUrl ?? HOSTS[cfg.network];
  const marketBase = cfg.marketUrl ?? MARKET_HOSTS[cfg.network];
  const pulls = pullStore(cfg.stateFile);
  const defaultTurbo = cfg.turbo ?? false; // fallback when a rip doesn't specify (config default)
  const token = cfg.token ?? "USDC";
  // CC's own frontend posts exactly these fields (verified from their bundle 2026-06-09):
  // { playerAddress, turbo, packType, slug:"cc", token }. The slug + token were missing and
  // are what make our request match CC's.
  const genBody = (machineSlug: string, turbo: boolean, extra?: Record<string, unknown>) => ({
    playerAddress: cfg.player.address,
    packType: machineSlug,
    turbo,
    slug: "cc",
    token,
    ...extra,
  });
  // Availability from CC's live /api/machines stock (public, no auth). We USED to probe with
  // generatePack against a throwaway address, but CC now returns 500 from generatePack for any
  // player it doesn't already know — only the registered treasury player succeeds — so a
  // throwaway probe is dead and false-reports EVERY machine empty (the outage this replaces).
  // Cache briefly. A regular rip KEEPS a Common, so it needs Commons in stock; turbo can cash
  // out any pull, so it only needs the machine non-empty. Fail OPEN on a fetch blip: a false
  // "empty" blanks the whole storefront, far worse than a rip that safely refunds.
  let machinesStockCache: { at: number; byCode: Map<string, { common: number; total: number }> } | undefined;
  const loadMachineStock = async (): Promise<Map<string, { common: number; total: number }>> => {
    if (machinesStockCache && Date.now() - machinesStockCache.at < 45_000) return machinesStockCache.byCode;
    const r = await fetch(`${base}/api/machines`);
    if (!r.ok) throw new Error(`CC /api/machines ${r.status}`);
    const rows = ((await r.json()) as { machines?: Array<Record<string, unknown>> }).machines ?? [];
    const byCode = new Map<string, { common: number; total: number }>();
    for (const m of rows) {
      const s = (m.stock ?? {}) as Record<string, unknown>;
      const num = (k: string): number => Number(s[k]) || 0;
      byCode.set(String(m.code), { common: num("common"), total: num("common") + num("uncommon") + num("rare") + num("epic") });
    }
    machinesStockCache = { at: Date.now(), byCode };
    return byCode;
  };
  return {
    async probeAvailability(machineSlug: string, turbo?: boolean): Promise<void> {
      let byCode: Map<string, { common: number; total: number }>;
      try {
        byCode = await loadMachineStock();
      } catch {
        return; // CC /api/machines unreachable -> fail OPEN (never blank the storefront on a blip)
      }
      const st = byCode.get(machineSlug);
      if (!st) throw new Error(`machine ${machineSlug} not listed at CC (delisted or unknown)`);
      const ok = (turbo ?? defaultTurbo) ? st.total > 0 : st.common > 0;
      if (!ok) throw new Error(`machine ${machineSlug} out of stock at CC (${turbo ? "turbo" : "regular"})`);
    },

    async buyAndOpen({ machineSlug, altRecipient, idemKey, turbo }): Promise<CardRef> {
      const useTurbo = turbo ?? defaultTurbo;
      const prior = pulls.get(idemKey);
      if (prior?.result) return prior.result; // fully completed before (crash after open)

      let open: OpenResp | undefined;
      if (prior?.memo) {
        // A previous attempt got as far as generating (and possibly PAYING for) this pack.
        // NEVER generate a fresh one — that double-charges. Recovery ladder:
        //  1) openPack(memo): succeeds iff the original payment landed.
        //  2) resubmit the stored signed tx (idempotent: a dup is rejected on-chain), then open.
        //  3) still failing -> AMBIGUOUS (payment may have landed) -> throw for manual review.
        try {
          open = await post<OpenResp>(`${base}/api/openPack`, cfg.apiKey, { memo: prior.memo });
        } catch {
          if (prior.signedTx) {
            try {
              await post<SubmitResp>(`${base}/api/submitTransaction`, cfg.apiKey, { signedTransaction: prior.signedTx });
            } catch { /* dup/expired — openPack below is the arbiter */ }
            open = await post<OpenResp>(`${base}/api/openPack`, cfg.apiKey, { memo: prior.memo });
          } else {
            throw new Error(`CC pull ${idemKey ?? "?"}: prior memo exists but pack can't be opened — payment state ambiguous, resolve manually (do NOT re-buy)`);
          }
        }
        if (!open.success) throw new Error(`CC openPack (recovery) failed: ${JSON.stringify(open)}`);
      } else {
        const gen = await post<GenerateResp>(`${base}/api/generatePack`, cfg.apiKey, genBody(machineSlug, useTurbo, { altPlayerAddress: altRecipient }));
        pulls.merge(idemKey, { memo: gen.memo }); // persist BEFORE money can move
        const signedTransaction = await cfg.player.signBase64Transaction(gen.transaction);
        pulls.merge(idemKey, { signedTx: signedTransaction });
        const sub = await post<SubmitResp>(`${base}/api/submitTransaction`, cfg.apiKey, { signedTransaction });
        if (!sub.success) throw new Error(`CC submit failed: ${JSON.stringify(sub)}`);
        open = await post<OpenResp>(`${base}/api/openPack`, cfg.apiKey, { memo: gen.memo });
        if (!open.success) throw new Error(`CC openPack failed: ${JSON.stringify(open)}`);
      }

      // TURBO AUTO-SELL: a Common win is sold back to CC for USDC (no card retained).
      // There is nothing to custody/mirror — the buyback USDC lands in our Solana treasury
      // and is owed to the user. Surface it as an auto-sold result (autoSoldUsd set); the
      // saga credits the user instead of minting a mirror.
      // PRIMARY metadata = the won asset itself (openPack's nftWon DAS object). The hosted
      // JSON supplies the FULL name + grading attrs when DAS looks truncated; the pool
      // listing (enrich) often no longer contains a just-won card, so it's the last resort.
      const won = parseWon(open.nftWon);
      const full = await enrichFromJsonUri(won);
      const extra = won.name && won.insuredUsd ? undefined : await enrich(base, machineSlug, open.rarity, open.nft_address);

      if (open.code === "TURBO_MODE_BUYBACK") {
        const autoSoldUsd = Number(open.buybackAmount ?? 0) / 1e6;
        const card: CardRef = {
          mint: open.nft_address,
          name: full.name || won.name || extra?.name || "Common card",
          rarity: open.rarity || "Common",
          insuredUsd: won.insuredUsd ?? full.insuredUsd ?? extra?.insuredUsd ?? autoSoldUsd,
          image: won.image ?? extra?.image,
          gradeCompany: won.gradeCompany ?? full.gradeCompany,
          grade: won.grade ?? full.grade,
          gradeNum: won.gradeNum ?? full.gradeNum,
          autoSold: true, // authoritative — set even if the amount is 0/malformed
          autoSoldUsd,
        };
        pulls.merge(idemKey, { result: card });
        return card;
      }

      const card: CardRef = {
        mint: open.nft_address,
        name: full.name || won.name || extra?.name || "Graded Card",
        rarity: open.rarity,
        insuredUsd: won.insuredUsd ?? full.insuredUsd ?? extra?.insuredUsd ?? 0,
        image: won.image ?? extra?.image,
        back: won.back,
        gradeCompany: won.gradeCompany ?? full.gradeCompany,
        grade: won.grade ?? full.grade,
        gradeNum: won.gradeNum ?? full.gradeNum,
      };
      pulls.merge(idemKey, { result: card }); // crash after this point replays for free
      return card;
    },

    async buybackAvailable({ cardMint }): Promise<{ available: boolean; amountUsdc: bigint }> {
      // Keyless, verified-live: GET /api/buyback/available?wallet=&nft= → {available, amount?}
      // `amount` (when present) is in USDC base units (6 decimals). The 72h window + the
      // 85/90/93% rate are enforced by CC server-side; we just read the verdict.
      const wallet = cfg.vault ?? cfg.player.address;
      const url = `${base}/api/buyback/available?wallet=${encodeURIComponent(wallet)}&nft=${encodeURIComponent(cardMint)}`;
      const r = await get<{ available?: boolean; amount?: number | string }>(url);
      return { available: Boolean(r.available), amountUsdc: BigInt(Math.trunc(Number(r.amount ?? 0))) };
    },

    async instantBuyback({ cardMint }): Promise<{ txHash: string; grossUsdc: bigint }> {
      // Model A (no float): NEVER pay before confirming CC will actually buy it back.
      // 1) hard-gate on the real 72h eligibility check.
      const avail = await this.buybackAvailable({ cardMint });
      if (!avail.available) throw new BuybackNotAvailableError(cardMint);
      // 2) POST /api/buyback → a serialized tx (transfers the NFT back to CC + sends USDC to
      //    `altRecipient`) + `refundAmount`. CC verifies the PLAYER won it ≤72h. The PLAYER
      //    (our treasury wallet, a normal signer — NOT the vault PDA) signs + submits. The NFT
      //    must therefore be in a player-signable account at buyback time (fresh pulls held by
      //    the treasury during the 72h window; only vaulted when the user keeps/lists).
      const r = await post<{ serializedTransaction?: string; transaction?: string; refundAmount?: number | string; memo?: string }>(
        `${base}/api/buyback`,
        cfg.apiKey,
        { playerAddress: cfg.player.address, nftAddress: cardMint, altRecipient: cfg.buybackRecipient ?? cfg.player.address }
      );
      const txB64 = r.serializedTransaction ?? r.transaction;
      if (!txB64) throw new Error(`CC buyback: no transaction in response: ${JSON.stringify(r)}`);
      const signed = await cfg.player.signBase64Transaction(txB64);
      const sub = await post<SubmitResp>(`${base}/api/submitTransaction`, cfg.apiKey, { signedTransaction: signed });
      if (!sub.success) throw new Error(`CC buyback submit failed: ${JSON.stringify(sub)}`);
      return { txHash: sub.signature, grossUsdc: BigInt(Math.trunc(Number(r.refundAmount ?? avail.amountUsdc))) };
    },

    async buyListing({ nftAddress, priceUsd, currency = "USDC", sellerWallet, card, idemKey }): Promise<CardRef> {
      // CC marketplace buy — https://docs.collectorcrypt.com/marketplace/api
      //   POST /marketplace/buy → unsigned tx (or {transactions:[withdraw, buy]} for escrow
      //   funding) → sign with the treasury → POST /marketplace/broadcast.
      // The TREASURY is the buyer + custodian (just like a fresh gacha pull), so the downstream
      // mirror-mint tail is unchanged. `fundingSource:"wallet"` = pay from the treasury's own
      // USDC (we bridged it in from the user's Base deposit) → a single buy tx.
      //
      // DOUBLE-BUY SAFETY: a confirmed result replays for free. For an in-flight-but-unconfirmed prior
      // attempt we consult the AUTHORITATIVE arbiter before touching money again — does the treasury
      // already custody this exact card (CC browse-by-owner, which reflects on-chain custody)? If yes,
      // the prior buy landed: recover its result, never re-buy (a second buy = a second card whose
      // funds we cannot recover). If the arbiter is unreachable we park for a human rather than risk a
      // double-buy. A genuine first attempt (no in-flight marker) buys directly.
      const prior = pulls.get(idemKey);
      if (prior?.result) return prior.result;
      if (prior?.memo) {
        let ownedAlready: boolean;
        try {
          ownedAlready = (await findCardId(marketBase, cfg.player.address, nftAddress)) !== undefined;
        } catch (e) {
          throw new Error(`CC marketplace buy ${idemKey ?? "?"}: prior attempt in-flight and the ownership arbiter failed (${String(e).slice(0, 80)}) — resolve manually (do NOT re-buy)`);
        }
        if (ownedAlready) {
          const recovered: CardRef = {
            mint: nftAddress,
            name: card?.name || "Graded Card",
            rarity: card?.rarity || "Marketplace",
            insuredUsd: card?.insuredUsd ?? priceUsd,
            image: card?.image,
            back: card?.back,
          };
          pulls.merge(idemKey, { result: recovered });
          return recovered; // prior buy already landed — recovered, no re-buy
        }
        // Treasury does NOT own it: the prior broadcast never landed — safe to (re)buy below.
      }

      const built = await postLoose<{ transactions?: string[]; fundingSource?: string }>(
        `${marketBase}/marketplace/buy`,
        cfg.apiKey,
        // NO tokenStandard — Core assets have no legacy metadata account; sending it 404s (see listCard).
        { wallet: cfg.player.address, nftAddress, price: priceUsd, currency, sellerWallet, fundingSource: "wallet" }
      );
      const txs = (typeof built === "string" ? [built] : built.transactions ?? []).filter(Boolean);
      if (!txs.length) throw new Error(`CC marketplace/buy: no transaction in response: ${JSON.stringify(built)}`);
      pulls.merge(idemKey, { memo: nftAddress }); // in-flight marker BEFORE any broadcast moves money

      for (const txB64 of txs) {
        const signed = await cfg.player.signBase64Transaction(txB64);
        await broadcastMarket(marketBase, cfg.apiKey, cfg.player.address, signed, nftAddress);
      }

      // Card metadata is already known from the listing the buyer clicked — no re-fetch needed.
      const result: CardRef = {
        mint: nftAddress,
        name: card?.name || "Graded Card",
        rarity: card?.rarity || "Marketplace",
        insuredUsd: card?.insuredUsd ?? priceUsd,
        image: card?.image,
        back: card?.back,
      };
      pulls.merge(idemKey, { result }); // crash after this replays for free
      return result;
    },

    async listCard({ nftAddress, priceUsd }): Promise<{ txSig: string }> {
      // Resolve CC's internal cardId for the card we custody (browse endpoint by owner).
      const cardId = await findCardId(marketBase, cfg.player.address, nftAddress);
      if (!cardId) throw new Error(`CC listCard: card ${nftAddress} not found under our wallet on CC`);
      // NO tokenStandard: CC cards are Metaplex CORE assets (owner program CoREENx…), which
      // have NO legacy Token-Metadata account. Sending tokenStandard (any value: "Pnft",
      // "Core", …) makes /marketplace/list resolve a legacy metadata PDA and 404 with
      // "Metadata account not found" — this broke EVERY listing since launch. Omitting it lets
      // CC auto-detect the Core asset and return the listing tx. (Verified live 2026-07-17.)
      const built = await postLoose<{ transaction?: string }>(`${marketBase}/marketplace/list`, cfg.apiKey, {
        wallet: cfg.player.address,
        cardId,
        currency: "USDC",
        price: priceUsd,
        nftAddress,
        userHasSol: true,
      });
      const txB64 = typeof built === "string" ? built : built.transaction;
      if (!txB64) throw new Error(`CC marketplace/list: no transaction in response: ${JSON.stringify(built).slice(0, 160)}`);
      const signed = await cfg.player.signBase64Transaction(txB64);
      const bc = await broadcastMarket(marketBase, cfg.apiKey, cfg.player.address, signed, nftAddress);
      return { txSig: bc.signature };
    },

    async ownsCardOnCc(nftAddress: string): Promise<boolean> {
      return (await findCardId(marketBase, cfg.player.address, nftAddress)) !== undefined;
    },

    async makeOffer({ nftAddress, ccCardId, priceUsd, sellerWallet }): Promise<{ txSig: string }> {
      // Full-deposit variant (docs Method 3): one tx deposits the FULL price into CC's escrow
      // and creates the offer. The deposit is the user's own bridged USDC — no float.
      const built = await postLoose<{ transaction?: string; transactions?: string[] }>(
        `${marketBase}/marketplace/make-offer`,
        cfg.apiKey,
        {
          wallet: cfg.player.address,
          cardId: ccCardId,
          nftAddress,
          price: priceUsd,
          currency: "USDC",
          // NO tokenStandard — Core assets have no legacy metadata account; sending it 404s (see listCard).
          userHasSol: true,
          ownerWallet: sellerWallet,
        }
      );
      const txs = (typeof built === "string" ? [built] : (built.transactions ?? (built.transaction ? [built.transaction] : []))).filter(Boolean);
      if (!txs.length) throw new Error(`CC make-offer: no transaction in response: ${JSON.stringify(built).slice(0, 160)}`);
      let last = { success: false, signature: "" };
      for (const txB64 of txs) {
        const signed = await cfg.player.signBase64Transaction(txB64);
        last = await broadcastMarket(marketBase, cfg.apiKey, cfg.player.address, signed, nftAddress);
      }
      return { txSig: last.signature };
    },

    async cancelOffer({ nftAddress }): Promise<{ txSig: string }> {
      // keepInEscrow=false: the released USDC withdraws to our wallet, where the refund
      // bridge picks it up for the user.
      const built = await postLoose<{ transaction?: string }>(`${marketBase}/marketplace/cancel-offer`, cfg.apiKey, {
        wallet: cfg.player.address,
        nftAddress,
        keepInEscrow: false,
      });
      const txB64 = typeof built === "string" ? built : built.transaction;
      if (!txB64) throw new Error(`CC cancel-offer: no transaction in response: ${JSON.stringify(built).slice(0, 160)}`);
      const signed = await cfg.player.signBase64Transaction(txB64);
      const bc = await broadcastMarket(marketBase, cfg.apiKey, cfg.player.address, signed, nftAddress);
      return { txSig: bc.signature };
    },

    async delistCard({ nftAddress }): Promise<{ txSig: string }> {
      const built = await postLoose<{ transaction?: string }>(`${marketBase}/marketplace/cancel-listing`, cfg.apiKey, {
        wallet: cfg.player.address,
        tokenMint: nftAddress,
        seller: cfg.player.address,
      });
      const txB64 = typeof built === "string" ? built : built.transaction;
      if (!txB64) throw new Error(`CC cancel-listing: no transaction in response: ${JSON.stringify(built).slice(0, 160)}`);
      const signed = await cfg.player.signBase64Transaction(txB64);
      const bc = await broadcastMarket(marketBase, cfg.apiKey, cfg.player.address, signed, nftAddress);
      return { txSig: bc.signature };
    },
  };
}

/** CC's internal card id for an NFT we hold — from the browse endpoint filtered to our wallet. */
async function findCardId(marketBase: string, owner: string, nftAddress: string): Promise<string | undefined> {
  for (let page = 1; page <= 3; page++) {
    const r = await get<{ filterNFtCard?: Array<{ id?: string | number; nftAddress?: string }>; totalPages?: number }>(
      `${marketBase}/marketplace?ownerAddress=${encodeURIComponent(owner)}&page=${page}`
    );
    const cards = r.filterNFtCard ?? [];
    const hit = cards.find((c) => c.nftAddress === nftAddress);
    if (hit?.id != null) return String(hit.id);
    if (!cards.length || page >= Number(r.totalPages ?? 1)) break;
  }
  return undefined;
}
