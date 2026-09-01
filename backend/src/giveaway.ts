// HOLDER FLYWHEEL GIVEAWAY — every hour, pick one eligible $FLETCHER holder and airdrop them a
// free rip, then tweet it. Reuses the proven rails:
//   - startRip with user.base = WINNER and giftPayer = the giveaway wallet (so any pre-purchase
//     refund goes BACK to the giveaway wallet, never to the winner).
//   - Intake.deposit(sagaId, amount) funded by the giveaway wallet (a separate, budget-isolated
//     wallet — its balance is the natural spend cap).
//   - the X bot's card-image + tweet primitives (postTweet / uploadMedia / cardImageUrl).
//
// SAFETY: gated by GIVEAWAY_ENABLED. Runs at most once/hour and once at a time (busy latch), no
// more than GIVEAWAY_MAX_PER_DAY in any rolling 24h, and self-stops when the wallet can't cover a
// pack. Contracts (LP / bonding curve), the treasury, the giveaway wallet itself and dust wallets
// (< GIVEAWAY_MIN_TOKENS) are never eligible.
//
// NFT MODE (GIVEAWAY_PASS_ADDR set): eligibility flips from $FLETCHER balances to holders of the
// FLETCHPALS ERC-721 — every pass held = one ticket (weighted draw), no USD/token floor. All
// exclusions and the verifiable-draw proof pipeline are unchanged. Unset env = legacy behavior.
//
// RARITY-WEIGHTED PASS MODE (GIVEAWAY_PASS_RARITIES also set): tickets per pass come from the
// rarity manifest the collection committed to before reveal (provenance = keccak256(salt|byId)).
// The manifest is SECRET until reveal — a weighted snapshot publishes per-holder ticket counts,
// which would reconstruct the mapping — so while the env is unset the flat pass mode above runs
// byte-identical and weighting is IMPOSSIBLE (deploying the manifest file is the reveal). A
// malformed/unreadable manifest throws at boot: silently falling back to flat would un-weight
// every draw without anyone noticing.

import { Contract, Wallet, formatUnits, keccak256, toUtf8Bytes } from "ethers";
import type { Worker } from "./worker";
import type { XCreds, XLinkStore } from "./xbot";
import { postTweet, uploadMedia, deleteTweet, cardImageUrl, parseCardMeta } from "./xbot";

type Hex = `0x${string}`;

const USDG_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
];
const INTAKE_DEPOSIT_ABI = [
  "function deposit(bytes32 sagaId, uint256 amount)",
  "function payer(bytes32) view returns (address)", // non-zero => this saga's deposit already landed
];

/** Public fairness proof for one draw. The winner is fully determined by public inputs:
 *    winnerIndex = keccak256( blockHash | snapshotHash | round ) mod eligible
 *  where snapshotHash = keccak256 of the canonical eligible-holder list (sorted by address,
 *  "addr:count" joined with ";"), published at GET /giveaways/snapshot/<round>. In token mode count
 *  is the $FLETCHER balance in wei and eligible = holder count (1 holder = 1 ticket). In Fletcher
 *  Pass mode (GIVEAWAY_PASS_ADDR) count is the number of PASSES held, eligible = total passes (each
 *  pass = 1 ticket), and winnerIndex is a ticket index resolved by walking the sorted list
 *  accumulating counts. In rarity-weighted pass mode (GIVEAWAY_PASS_RARITIES) count is the holder's
 *  TICKET total (sum of tiers[byId[id-1]].tickets over their owned pass ids) and the snapshot
 *  additionally carries raritiesHash — keccak256(salt|byId) of the published manifest — plus each
 *  holder's owned pass ids, so a verifier recomputes every count from ids + manifest and the whole
 *  draw end to end. Anyone can
 *  recompute the whole draw from the snapshot + a public Robinhood block hash. Every draw is
 *  AUDITABLE (a pure function of published, numbered inputs — a discarded round leaves a visible
 *  gap); full grind-proofness would need commit-to-future-block or VRF, a deliberate later step. */
export type GiveawayProof = {
  round: number;
  blockNumber: number;
  blockHash: string;
  snapshotHash: string;
  eligible: number;
  winnerIndex: number;
  /** How a verifier must resolve winnerIndex — machine-readable so third-party verification never
   *  guesses from the human floor string. "token": 1 holder = 1 ticket, winner =
   *  sortedHolders[winnerIndex]. "pass": 1 pass = 1 ticket, eligible = total passes, winner = the
   *  holder whose cumulative pass count (walking the address-sorted list) first exceeds winnerIndex.
   *  "pass-weighted": same cumulative walk, but each holder's count is their rarity TICKET total
   *  under the manifest committed to by the snapshot's raritiesHash (eligible = total tickets). */
  mode: "token" | "pass" | "pass-weighted";
};

// ---------------------------------------------------------------------------
// RARITY MANIFEST (GIVEAWAY_PASS_RARITIES) — the pre-committed tier map for the FLETCHPALS.
// The collection publishes ONLY the provenance hash before reveal; the manifest file itself stays
// secret until it is deployed (deploying it IS the reveal, because weighted snapshots expose
// per-holder ticket counts). Everything here fails LOUD: a manifest that doesn't validate throws,
// because a silent fall-back to flat tickets would un-weight draws without anyone noticing.

/** The FLETCHPALS supply the manifest must cover exactly — a manifest of any other length maps
 *  tickets onto the wrong ids (or leaves ids unweighted), so it is rejected outright. */
export const PASS_TOTAL = 2222;

export type PassRarities = {
  version: number;
  collection: string;
  total: number;
  salt: string; // 0x + 64 hex chars — the commit salt, part of the provenance preimage
  tiers: Record<string, { tickets: number; count: number }>;
  byId: string[]; // index i = tier of token id i+1
  /** keccak256(toUtf8Bytes(salt + "|" + byId.join(","))) — must equal the pre-reveal commitment */
  provenanceHash: string;
  /** index i = tickets for token id i+1 (derived: tiers[byId[i]].tickets) */
  ticketsById: number[];
};

/** Load + validate the rarity manifest. Every failure throws — the caller must treat a bad
 *  manifest as a boot error, never as "run flat instead".
 *
 *  expectedProvenance (GIVEAWAY_PASS_PROVENANCE) pins the file to the PUBLIC pre-mint commitment:
 *  without the pin, the worker would serve whatever hash the file itself recomputes to, so a
 *  stale/regenerated/swapped manifest with a valid shape would weight every draw by the wrong
 *  mapping and detection would rest entirely on outsiders who archived the original hash. */
export function loadPassRarities(path: string, expectedProvenance?: string): PassRarities {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("node:fs") as typeof import("node:fs");
  let raw: string;
  try {
    raw = fs.readFileSync(path, "utf8");
  } catch (e) {
    throw new Error(`pass rarities manifest ${path} unreadable — fix the path or unset GIVEAWAY_PASS_RARITIES: ${String(e)}`);
  }
  let j: {
    version?: unknown; collection?: unknown; total?: unknown; salt?: unknown;
    tiers?: Record<string, { tickets?: unknown; count?: unknown }>; byId?: unknown;
  };
  try {
    j = JSON.parse(raw);
  } catch (e) {
    throw new Error(`pass rarities manifest ${path} is not valid JSON: ${String(e)}`);
  }
  if (j.version !== 1) throw new Error(`pass rarities: unsupported version ${String(j.version)} (expected 1)`);
  if (typeof j.collection !== "string" || !j.collection) throw new Error("pass rarities: missing collection");
  if (j.total !== PASS_TOTAL) throw new Error(`pass rarities: total ${String(j.total)} != ${PASS_TOTAL}`);
  if (typeof j.salt !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(j.salt)) throw new Error("pass rarities: salt must be 0x + 64 hex chars");
  if (!j.tiers || typeof j.tiers !== "object" || Object.keys(j.tiers).length === 0) throw new Error("pass rarities: missing tiers");
  for (const [name, t] of Object.entries(j.tiers)) {
    if (!Number.isInteger(t?.tickets) || (t.tickets as number) < 1) throw new Error(`pass rarities: tier ${name} needs integer tickets >= 1`);
    if (!Number.isInteger(t?.count) || (t.count as number) < 0) throw new Error(`pass rarities: tier ${name} needs integer count >= 0`);
  }
  if (!Array.isArray(j.byId) || j.byId.length !== PASS_TOTAL) {
    throw new Error(`pass rarities: byId length ${Array.isArray(j.byId) ? j.byId.length : "missing"} != total ${PASS_TOTAL}`);
  }
  const seen = new Map<string, number>();
  for (const t of j.byId as unknown[]) {
    if (typeof t !== "string" || !(t in j.tiers)) throw new Error(`pass rarities: byId contains unknown tier ${JSON.stringify(t)}`);
    seen.set(t, (seen.get(t) ?? 0) + 1);
  }
  for (const [name, t] of Object.entries(j.tiers)) {
    if ((seen.get(name) ?? 0) !== t.count) {
      throw new Error(`pass rarities: tier ${name} count mismatch — meta says ${t.count}, byId has ${seen.get(name) ?? 0}`);
    }
  }
  const byId = j.byId as string[];
  const tiers = j.tiers as Record<string, { tickets: number; count: number }>;
  const provenanceHash = keccak256(toUtf8Bytes(`${j.salt}|${byId.join(",")}`));
  if (expectedProvenance && provenanceHash.toLowerCase() !== expectedProvenance.toLowerCase()) {
    throw new Error(
      `pass rarities: manifest at ${path} recomputes to ${provenanceHash} but the pinned public commitment is ${expectedProvenance} — wrong/stale/swapped manifest, refusing to weight draws`,
    );
  }
  return {
    version: 1,
    collection: j.collection,
    total: PASS_TOTAL,
    salt: j.salt,
    tiers,
    byId,
    provenanceHash,
    ticketsById: byId.map((t) => tiers[t]!.tickets),
  };
}

/** One ERC-721 instance as the snapshot sees it — owner/isContract stay null when the source
 *  couldn't answer, so downstream exclusion is fail-closed instead of guessed. */
export type PassInstance = { id: number; owner: string | null; isContract: boolean | null };

/** An eligible holder. In weighted mode `bal` is the TICKET total and `ids` are the owned pass
 *  token ids (published in the snapshot so verifiers can recompute bal from the manifest). */
export type EligibleHolder = { addr: Hex; bal: bigint; ids?: number[] };

/** Page every token instance of the pass collection from Blockscout v2 /instances. Same sacred
 *  rule as the holders pager: the scan is either COMPLETE or the draw aborts — a page budget that
 *  runs out with next_page_params remaining, or a duplicate token id across pages (pagination
 *  glitch = corrupt snapshot), throws. Never returns a partial list. */
export async function passInstances(
  instancesApi: string,
  opts?: { fetchImpl?: typeof fetch; log?: (m: string) => void },
): Promise<PassInstance[]> {
  const doFetch = opts?.fetchImpl ?? fetch;
  const out: PassInstance[] = [];
  const seenIds = new Set<number>();
  let url = instancesApi;
  let scanComplete = false;
  // 2222 instances ≈ 45 pages at Blockscout's 50/page — 60 leaves headroom without ever letting a
  // paginator loop silently truncate the collection.
  for (let page = 0; page < 60; page++) {
    // Transient 503s are retried per page; a page that stays down ABORTS the whole snapshot — a
    // draw over a partial instance list strips the missing passes of their tickets.
    let r: Awaited<ReturnType<typeof fetch>> | null = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      // eslint-disable-next-line no-await-in-loop
      r = await doFetch(url, { headers: { accept: "application/json" } }).catch(() => null);
      if (r && r.ok) break;
      // eslint-disable-next-line no-await-in-loop
      if (attempt < 3) await sleep(1500);
    }
    if (!r || !r.ok) throw new Error(`instances API failed on page ${page + 1} (${r ? r.status : "network"}) after retries — no partial draws`);
    // eslint-disable-next-line no-await-in-loop
    const j = (await r.json()) as { items?: any[]; next_page_params?: Record<string, string | number> };
    for (const it of j.items ?? []) {
      // The token id is structural — an unparseable one means the API shape changed, not a data
      // gap on one holder, so it corrupts the whole snapshot.
      const id = Number(it?.id);
      if (!Number.isSafeInteger(id) || id < 1) throw new Error(`instances API returned unparseable token id ${JSON.stringify(it?.id)} — refusing to snapshot`);
      if (seenIds.has(id)) throw new Error(`instances API repeated token id ${id} across pages — pagination glitch, snapshot corrupt`);
      seenIds.add(id);
      // fail-closed owner fields: only what the API EXPLICITLY says counts (missing hash / non-
      // boolean is_contract stay null and are excluded downstream, never guessed into the draw)
      const owner = typeof it?.owner?.hash === "string" && it.owner.hash ? (it.owner.hash as string) : null;
      const isContract = typeof it?.owner?.is_contract === "boolean" ? (it.owner.is_contract as boolean) : null;
      out.push({ id, owner, isContract });
    }
    if (!j.next_page_params) { scanComplete = true; break; }
    const qs = new URLSearchParams(Object.entries(j.next_page_params).map(([k, v]) => [k, String(v)]));
    url = `${instancesApi}?${qs.toString()}`;
  }
  if (!scanComplete) {
    throw new Error("instances API page budget exhausted with pages remaining — snapshot would be PARTIAL, no partial draws");
  }
  return out;
}

/** Fold instances into weighted holders: tickets(holder) = Σ ticketsById[id-1] over owned ids.
 *  Exclusion is fail-closed — an instance with a missing owner or an unanswered is_contract is
 *  EXCLUDED but counted: that pass simply doesn't enter (a data-quality loss, not a fairness loss,
 *  because no other holder's odds are misstated). But if MISSING-data exclusions exceed 5% of the
 *  collection the source is degraded and the snapshot no longer represents it — throw, no draw.
 *  A token id outside 1..total means the manifest doesn't cover this collection — also throw. */
export function foldWeightedHolders(
  instances: PassInstance[],
  rarities: PassRarities,
  exclude: Set<string>,
  log: (m: string) => void = () => {},
): { addr: Hex; bal: bigint; ids: number[] }[] {
  const byHolder = new Map<string, { addr: Hex; ids: number[] }>();
  let missingData = 0;
  for (const inst of instances) {
    if (!Number.isInteger(inst.id) || inst.id < 1 || inst.id > rarities.total) {
      throw new Error(`pass token id ${inst.id} outside the manifest's 1..${rarities.total} — manifest/collection mismatch, no draw`);
    }
    if (inst.owner === null || inst.isContract === null) { missingData++; continue; } // fail-closed, counted below
    if (inst.isContract !== false) continue; // contracts (LP, routers, custody) never hold a ticket
    if (exclude.has(inst.owner.toLowerCase())) continue;
    const key = inst.owner.toLowerCase();
    const h = byHolder.get(key) ?? { addr: inst.owner as Hex, ids: [] };
    h.ids.push(inst.id);
    byHolder.set(key, h);
  }
  if (missingData > 0) {
    // observability for the fail-closed path — and a hard stop when it stops being noise
    log(`giveaway: ${missingData}/${instances.length} pass instances excluded for MISSING owner data (fail-closed — check the instances API shape)`);
    if (missingData > instances.length * 0.05) {
      throw new Error(`instances API degraded — ${missingData}/${instances.length} instances missing owner data (>5%), snapshot no longer represents the collection`);
    }
  }
  return [...byHolder.values()].map((h) => ({
    addr: h.addr,
    bal: h.ids.reduce((s, id) => s + BigInt(rarities.ticketsById[id - 1]!), 0n),
    ids: h.ids.slice().sort((a, b) => a - b),
  }));
}

/** Resolve a ticket index over the address-sorted holder list: the winner is the holder whose
 *  cumulative count first exceeds winnerIndex. Shared by "pass" (counts = passes) and
 *  "pass-weighted" (counts = tickets) — the walk is what verifiers must reproduce. */
export function walkTicketWinner<T extends { bal: bigint }>(sorted: T[], winnerIndex: number): T {
  let acc = 0n;
  let picked = sorted[sorted.length - 1]!;
  for (const h of sorted) {
    acc += h.bal;
    if (BigInt(winnerIndex) < acc) { picked = h; break; }
  }
  return picked;
}

/** Resolve WHICH PAL holds the winning ticket. Walks the same canonical order the draw uses
 *  (address-sorted holders, each holder's ids ascending, each id worth its rarity tickets), so
 *  the attribution is a pure function of the published snapshot — any verifier lands on the
 *  same Pal. Returns undefined when holders carry no ids (flat/token modes). */
export function winningPalId(
  sorted: { bal: bigint; ids?: number[] }[],
  winnerIndex: number,
  ticketsById: number[],
): number | undefined {
  let acc = 0n;
  for (const h of sorted) {
    if (!h.ids) return undefined;
    for (const id of [...h.ids].sort((a, b) => a - b)) {
      acc += BigInt(ticketsById[id - 1] ?? 1);
      if (BigInt(winnerIndex) < acc) return id;
    }
  }
  return undefined;
}

/** The PURE draw core — everything a third-party verifier recomputes, factored out of the engine
 *  so the harness proves the exact production math (canonical order, hash, mod, walk). */
export function computeDraw(
  holders: EligibleHolder[],
  round: number,
  blockHash: string,
  mode: GiveawayProof["mode"],
): { winner: EligibleHolder; sorted: EligibleHolder[]; snapshotHash: string; totalTickets: bigint; winnerIndex: number } {
  // canonical order: by address, so the snapshot hash is reproducible from the published list.
  // The canonical entry is "addr:count" — count is wei (token), passes (pass), or TICKETS
  // (pass-weighted; verifiers cross-check it against the published ids + manifest).
  const sorted = holders.slice().sort((x, y) => (x.addr.toLowerCase() < y.addr.toLowerCase() ? -1 : 1));
  const canonical = sorted.map((h) => `${h.addr.toLowerCase()}:${h.bal.toString()}`).join(";");
  const snapshotHash = keccak256(toUtf8Bytes(canonical));
  const digest = keccak256(toUtf8Bytes(`${blockHash.toLowerCase()}|${snapshotHash}|${round}`));
  // token: 1 holder = 1 ticket, winnerIndex indexes the sorted list directly. pass / pass-weighted:
  // eligible = total counts across the snapshot and winnerIndex is a ticket index resolved by the
  // cumulative walk. All three stay pure functions of the published snapshot.
  const totalTickets = mode === "token" ? BigInt(sorted.length) : sorted.reduce((s, h) => s + h.bal, 0n);
  if (totalTickets <= 0n) throw new Error("empty ticket pool for the draw");
  const winnerIndex = Number(BigInt(digest) % totalTickets);
  const winner = mode === "token" ? sorted[winnerIndex]! : walkTicketWinner(sorted, winnerIndex);
  return { winner, sorted, snapshotHash, totalTickets, winnerIndex };
}

/** The published snapshot file body. Weighted rounds carry raritiesHash + each holder's owned pass
 *  ids so the whole draw is recomputable once the manifest is public; flat rounds carry NEITHER —
 *  that absence is the no-leak guarantee (nothing rarity-shaped ever ships before reveal). */
export function snapshotFilePayload(
  floorLabel: string,
  proof: GiveawayProof,
  sorted: EligibleHolder[],
  raritiesHash?: string,
): Record<string, unknown> {
  return {
    floor: floorLabel,
    ...proof,
    ...(raritiesHash ? { raritiesHash } : {}),
    holders: sorted.map((h) => ({
      addr: h.addr.toLowerCase(),
      bal: h.bal.toString(),
      ...(raritiesHash && h.ids ? { ids: h.ids.slice().sort((a, b) => a - b) } : {}),
    })),
  };
}

export type GiveawayRecord = {
  at: number;
  sagaId: string;
  winner: Hex;
  handle?: string; // @handle if the winner linked their X (and didn't hide it)
  tokens: string; // holdings at snapshot, display string — whole $FLETCHER e.g. "28,107" (token mode), pass count e.g. "3" (pass mode), or rarity TICKET count (pass-weighted mode)
  palId?: number; // the exact Pal whose ticket won (weighted mode) — recomputable from the published snapshot
  card?: { name?: string; image?: string; rarity?: string; insuredUsd?: number; mint?: string };
  mirrorTokenId?: string;
  txHash?: string; // Robinhood mint tx (mirror.txHash)
  tweetId?: string;
  state: string; // final saga state (completed / refunded / manual_review)
  proof?: GiveawayProof; // verifiable-draw proof (records before the upgrade have none)
};

type GiveawayState = {
  lastRunAt: number;
  records: GiveawayRecord[];
  runTimes: number[]; // epoch ms of started giveaways (rolling 24h cap)
  round?: number; // monotonically increasing draw counter (proof input)
  inFlight?: {
    sagaId: string;
    winner: Hex;
    tokens: string;
    handle?: string;
    at: number;
    /** exact USDG (6-dec) this saga was armed with — re-used verbatim if the deposit must be retried */
    depositUsdc?: string;
    /** true once intake.deposit() has confirmed — a crash before this means the winner would be
     *  stranded, so resume re-runs the deposit (the sagaId guard on Intake makes that idempotent) */
    funded?: boolean;
    proof?: GiveawayProof;
    /** the Pal whose ticket won (weighted mode) — rides through resume so the tweet keeps it */
    palId?: number;
  };
};

export type GiveawayConfig = {
  worker: Worker;
  giveawaySigner: Wallet; // GIVEAWAY_PRIVATE_KEY — the funded, budget-isolated wallet
  intakeAddress: string;
  usdcAddress: string; // USDG on Robinhood
  vaultRecipient: string; // Solana CC vault
  fletcherToken: string; // $FLETCHER ERC20
  machineSlug: string; // "pokemon_25"
  minUsd: number; // eligibility floor in USD — holders must hold >= this much $FLETCHER by market value
  minTokensOverride?: bigint; // optional absolute floor (GIVEAWAY_MIN_TOKENS); when set, skips live pricing
  /** GIVEAWAY_PASS_ADDR — when set, eligibility switches to holders of THIS ERC-721 (FLETCHPALS):
   *  every pass = 1 ticket (weight by count), NO USD/token floor, holdersApi must point at this
   *  address. All exclusions (treasury, giveaway wallet, zero, contracts) and the whole verifiable-
   *  draw proof pipeline stay identical. Unset => exact legacy $FLETCHER token-holder behavior.
   *  MUST be a vanilla ERC-721 (FletcherPass is): the RPC-fallback replay counts standard 4-topic
   *  Transfer events only — ERC-721A/2309 batch mints or ERC-404 hybrids would be miscounted. */
  passAddr?: string;
  /** Winner-Pal art lookup for the tweet composite (wired from the PALS_ART_FILE data in
   *  serve.ts). Only ever called with the WINNING Pal's id — minted by definition. */
  palArt?: (id: number) => { image: string; type: string; tickets: number } | undefined;
  /** Parsed GIVEAWAY_PASS_RARITIES manifest (loadPassRarities). Set => rarity-weighted pass mode:
   *  tickets(holder) = Σ tiers[byId[id-1]].tickets over their owned pass ids, proof.mode
   *  "pass-weighted", snapshots publish raritiesHash + per-holder ids. Requires passAddr — a
   *  manifest without the pass contract is a misconfiguration and throws. Unset => flat pass mode
   *  EXACTLY as documented above (the pre-reveal, no-leak state). */
  rarities?: PassRarities;
  /** blockscout /api/v2/tokens/<passAddr>/instances — the weighted snapshot source. Weighting
   *  needs token INSTANCES (which ids a holder owns), not holder counts: two holders with 3 passes
   *  each can hold very different ticket totals. */
  instancesApi?: string;
  dexChain: string; // dexscreener chain slug, "robinhood"
  dexPairAddress?: string; // known FLETCHER pair — fallback price read if the token-search route hiccups
  intervalMs: number;
  maxPerDay: number;
  ccGachaUrl: string;
  holdersApi: string; // blockscout /api/v2/tokens/<addr>/holders
  explorerTxBase: string; // https://robinhoodchain.blockscout.com/tx/
  x: XCreds;
  links: XLinkStore;
  siteUrl: string;
  dataDir: string;
  exclude: Set<string>; // lowercased addrs never eligible (treasury, self, zero)
  log: (m: string) => void;
};

const genSagaId = (): Hex => ("0x" + require("node:crypto").randomBytes(32).toString("hex")) as Hex;
// Match QUIVER/lib/rip-live.ts + xbot.ts bridgeFeeBuffer EXACTLY (Across near-fixed fee).
const bridgeFeeBuffer = (ccBase: bigint): bigint => 250_000n + ccBase / 1000n;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const fmtWhole = (n: number) => Math.floor(n).toLocaleString("en-US");

export type GiveawayStatus = {
  enabled: boolean;
  intervalMs: number;
  nextDropAt: number;
  /** eligibility mode: "pass" = FLETCHPALS NFT holders (1 pass = 1 ticket, no floor);
   *  "pass-weighted" = FLETCHPALS holders with tickets from the published rarity manifest;
   *  "token" = legacy $FLETCHER floor */
  eligibility: "pass" | "pass-weighted" | "token";
  passAddr?: string; // the ERC-721 (pass modes only)
  raritiesHash?: string; // provenance commitment of the active rarity manifest (weighted mode only)
};
export function giveawayEngine(cfg: GiveawayConfig): {
  tick: () => Promise<void>;
  list: () => GiveawayRecord[];
  status: () => GiveawayStatus;
  triggerNow: () => void;
  reschedule: () => void;
  /** Re-post a past round's winner tweet WITH the card image (recomposed through the current, now
   *  origin-resilient, image path) and delete the broken original — for tweets that went out imageless
   *  during an outage. deleteOld defaults to true. */
  retweetRound: (round: number, opts?: { deleteOld?: boolean }) => Promise<{ ok: boolean; oldTweetId?: string; newTweetId?: string | null; deletedOld?: boolean; error?: string }>;
  snapshot: (round: number) => unknown | null;
  preview: () => Promise<{ source: "blockscout" | "rpc"; floorLabel: string; floorTokens: string; count: number; sample: { addr: string; tokens: string }[] }>;
} {
  const log = cfg.log;
  // ELIGIBILITY MODE — token (legacy, default) vs FLETCHPALS NFT (GIVEAWAY_PASS_ADDR set),
  // optionally rarity-weighted (rarities manifest also set).
  const passMode = !!cfg.passAddr;
  const weightedMode = passMode && !!cfg.rarities;
  // MISCONFIG failsafes (fail LOUD at boot, mirroring the serve.ts env gate): a rarity manifest
  // without the pass contract can never mean anything, and weighting without an instances source
  // could only ever draw flat — either way the operator believes weighting is armed when it isn't.
  if (cfg.rarities && !cfg.passAddr) throw new Error("giveaway: rarities manifest configured without passAddr — misconfiguration, refusing to boot");
  if (weightedMode && !cfg.instancesApi) throw new Error("giveaway: weighted pass mode needs instancesApi — misconfiguration, refusing to boot");
  // In pass mode a holder's "bal" is an NFT (or ticket) COUNT (whole number), not 18-dec wei.
  const fmtBal = (b: bigint): string => (passMode ? fmtWhole(Number(b)) : fmtWhole(Number(formatUnits(b, 18))));
  // The contract whose Transfer history the RPC-fallback snapshot replays.
  const snapshotToken = cfg.passAddr ?? cfg.fletcherToken;
  log(
    weightedMode
      ? `giveaway eligibility: FLETCHPALS holders at ${cfg.passAddr} (RARITY-WEIGHTED — ${cfg.rarities!.total} passes, provenance ${cfg.rarities!.provenanceHash})`
      : passMode
        ? `giveaway eligibility: FLETCHPALS holders at ${cfg.passAddr} (1 pass = 1 ticket, no USD floor)`
        : `giveaway eligibility: $FLETCHER token holders (USD/token floor, 1 holder = 1 ticket)`,
  );
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("node:fs") as typeof import("node:fs");
  const statePath = `${cfg.dataDir}/giveaway-state.json`;
  let state: GiveawayState = { lastRunAt: 0, records: [], runTimes: [] };
  try {
    if (fs.existsSync(statePath)) state = { ...state, ...(JSON.parse(fs.readFileSync(statePath, "utf8")) as GiveawayState) };
  } catch (e) {
    throw new Error(`giveaway state ${statePath} unreadable — fix/remove before serving: ${String(e)}`);
  }
  const persist = () => {
    if (state.records.length > 500) state.records = state.records.slice(-500);
    const now = Date.now();
    state.runTimes = (state.runTimes ?? []).filter((t) => now - t < 24 * 3_600_000);
    const tmp = `${statePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, statePath);
  };

  // rounds with a retweet in flight — serializes retweetRound so a double-fire (double-click, client
  // retry, two operators) can't post duplicate tweets / orphan one by racing on the shared record.
  const retweeting = new Set<number>();

  const usdg = new Contract(cfg.usdcAddress, USDG_ABI, cfg.giveawaySigner);
  const intake = new Contract(cfg.intakeAddress, INTAKE_DEPOSIT_ABI, cfg.giveawaySigner);

  /** Snapshot eligible holders: real EOAs holding >= minTokens, excluding contracts/treasury/self.
   *  Blockscout serves holders balance-DESC, so the scan stops at the first sub-floor balance — every
   *  eligible holder is seen no matter how many dust wallets exist (the old fixed page cap silently
   *  truncated the draw to the top ~1000 holders). If the ordering ever regresses, we detect it and
   *  fall back to a full scan of the (raised) page budget. */
  async function holdersFromBlockscout(minTokens: bigint): Promise<{ addr: Hex; bal: bigint }[]> {
    const out: { addr: Hex; bal: bigint }[] = [];
    let url = cfg.holdersApi;
    let prevBal: bigint | null = null;
    let descOrdered = true;
    let done = false;
    let flagMissing = 0;
    // Set only when the scan is COMPLETE for draw purposes: the balance-DESC floor break fired, or
    // Blockscout ran out of pages. In pass mode the floor is 1 so the floor break never fires and
    // every holder must be paged — if the page budget runs out with next_page_params still present,
    // the snapshot is PARTIAL and drawing over it would strip the truncated holders of their chance
    // (a sybil minter could even force honest holders past the budget). Partial ⇒ abort, never draw.
    let scanComplete = false;
    const seenAddrs = new Set<string>();
    for (let page = 0; page < 60 && !done; page++) {
      // A failed page must ABORT the whole draw — drawing over a partial list silently strips the
      // truncated holders of their chance (and the published snapshot would "verify" regardless). But
      // Blockscout hands out transient 503s, so retry a page a few times before aborting; the tick-level
      // rollback then retries the whole draw next cycle if the outage persists.
      let r: Awaited<ReturnType<typeof fetch>> | null = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        // eslint-disable-next-line no-await-in-loop
        r = await fetch(url, { headers: { accept: "application/json" } }).catch(() => null);
        if (r && r.ok) break;
        // eslint-disable-next-line no-await-in-loop
        if (attempt < 3) await sleep(1500);
      }
      if (!r || !r.ok) throw new Error(`holders API failed on page ${page + 1} (${r ? r.status : "network"}) after retries — no partial draws`);
      // eslint-disable-next-line no-await-in-loop
      const j = (await r.json()) as { items?: any[]; next_page_params?: Record<string, string | number> };
      for (const h of j.items ?? []) {
        const a = (h.address?.hash ?? h.address) as string;
        // one row per holder is the API contract — a repeated address across pages is a pagination
        // glitch that would double-count that holder's balance/passes; corrupt scan, abort (parity
        // with the instances pager's duplicate-id rule)
        if (a && seenAddrs.has(a.toLowerCase())) {
          throw new Error(`holders API repeated ${a} across pages — pagination glitch, snapshot corrupt, no partial draws`);
        }
        if (a) seenAddrs.add(a.toLowerCase());
        // Blockscout v2 serves the same {address, value} shape for ERC-721 holders — value is the
        // NFT COUNT (whole number string), so in pass mode bal = number of passes held.
        const bal = BigInt(h.value ?? "0");
        if (prevBal !== null && bal > prevBal && descOrdered) {
          descOrdered = false; // ordering regressed — no early break, scan the full budget
          log("giveaway: holders API no longer balance-DESC — falling back to full scan");
        }
        prevBal = bal;
        if (descOrdered && bal < minTokens) { done = true; break; } // everything after is smaller
        // fail-closed on the contract flag: only an EXPLICIT false counts as an EOA, so an API shape
        // change can never quietly let the LP pair / bonding curve into the draw
        if (typeof h.address?.is_contract !== "boolean") flagMissing++;
        if (!a || h.address?.is_contract !== false) continue;
        if (cfg.exclude.has(a.toLowerCase())) continue;
        if (bal < minTokens) continue; // below the floor (only reachable in full-scan mode)
        out.push({ addr: a as Hex, bal });
      }
      if (done || !j.next_page_params) { scanComplete = true; break; }
      const qs = new URLSearchParams(Object.entries(j.next_page_params).map(([k, v]) => [k, String(v)]));
      url = `${cfg.holdersApi}?${qs.toString()}`;
    }
    if (!scanComplete) {
      throw new Error(
        "holders API page budget exhausted with pages remaining — snapshot would be PARTIAL, no partial draws"
      );
    }
    // observability for the fail-closed path: a flag-shape change would otherwise masquerade as
    // "no eligible holders" and be misdiagnosed
    if (flagMissing > 0) log(`giveaway: ${flagMissing} holder entries had no is_contract flag — skipped fail-closed (check the Blockscout API shape)`);
    return out;
  }

  const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"; // Transfer(address,address,uint256)

  /** Fetch every Transfer log in [from,to], retrying transient errors and halving the range when the
   *  RPC rejects it as too wide / too many results — so it adapts to whatever getLogs cap the endpoint
   *  enforces. Throws only if a leaf range still fails after retries (caller aborts — no partial draws). */
  async function fetchTransfers(from: number, to: number): Promise<{ topics: ReadonlyArray<string>; data: string }[]> {
    const provider = cfg.giveawaySigner.provider!;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        // eslint-disable-next-line no-await-in-loop
        return (await provider.getLogs({ address: snapshotToken, topics: [TRANSFER_TOPIC], fromBlock: from, toBlock: to })) as unknown as { topics: ReadonlyArray<string>; data: string }[];
      } catch (e) {
        const msg = String((e as { message?: string })?.message ?? e).toLowerCase();
        const tooWide = /range|limit|too many|results|large|exceed|10000|response size|block range/.test(msg);
        if (tooWide && to > from) {
          const mid = Math.floor((from + to) / 2);
          // eslint-disable-next-line no-await-in-loop
          const a = await fetchTransfers(from, mid);
          // eslint-disable-next-line no-await-in-loop
          const b = await fetchTransfers(mid + 1, to);
          return a.concat(b);
        }
        if (attempt >= 3) throw new Error(`getLogs failed for blocks ${from}-${to}: ${msg.slice(0, 80)}`);
        // eslint-disable-next-line no-await-in-loop
        await sleep(1500);
      }
    }
    return [];
  }

  /** RPC FALLBACK holder snapshot (used when Blockscout is down): replay the token's whole Transfer
   *  history over the worker's own RPC, reconstruct balances, then drop the zero address, the exclude
   *  set, and every code-bearing address (a contract can never win). A window that can't be fetched
   *  aborts the draw (no partial lists) — the tick-level rollback then retries next cycle. */
  async function holdersFromRpc(minTokens: bigint): Promise<{ addr: Hex; bal: bigint }[]> {
    const provider = cfg.giveawaySigner.provider!;
    const head = await provider.getBlockNumber();
    const WIN = Math.max(2000, Number(process.env.GIVEAWAY_RPC_LOG_WINDOW || 90000));
    const bal = new Map<string, bigint>();
    let seen = 0;
    for (let from = 0; from <= head; from += WIN + 1) {
      const to = Math.min(from + WIN, head);
      // eslint-disable-next-line no-await-in-loop
      const logs = await fetchTransfers(from, to);
      for (const l of logs) {
        seen++;
        const f = ("0x" + l.topics[1]!.slice(26)).toLowerCase();
        const t = ("0x" + l.topics[2]!.slice(26)).toLowerCase();
        // ERC-721 Transfer indexes tokenId as topics[3] (data is empty) — each log moves exactly ONE
        // NFT, so v = 1. ERC-20 keeps the amount in data. Same reconstruction either way.
        // ASSUMES a vanilla ERC-721 for pass mode: FletcherPass is a plain OZ ERC721 (per-token
        // _safeMint, 4-topic Transfers only). An ERC-721A/ERC-2309 batch-mint or ERC-404-style
        // hybrid emits events this replay would miscount — never point GIVEAWAY_PASS_ADDR at one.
        const v = l.topics.length >= 4 ? 1n : BigInt(l.data);
        bal.set(f, (bal.get(f) ?? 0n) - v);
        bal.set(t, (bal.get(t) ?? 0n) + v);
      }
    }
    const ZERO = "0x0000000000000000000000000000000000000000";
    const candidates: { addr: string; bal: bigint }[] = [];
    for (const [addr, b] of bal) {
      if (b < minTokens) continue;
      if (addr === ZERO || cfg.exclude.has(addr)) continue;
      candidates.push({ addr, bal: b });
    }
    // A raw replay carries no is_contract flag, so check code on-chain — a contract (LP pair, bonding
    // curve, router) must NEVER win. Batched in small chunks to stay under RPC concurrency limits.
    // FAIL CLOSED on an unanswerable read (same rule as the weighted replay): a transient RPC error
    // must exclude the address, not coerce it into an "EOA" and let a contract into the draw.
    const eoas: { addr: Hex; bal: bigint }[] = [];
    let codeUnknown = 0;
    for (let i = 0; i < candidates.length; i += 10) {
      const chunk = candidates.slice(i, i + 10);
      // eslint-disable-next-line no-await-in-loop
      const codes = await Promise.all(chunk.map((c) => provider.getCode(c.addr).catch(() => null)));
      chunk.forEach((c, j) => {
        if (codes[j] === null) codeUnknown++;
        else if (codes[j] === "0x") eoas.push({ addr: c.addr as Hex, bal: c.bal });
      });
    }
    if (codeUnknown > 0) log(`giveaway: RPC replay — ${codeUnknown} addresses excluded fail-closed (getCode unanswerable)`);
    log(`giveaway: RPC replay — ${seen} transfers, ${bal.size} addresses, ${candidates.length} over floor, ${eoas.length} eligible EOAs`);
    return eoas;
  }

  /** WEIGHTED snapshot (primary): Blockscout token instances -> per-holder owned ids -> tickets.
   *  The /holders endpoint is useless here — weighting needs to know WHICH ids a holder owns, not
   *  how many. Completeness, duplicate-id and missing-data rules live in passInstances /
   *  foldWeightedHolders (complete-or-throw, never partial). */
  async function holdersFromInstances(): Promise<EligibleHolder[]> {
    const instances = await passInstances(cfg.instancesApi!, { log });
    return foldWeightedHolders(instances, cfg.rarities!, cfg.exclude, log);
  }

  /** WEIGHTED RPC fallback (used when Blockscout is down): replay the pass's Transfer history into
   *  PER-TOKEN-ID ownership (topics[3] = tokenId, last transfer wins in block/log order), then fold
   *  owner -> owned ids -> tickets under the same exclusions. Same vanilla-721 assumption as the
   *  flat replay above. A raw replay carries no is_contract flag, so code is checked on-chain and
   *  an unanswerable read FAILS CLOSED (excluded + counted as missing, never guessed into the draw). */
  async function holdersFromRpcWeighted(): Promise<EligibleHolder[]> {
    const provider = cfg.giveawaySigner.provider!;
    const head = await provider.getBlockNumber();
    const WIN = Math.max(2000, Number(process.env.GIVEAWAY_RPC_LOG_WINDOW || 90000));
    const ownerById = new Map<number, string>();
    let seen = 0;
    for (let from = 0; from <= head; from += WIN + 1) {
      const to = Math.min(from + WIN, head);
      // eslint-disable-next-line no-await-in-loop
      const logs = await fetchTransfers(from, to);
      for (const l of logs) {
        seen++;
        // A 3-topic Transfer on the pass contract would mean it isn't the vanilla ERC-721 this
        // replay assumes — a snapshot built over it would misassign tickets, so refuse outright.
        if (l.topics.length < 4) throw new Error("non-vanilla Transfer (no tokenId topic) in the pass replay — refusing to snapshot");
        const t = ("0x" + l.topics[2]!.slice(26)).toLowerCase();
        ownerById.set(Number(BigInt(l.topics[3]!)), t); // last transfer wins (ranges ascend, logs in order)
      }
    }
    const ZERO = "0x0000000000000000000000000000000000000000";
    for (const [id, owner] of ownerById) if (owner === ZERO) ownerById.delete(id); // burned = not held
    const owners = [...new Set(ownerById.values())];
    const isContract = new Map<string, boolean | null>();
    for (let i = 0; i < owners.length; i += 10) {
      const chunk = owners.slice(i, i + 10);
      // eslint-disable-next-line no-await-in-loop
      const codes = await Promise.all(chunk.map((a) => provider.getCode(a).then((c) => (c === "0x" ? false : true)).catch(() => null)));
      chunk.forEach((a, j) => isContract.set(a, codes[j] ?? null));
    }
    const instances: PassInstance[] = [...ownerById].map(([id, owner]) => ({ id, owner, isContract: isContract.get(owner) ?? null }));
    log(`giveaway: weighted RPC replay — ${seen} transfers, ${instances.length} live passes, ${owners.length} owners`);
    return foldWeightedHolders(instances, cfg.rarities!, cfg.exclude, log);
  }

  /** SELLOUT GATE for weighted mode. The manifest going public IS the reveal, and FletcherPass
   *  mints sequential ids — so a reveal while mint is still open makes every remaining Mythic id
   *  deterministically snipeable (read byId, watch totalSupply, time mint(qty) onto Mythic ids at
   *  the same 45k price). Weighted draws therefore REFUSE to run until the collection is minted
   *  out, checked on-chain, not by ops discipline. GIVEAWAY_REVEAL_FORCE=1 overrides ONLY for a
   *  permanently-closed under-cap mint (accepting the snipe risk explicitly). Sticky once
   *  verified — supply never decreases. */
  let selloutVerified = false;
  async function assertRevealSafe(): Promise<void> {
    if (selloutVerified) return;
    if (process.env.GIVEAWAY_REVEAL_FORCE === "1") { selloutVerified = true; return; }
    const pass = new Contract(cfg.passAddr!, ["function totalSupply() view returns (uint256)"], cfg.giveawaySigner.provider!);
    const supply = (await pass.getFunction("totalSupply")()) as bigint;
    if (supply < BigInt(PASS_TOTAL)) {
      throw new Error(
        `weighted draws before sellout are forbidden — totalSupply ${supply}/${PASS_TOTAL}; the public manifest would make remaining Mythic ids snipeable. Unset GIVEAWAY_PASS_RARITIES until minted out (GIVEAWAY_REVEAL_FORCE=1 only for a permanently closed mint).`,
      );
    }
    selloutVerified = true;
  }

  /** Primary holder source is Blockscout (clean is_contract flags). If it's unreachable, fall back to
   *  the RPC replay so an explorer outage can't stall a drop — same shape, same exclusions. In
   *  weighted mode both sources are instance-grained (ids, not counts). */
  async function eligibleHolders(minTokens: bigint): Promise<EligibleHolder[]> {
    if (weightedMode) {
      await assertRevealSafe();
      try {
        return await holdersFromInstances();
      } catch (e) {
        log(`giveaway: Blockscout instances unavailable (${String((e as { message?: string })?.message ?? e).slice(0, 90)}) — falling back to weighted RPC replay`);
        return await holdersFromRpcWeighted();
      }
    }
    try {
      return await holdersFromBlockscout(minTokens);
    } catch (e) {
      log(`giveaway: Blockscout holders unavailable (${String((e as { message?: string })?.message ?? e).slice(0, 90)}) — falling back to RPC replay`);
      return await holdersFromRpc(minTokens);
    }
  }

  /** READ-ONLY diagnostic: which holder source is live and how many clear the floor right now — no
   *  draw, no spend, no state change. Used to sanity-check the RPC fallback before firing a real drop. */
  async function preview(): Promise<{ source: "blockscout" | "rpc"; floorLabel: string; floorTokens: string; count: number; sample: { addr: string; tokens: string }[] }> {
    let minTokens: bigint;
    let floorLabel: string;
    if (passMode) {
      // NFT mode: any FLETCHPALS holder is eligible — no USD floor, no price read.
      minTokens = 1n;
      floorLabel = weightedMode ? `1 Pal (rarity-weighted tickets)` : `1 Pal (1 pal = 1 ticket)`;
    } else if (cfg.minTokensOverride && cfg.minTokensOverride > 0n) {
      minTokens = cfg.minTokensOverride;
      floorLabel = `${fmtWhole(Number(formatUnits(minTokens, 18)))} $FLETCHER (pinned)`;
    } else {
      const px = await fletcherPriceUsd();
      if (!px) throw new Error("$FLETCHER price unavailable");
      const whole = cfg.minUsd / px;
      minTokens = BigInt(Math.ceil(whole * 1e6)) * 10n ** 12n;
      floorLabel = `$${cfg.minUsd} ≈ ${fmtWhole(whole)} $FLETCHER @ $${px.toPrecision(4)}`;
    }
    let source: "blockscout" | "rpc" = "blockscout";
    let holders: EligibleHolder[];
    if (weightedMode) {
      try {
        holders = await holdersFromInstances();
      } catch {
        source = "rpc";
        holders = await holdersFromRpcWeighted();
      }
    } else {
      try {
        holders = await holdersFromBlockscout(minTokens);
      } catch {
        source = "rpc";
        holders = await holdersFromRpc(minTokens);
      }
    }
    const sample = holders
      .slice()
      .sort((a, b) => (b.bal > a.bal ? 1 : b.bal < a.bal ? -1 : 0))
      .slice(0, 5)
      .map((h) => ({ addr: h.addr, tokens: fmtBal(h.bal) }));
    return { source, floorLabel, floorTokens: fmtBal(minTokens), count: holders.length, sample };
  }

  /** VERIFIABLE DRAW — the winner is a pure function of public inputs (see GiveawayProof; the math
   *  itself lives in computeDraw so the harness proves the exact production path). The snapshot
   *  list is persisted and served so anyone can recompute the draw end to end — weighted rounds
   *  additionally publish raritiesHash + each holder's owned pass ids (see snapshotFilePayload). */
  async function verifiableDraw(
    holders: EligibleHolder[],
    round: number,
    floorLabel: string,
  ): Promise<{ winner: EligibleHolder; proof: GiveawayProof; palId?: number }> {
    const snapDir = `${cfg.dataDir}/giveaway-snapshots`;
    const snapPath = `${snapDir}/round-${round}.json`;
    fs.mkdirSync(snapDir, { recursive: true });
    // REDO, NOT RE-ROLL: a published round file is immutable. If it already exists (a pre-commit
    // failure rolled state.round back and this is the retry), replay the PUBLISHED holders +
    // block hash to the IDENTICAL winner — drawing fresh here would overwrite the round with a
    // new block hash and new winner, an undetectable re-roll (and a grindable one for an
    // operator inducing crashes until a friendly wallet wins).
    if (fs.existsSync(snapPath)) {
      let prev: {
        round?: number; blockNumber?: number; blockHash?: string; snapshotHash?: string;
        mode?: GiveawayProof["mode"]; holders?: { addr: string; bal: string; ids?: number[] }[];
      } | null = null;
      try {
        prev = JSON.parse(fs.readFileSync(snapPath, "utf8"));
      } catch {
        // torn legacy write (publishes below are atomic now) — never fully published, safe to
        // draw fresh and atomically replace
        log(`giveaway: round-${round}.json is torn/unparseable — treating as unpublished, drawing fresh`);
      }
      if (prev) {
        if (prev.round !== round || !Array.isArray(prev.holders) || !prev.blockHash || !prev.mode) {
          throw new Error(`published round-${round}.json is foreign or malformed — refusing to draw over it or overwrite it`);
        }
        const prevHolders: EligibleHolder[] = prev.holders.map((h) => ({
          addr: h.addr as Hex,
          bal: BigInt(h.bal),
          ...(h.ids ? { ids: h.ids } : {}),
        }));
        const redo = computeDraw(prevHolders, round, prev.blockHash, prev.mode);
        if (redo.snapshotHash !== prev.snapshotHash) {
          throw new Error(`published round-${round}.json does not recompute to its own snapshotHash — refusing to draw or overwrite`);
        }
        log(`giveaway: round ${round} snapshot already published — replaying it to the same winner (redo, not re-roll)`);
        return {
          winner: redo.winner,
          proof: {
            round,
            blockNumber: prev.blockNumber ?? 0,
            blockHash: prev.blockHash.toLowerCase(),
            snapshotHash: prev.snapshotHash!,
            eligible: Number(redo.totalTickets),
            winnerIndex: redo.winnerIndex,
            mode: prev.mode,
          },
          palId: weightedMode ? winningPalId(redo.sorted, redo.winnerIndex, cfg.rarities!.ticketsById) : undefined,
        };
      }
    }
    // public entropy: a finalized Robinhood block hash (independently checkable on the explorer); if the
    // node doesn't support the "finalized" tag, use latest-10 for reorg safety
    const provider = cfg.giveawaySigner.provider!;
    let blk = await provider.getBlock("finalized").catch(() => null);
    if (!blk?.hash) {
      const latest = await provider.getBlock("latest");
      blk = await provider.getBlock(Math.max(1, (latest?.number ?? 11) - 10));
    }
    if (!blk?.hash) throw new Error("no block hash available for the draw");
    const mode: GiveawayProof["mode"] = weightedMode ? "pass-weighted" : passMode ? "pass" : "token";
    const { winner, sorted, snapshotHash, totalTickets, winnerIndex } = computeDraw(holders, round, blk.hash, mode);
    const proof: GiveawayProof = {
      round,
      blockNumber: blk.number,
      blockHash: blk.hash.toLowerCase(),
      snapshotHash,
      eligible: Number(totalTickets),
      winnerIndex,
      mode,
    };
    // publish the snapshot so the draw is recomputable by anyone. If we can't publish it, we don't
    // draw — a proof whose snapshot can never be fetched would read as fraud in the verifier.
    // Atomic (tmp + rename): a crash mid-write must never leave a torn round file — the redo
    // check above treats an existing file as the immutable published truth.
    const tmpPath = `${snapPath}.tmp`;
    fs.writeFileSync(
      tmpPath,
      JSON.stringify(snapshotFilePayload(floorLabel, proof, sorted, weightedMode ? cfg.rarities!.provenanceHash : undefined), null, 1),
    );
    fs.renameSync(tmpPath, snapPath);
    return {
      winner,
      proof,
      palId: weightedMode ? winningPalId(sorted, proof.winnerIndex, cfg.rarities!.ticketsById) : undefined,
    };
  }

  /** Live $FLETCHER price in USD from DexScreener — the most-liquid pair where $FLETCHER is the base
   *  token, with the known-pair route as a fallback. Returns null if no sane positive price is found
   *  (caller then skips the hour rather than run an unpriced eligibility check). */
  async function fletcherPriceUsd(): Promise<number | null> {
    const pickFrom = (pairs: unknown): number | null => {
      if (!Array.isArray(pairs)) return null;
      const mine = (pairs as any[])
        .filter((p) => String(p?.baseToken?.address ?? "").toLowerCase() === cfg.fletcherToken.toLowerCase() && Number(p?.priceUsd) > 0)
        .sort((a, b) => Number(b?.liquidity?.usd ?? 0) - Number(a?.liquidity?.usd ?? 0));
      const px = Number(mine[0]?.priceUsd);
      return Number.isFinite(px) && px > 0 ? px : null;
    };
    // One pass over both DexScreener routes (token-search, then the known pair).
    const attempt = async (): Promise<number | null> => {
      try {
        const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${cfg.fletcherToken}`, { headers: { accept: "application/json" } });
        if (r.ok) {
          const px = pickFrom(((await r.json()) as { pairs?: unknown }).pairs);
          if (px) return px;
        }
      } catch {
        /* fall through to the known-pair route */
      }
      if (cfg.dexPairAddress) {
        try {
          const r = await fetch(`https://api.dexscreener.com/latest/dex/pairs/${cfg.dexChain}/${cfg.dexPairAddress}`, { headers: { accept: "application/json" } });
          if (r.ok) {
            const px = pickFrom(((await r.json()) as { pairs?: unknown }).pairs);
            if (px) return px;
          }
        } catch {
          /* both routes failed this pass */
        }
      }
      return null;
    };
    // Retry a few times — the very first outbound fetch right after a boot can cold-start/blip, and a
    // transient miss must never skip a whole giveaway hour.
    for (let i = 0; i < 3; i++) {
      const px = await attempt();
      if (px) return px;
      if (i < 2) await sleep(1500);
    }
    return null;
  }

  async function packPriceUsd(): Promise<number> {
    try {
      const r = await fetch(`${cfg.ccGachaUrl}/api/machines`, { headers: { accept: "application/json" } });
      const rows = ((await r.json()) as { machines?: { code: string; price: number }[] }).machines ?? [];
      const m = rows.find((x) => String(x.code) === cfg.machineSlug);
      if (m && Number(m.price) > 0) return Number(m.price);
    } catch {
      /* fall through to the tier default */
    }
    const n = Number(cfg.machineSlug.split("_").pop());
    return n > 0 ? n : 25; // pokemon_25 -> 25
  }

  // Base58 (Solana alphabet) — for one-off throwaway probe addresses (a reservation that is never signed).
  const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  function throwawaySolAddr(): string {
    const b = new Uint8Array(32);
    globalThis.crypto.getRandomValues(b);
    let n = 0n;
    for (const byte of b) n = (n << 8n) + BigInt(byte);
    let s = "";
    while (n > 0n) { s = B58_ALPHABET[Number(n % 58n)] + s; n /= 58n; }
    for (const byte of b) { if (byte === 0) s = "1" + s; else break; }
    return s || "1";
  }

  /** Probe CC (throwaway address, never signed) to see if the machine will fill in the given turbo
   *  mode — mirrors the frontend /api/available gate. Pokemon/onepiece machines 500 "Machine is empty"
   *  to a turbo-OFF buy when they're low on Commons; turbo-ON always fills by auto-selling a Common for
   *  cash. Returns true if the mode is fillable. Fails OPEN on a network hiccup (let the real buy +
   *  auto-refund be the backstop) but fails CLOSED on an explicit empty/low/off refusal. */
  async function machineFillable(turbo: boolean): Promise<boolean> {
    try {
      const r = await fetch(`${cfg.ccGachaUrl}/api/generatePack`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ playerAddress: throwawaySolAddr(), packType: cfg.machineSlug, turbo, slug: "cc", token: "USDC" }),
      });
      if (r.ok) return true;
      const body = (await r.json().catch(() => ({}))) as { details?: string; error?: string };
      const msg = `${body.details ?? ""} ${body.error ?? ""}`.toLowerCase();
      if (/too many pending/.test(msg)) return true; // probe-account saturation, NOT a stock signal
      return false; // empty / low / off / any explicit refusal in this mode
    } catch {
      return true; // network blip probing CC — don't block; the real buy + auto-refund is the backstop
    }
  }

  /** Post the giveaway tweet with the card composite. Never throws (a tweet must never strand funds).
   *  `requireImage` (retweet path only): if the card image can't be attached, do NOT post — return null
   *  so the caller keeps the existing (broken-but-present) tweet instead of replacing it with another
   *  imageless one. The live settle path leaves it off, so a real draw always announces the winner even
   *  if the image render is momentarily down. */
  async function tweetGiveaway(rec: GiveawayRecord, opts?: { requireImage?: boolean }): Promise<string | null> {
    try {
      // the wallet always rides along — a linked @handle gets it in parens
      const who = rec.handle ? `@${rec.handle} (${short(rec.winner)})` : short(rec.winner);
      const worth = rec.card?.insuredUsd ? ` (market ~$${Math.round(rec.card.insuredUsd).toLocaleString("en-US")})` : "";
      const tx = rec.txHash ? `\n\nOn-chain: ${cfg.explorerTxBase}${rec.txHash}` : "";
      const everyH = Math.max(1, Math.round(cfg.intervalMs / 3_600_000)); // cadence from GIVEAWAY_INTERVAL_MS
      // weighted mode phrases the holding as TICKETS — the number is a rarity-weighted count, and
      // calling it "passes" would misstate the winner's odds to everyone reading the post
      const holding = weightedMode
        ? `${rec.tokens} ticket${rec.tokens === "1" ? "" : "s"}`
        : passMode
          ? `${rec.tokens} Pal${rec.tokens === "1" ? "" : "s"}`
          : `${rec.tokens} $FLETCHER`;
      // Weighted mode names the exact Pal whose ticket hit — it's recomputable from the
      // published snapshot, so the flex is also a proof.
      // Keep the whole tweet under 280 (X counts the blockscout URL as 23) WITH the full on-chain
      // link intact — the URL is the proof, so it must never be the thing truncated. fitTweetText is
      // now URL-safe as a backstop, but we also keep the copy tight so nothing gets cut in practice.
      // Mint host follows SITE_URL (cfg.siteUrl) so a domain switch needs no code change.
      const mintHost = `${cfg.siteUrl.replace(/^https?:\/\//, "").replace(/\/+$/, "")}/mint`;
      const text = rec.palId
        ? `SLAB DRAW WINNER 🏆\n\n` +
          `Pal #${rec.palId} won — congrats ${who}!\n\n` +
          `Prize: ${rec.card?.name ?? "a graded card"}${worth}, ripped free (${holding} in the drum).` +
          `${tx}\n\nNext SLAB DRAW in ${everyH}h. Mint your Pal: ${mintHost}`
        : `SLAB DRAW WINNER 🏆\n\n` +
          `${who} won a free rip (${holding}): ${rec.card?.name ?? "a graded card"}${worth}.` +
          `${tx}\n\n${passMode ? `Next draw in ${everyH}h. Mint your Pal: ${mintHost}` : `Hold $FLETCHER, get picked. Next draw in ${everyH}h.`}`;
      // slab-draw composites carry the winner's Pal (art via a public gateway — the OG route
      // fetches it server-side and can't resolve ipfs://)
      const pa = rec.palId ? cfg.palArt?.(rec.palId) : undefined;
      const pal = rec.palId && pa
        ? {
            id: rec.palId,
            img: pa.image.startsWith("ipfs://") ? `https://gateway.pinata.cloud/ipfs/${pa.image.slice(7)}` : pa.image,
            type: pa.type,
            tickets: pa.tickets,
          }
        : undefined;
      const imgUrl = cardImageUrl(cfg.siteUrl, rec.card ?? {}, parseCardMeta(rec.card?.name ?? ""), { mirrorTokenId: rec.mirrorTokenId, pal });
      const mediaId = await uploadMedia(cfg.x, imgUrl, log);
      if (opts?.requireImage && !mediaId) {
        log(`giveaway: retweet aborted for round ${rec.proof?.round ?? "?"} — card image still unavailable, keeping the existing tweet`);
        return null; // don't replace a broken tweet with another imageless one
      }
      return await postTweet(cfg.x, text, mediaId ? [mediaId] : undefined);
    } catch (e) {
      log(`giveaway: tweet failed (card is delivered regardless): ${String(e).slice(0, 140)}`);
      return null;
    }
  }

  /** Poll a giveaway saga to a terminal state, then record + tweet. */
  async function settle(sagaId: string, winner: Hex, tokens: string, handle: string | undefined, proof?: GiveawayProof, palId?: number): Promise<void> {
    const deadline = Date.now() + 8 * 60_000;
    for (;;) {
      const s = await cfg.worker.ripStatus(sagaId);
      const terminal = s.found && (s.status === "done" || s.state === "manual_review" || s.state === "refunded");
      if (terminal || Date.now() > deadline) {
        const card = s.found && s.card ? { name: s.card.name, image: s.card.image, rarity: s.card.rarity, insuredUsd: s.card.insuredUsd, mint: s.card.mint } : undefined;
        const mirror = s.found ? s.mirror : undefined;
        const rec: GiveawayRecord = {
          at: Date.now(),
          sagaId,
          winner,
          handle,
          tokens,
          state: s.found ? String(s.state) : "timeout",
          card,
          mirrorTokenId: mirror?.tokenId,
          txHash: mirror?.txHash,
          proof,
          palId,
        };
        // Announce any drop that revealed a card: a genuine win (card + mirror minted) AND a turbo
        // cash-out (auto_sold — the winner really pulled this exact card, it just sold back to CC the
        // same instant). Per operator: present a cash-out as the card that was hit. Only a true
        // refund/timeout (no card revealed) stays silent.
        const won = s.found && s.status === "done" && !!card && (!!mirror || String(s.state) === "auto_sold");
        state.records.push(rec);
        state.inFlight = undefined;
        persist();
        if (won) {
          // GIVEAWAY_TWEET_OFF=1 suppresses the announce IMAGE tweet: the SLAB DRAW video
          // pipeline is the sole announcer (it posts the cinematic minutes after settle).
          // The draw itself is untouched and the record persists (tweetId simply stays unset);
          // the operator retweetRound path still posts on explicit command as a manual fallback.
          if (process.env.GIVEAWAY_TWEET_OFF === "1") {
            log(`giveaway: ${handle ? "@" + handle : short(winner)} won ${rec.card?.name ?? "a card"} (announce tweet OFF — video pipeline announces)`);
          } else {
            rec.tweetId = (await tweetGiveaway(rec)) ?? undefined;
            log(`giveaway: ${handle ? "@" + handle : short(winner)} won ${rec.card?.name ?? "a card"}${rec.tweetId ? " (tweeted)" : ""}`);
          }
          persist();
        } else {
          log(`giveaway: saga ${sagaId.slice(0, 10)}… ended ${rec.state} (no card) — refund routes to the giveaway wallet, not tweeted`);
        }
        return;
      }
      await sleep(4000);
    }
  }

  let busy = false;
  return {
    list: () => state.records.slice().reverse(),

    // The published holder snapshot for one round — everything needed to recompute the draw.
    snapshot: (round: number): unknown | null => {
      if (!Number.isInteger(round) || round < 1) return null;
      try {
        return JSON.parse(fs.readFileSync(`${cfg.dataDir}/giveaway-snapshots/round-${round}.json`, "utf8"));
      } catch {
        return null;
      }
    },

    // The real drop schedule for the frontend countdown. nextDropAt = last run + interval; before the
    // first run it's "now" (the next tick fires it). Persists across deploys (lastRunAt is on disk),
    // so the countdown does NOT reset when we redeploy.
    status: (): GiveawayStatus => ({
      enabled: process.env.GIVEAWAY_ENABLED === "1",
      intervalMs: cfg.intervalMs,
      nextDropAt: state.lastRunAt ? state.lastRunAt + cfg.intervalMs : Date.now(),
      eligibility: weightedMode ? "pass-weighted" : passMode ? "pass" : "token",
      ...(passMode ? { passAddr: cfg.passAddr } : {}),
      // the public commitment verifiers check the (now-published) manifest against; absent in flat
      // pass mode — nothing rarity-shaped is ever served before reveal
      ...(weightedMode ? { raritiesHash: cfg.rarities!.provenanceHash } : {}),
    }),

    // Force the NEXT tick to drop immediately (clears the hourly wait). Every gate — enabled, budget,
    // price, holders — still applies; this only skips the interval timer. After it drops, lastRunAt is
    // stamped fresh, so the cadence returns to a clean 1 hour from that drop.
    triggerNow: (): void => {
      state.lastRunAt = 0;
      persist();
      log("giveaway: manual trigger armed — next maintenance tick will drop");
    },

    // Reset the clock: stamp lastRunAt = now so the NEXT drop is a full interval from now (e.g. after
    // changing GIVEAWAY_INTERVAL_MS). No drop, no pack spent — just re-bases the countdown.
    reschedule: (): void => {
      state.lastRunAt = Date.now();
      persist();
      log(`giveaway: rescheduled — next drop in ${Math.round(cfg.intervalMs / 60000)}min`);
    },

    // Re-post a past round's winner tweet WITH the card image and delete the broken original. The pack
    // was already delivered on-chain (state stays untouched) — this ONLY fixes the tweet. It recomposes
    // through tweetGiveaway, so the image rides the now origin-resilient uploadMedia (works even while the
    // custom domain's DNS is down). If the repost fails, the old tweet is LEFT untouched (never delete
    // without a working replacement). deleteOld defaults to true.
    async retweetRound(round: number, opts?: { deleteOld?: boolean }): Promise<{ ok: boolean; oldTweetId?: string; newTweetId?: string | null; deletedOld?: boolean; error?: string }> {
      const rec = state.records.find((r) => r.proof?.round === round);
      if (!rec) return { ok: false, error: `no record for round ${round}` };
      // Only fix an ACTUAL winner tweet — never manufacture one. A refund/timeout round has no card
      // (and no original tweet), so re-posting it would publish a fabricated "winner" for a draw that
      // paid out nothing.
      if (!rec.card) return { ok: false, error: `round ${round} delivered no card (state=${rec.state}) — nothing to repost` };
      // Serialize per round: a concurrent second call would post a duplicate and orphan one tweet.
      if (retweeting.has(round)) return { ok: false, error: `round ${round} retweet already in progress` };
      retweeting.add(round);
      try {
        const oldTweetId = rec.tweetId;
        // requireImage: if the card image STILL can't be attached, tweetGiveaway posts nothing and
        // returns null — so we keep the existing (broken) tweet rather than replace it with another
        // imageless one and then destroy the original. "Never delete without a WORKING replacement."
        const newTweetId = await tweetGiveaway(rec, { requireImage: true });
        if (!newTweetId) return { ok: false, oldTweetId, error: "card image still unavailable (or X post failed) — old tweet left untouched" };
        let deletedOld = false;
        if ((opts?.deleteOld ?? true) && oldTweetId) {
          try {
            deletedOld = await deleteTweet(cfg.x, oldTweetId);
            log(`giveaway: retweeted round ${round} — new ${newTweetId}, deleted old ${oldTweetId} (${deletedOld})`);
          } catch (e) {
            // New tweet is live; the old one couldn't be deleted. Surface it so the operator can
            // remove it manually — the log carries the stale id, and deletedOld:false flags it.
            log(`giveaway: retweet round ${round} — posted new ${newTweetId} but delete of old ${oldTweetId} failed: ${String(e).slice(0, 120)}`);
          }
        }
        rec.tweetId = newTweetId;
        persist();
        return { ok: true, oldTweetId, newTweetId, deletedOld };
      } finally {
        retweeting.delete(round);
      }
    },

    // Read-only holder-source diagnostic (no draw, no spend) — see preview() above.
    preview,

    async tick(): Promise<void> {
      if (process.env.GIVEAWAY_ENABLED !== "1") return;
      if (busy) return;
      busy = true;
      const beforeLastRunAt = state.lastRunAt;
      const beforeRound = state.round ?? 0;
      let committed = false; // true once the drop is armed in-flight; guards the interval rollback below
      try {
        // Resume a giveaway that was mid-flight across a restart. If the crash happened BEFORE the
        // Intake deposit confirmed, the winner's saga was never funded — re-run the deposit with the
        // exact recorded amount (the sagaId guard on Intake makes a double-deposit impossible), then
        // poll it home like normal.
        if (state.inFlight) {
          const f = state.inFlight;
          if (!f.funded && f.depositUsdc) {
            try {
              // Deterministic funded check straight from the contract — Intake.payer(sagaId) is set
              // exactly when a deposit lands, so there is no error-string guessing here.
              const payer = (await intake.getFunction("payer")(f.sagaId)) as string;
              if (payer && payer !== "0x0000000000000000000000000000000000000000") {
                log(`giveaway: deposit for ${f.sagaId.slice(0, 10)}… already on-chain (payer ${short(payer)}) — proceeding`);
                state.inFlight = { ...f, funded: true };
                persist();
              } else {
                const deposit = BigInt(f.depositUsdc);
                const bal = (await usdg.getFunction("balanceOf")(cfg.giveawaySigner.address)) as bigint;
                if (bal < deposit) {
                  log(`giveaway: cannot re-fund ${f.sagaId.slice(0, 10)}… — wallet holds ${formatUnits(bal, 6)} USDG, needs ${formatUnits(deposit, 6)}. Fund it; the winner stays queued.`);
                  return; // keep inFlight; retries once the wallet is topped up
                }
                log(`giveaway: resuming UNFUNDED ${f.sagaId.slice(0, 10)}… — re-running the deposit`);
                const allowance = (await usdg.getFunction("allowance")(cfg.giveawaySigner.address, cfg.intakeAddress)) as bigint;
                if (allowance < deposit) await (await usdg.getFunction("approve")(cfg.intakeAddress, (1n << 256n) - 1n)).wait();
                await (await intake.getFunction("deposit")(f.sagaId, deposit)).wait();
                state.inFlight = { ...f, funded: true };
                persist();
              }
            } catch (e) {
              log(`giveaway: re-fund attempt failed, will retry next tick: ${String(e).slice(0, 140)}`);
              return; // keep inFlight; the payer() check makes the retry idempotent
            }
          }
          log(`giveaway: resuming in-flight ${f.sagaId.slice(0, 10)}…`);
          await settle(f.sagaId, f.winner, f.tokens, f.handle, f.proof, f.palId);
        }
        if (Date.now() - state.lastRunAt < cfg.intervalMs) return; // not due yet

        const prevLastRunAt = state.lastRunAt;
        state.lastRunAt = Date.now(); // claim the hour up front (skips are still hourly, not spammy)
        persist();

        const now = Date.now();
        if ((state.runTimes ?? []).filter((t) => now - t < 24 * 3_600_000).length >= cfg.maxPerDay) {
          log(`giveaway: daily cap (${cfg.maxPerDay}) reached — skipping this hour`);
          return;
        }

        const price = await packPriceUsd();
        const ccBase = BigInt(Math.round(price * 1e6));
        const deposit = ccBase + bridgeFeeBuffer(ccBase);
        const bal = (await usdg.getFunction("balanceOf")(cfg.giveawaySigner.address)) as bigint;
        if (bal < deposit) {
          log(`giveaway: budget depleted — wallet ${short(cfg.giveawaySigner.address)} holds ${formatUnits(bal, 6)} USDG, need ${formatUnits(deposit, 6)}. Fund it to resume.`);
          return;
        }

        // TURBO DECISION — pokemon/onepiece machines 500 "Machine is empty" to a non-turbo buy when
        // they run low on Commons (a known CC quirk), which was refunding every drop for hours. Probe
        // CC first: use a plain (non-turbo) rip when the machine is stocked so the winner gets a real
        // card of ANY rarity; escalate to turbo (a Common auto-sells for cash) only when non-turbo would
        // fail, so a low machine still LANDS as card-or-cash instead of a dead refund. If even turbo
        // can't fill, the machine is genuinely down — roll the interval back and retry next tick rather
        // than burning 2h on a guaranteed refund. GIVEAWAY_FORCE_TURBO=1 pins turbo on.
        let useTurbo = process.env.GIVEAWAY_FORCE_TURBO === "1";
        if (!useTurbo) {
          if (await machineFillable(false)) {
            useTurbo = false;
          } else if (await machineFillable(true)) {
            useTurbo = true;
            log(`giveaway: ${cfg.machineSlug} low on non-turbo stock — using turbo so the drop lands (a Common pays out as cash)`);
          } else {
            state.lastRunAt = prevLastRunAt;
            persist();
            log(`giveaway: ${cfg.machineSlug} down at CC in both modes — skipping without consuming the interval (will retry next tick)`);
            return;
          }
        }

        // Eligibility floor: a live USD value (default $50) unless an absolute token count is pinned.
        // Price only decides WHO qualifies; the spend is one pack capped by the wallet, so a price
        // swing can never change how much money leaves. In PASS mode there is NO floor: holding any
        // FLETCHPALS qualifies (>= 1 NFT), and no price read happens at all.
        let minTokens: bigint;
        let floorLabel: string;
        if (passMode) {
          minTokens = 1n;
          floorLabel = weightedMode ? `1 Pal (rarity-weighted tickets)` : `1 Pal (1 pal = 1 ticket)`;
        } else if (cfg.minTokensOverride && cfg.minTokensOverride > 0n) {
          minTokens = cfg.minTokensOverride;
          floorLabel = `${fmtWhole(Number(formatUnits(minTokens, 18)))} $FLETCHER (pinned)`;
        } else {
          const px = await fletcherPriceUsd();
          if (!px) {
            // Transient price-feed blip (a cold-start hiccup on the first request right after a boot).
            // Don't burn the whole hour on it — roll the clock back so the next 45s tick retries.
            state.lastRunAt = prevLastRunAt;
            persist();
            log(`giveaway: $FLETCHER price unavailable — will retry shortly (hour not consumed)`);
            return;
          }
          const whole = cfg.minUsd / px; // tokens worth $minUsd at the current price
          minTokens = BigInt(Math.ceil(whole * 1e6)) * 10n ** 12n; // 6-dec precision, rounded up, to 18-dec base units
          floorLabel = `$${cfg.minUsd} ≈ ${fmtWhole(whole)} $FLETCHER @ $${px.toPrecision(4)}`;
        }

        const holders = await eligibleHolders(minTokens);
        if (!holders.length) {
          log(`giveaway: no eligible holders this hour (floor ${floorLabel}) — skipping`);
          return;
        }
        // VERIFIABLE DRAW: winner = keccak256(blockHash | snapshotHash | round) mod N over the
        // published snapshot — publicly auditable end to end.
        const round = (state.round ?? 0) + 1;
        state.round = round;
        persist();
        const { winner: win, proof, palId } = await verifiableDraw(holders, round, floorLabel);
        const link = cfg.links.byWallet(win.addr);
        const handle = link && !link.hidden ? link.handle : undefined;
        const tokens = fmtBal(win.bal); // pass mode: pass COUNT; weighted: TICKET count; token mode: whole $FLETCHER
        log(`giveaway: round ${round} picked ${handle ? "@" + handle : short(win.addr)} from ${holders.length} holders over ${floorLabel} (index ${proof.winnerIndex}, block ${proof.blockNumber})`);

        // Arm the saga to mint to the WINNER; refunds route to the giveaway wallet.
        const sagaId = genSagaId();
        await cfg.worker.startRip({
          id: sagaId,
          user: { base: win.addr },
          machineSlug: cfg.machineSlug,
          pricePaidUsdc: deposit.toString(),
          gachaCostUsdc: deposit.toString(),
          vaultRecipient: cfg.vaultRecipient,
          via: "giveaway",
          giftPayer: cfg.giveawaySigner.address as Hex,
          turbo: useTurbo,
        });
        // Record in-flight BEFORE any money moves (crash-safe resume) — funded=false + the exact
        // deposit amount, so a crash between here and the deposit confirmation re-funds on resume.
        state.inFlight = { sagaId, winner: win.addr, tokens, handle, at: Date.now(), depositUsdc: deposit.toString(), funded: false, proof, palId };
        state.runTimes = [...(state.runTimes ?? []), Date.now()];
        committed = true; // the drop is armed + recorded in-flight — resume handles it from here, don't roll back
        persist();

        // Fund it from the giveaway wallet (approve once, then deposit the exact amount).
        const allowance = (await usdg.getFunction("allowance")(cfg.giveawaySigner.address, cfg.intakeAddress)) as bigint;
        if (allowance < deposit) await (await usdg.getFunction("approve")(cfg.intakeAddress, (1n << 256n) - 1n)).wait();
        await (await intake.getFunction("deposit")(sagaId, deposit)).wait();
        state.inFlight = { ...state.inFlight, funded: true };
        persist();
        log(`giveaway: funded saga ${sagaId.slice(0, 10)}… (${formatUnits(deposit, 6)} USDG) — waiting on the rip`);

        await settle(sagaId, win.addr, tokens, handle, proof, palId);
      } catch (e) {
        log(`giveaway: tick error: ${String(e).slice(0, 180)}`);
        if (!committed) {
          // Pre-commit failure (the draw or arming, before any money moved). Do NOT burn the whole
          // interval: roll the clock and round back so the next 45s tick retries, instead of resetting
          // the countdown to a full cycle with no drop.
          state.lastRunAt = beforeLastRunAt;
          state.round = beforeRound;
          persist();
          log("giveaway: rolled back — retrying next tick (no interval consumed)");
        }
      } finally {
        busy = false;
      }
    },
  };
}
