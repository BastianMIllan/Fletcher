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

import { Contract, Wallet, formatUnits, keccak256, toUtf8Bytes } from "ethers";
import type { Worker } from "./worker";
import type { XCreds, XLinkStore } from "./xbot";
import { postTweet, uploadMedia, cardImageUrl, parseCardMeta } from "./xbot";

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
 *  "addr:balanceWei" joined with ";"), published at GET /giveaways/snapshot/<round>. Anyone can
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
};

export type GiveawayRecord = {
  at: number;
  sagaId: string;
  winner: Hex;
  handle?: string; // @handle if the winner linked their X (and didn't hide it)
  tokens: string; // whole-token $FLETCHER balance at snapshot, display string e.g. "28,107"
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

export type GiveawayStatus = { enabled: boolean; intervalMs: number; nextDropAt: number };
export function giveawayEngine(cfg: GiveawayConfig): {
  tick: () => Promise<void>;
  list: () => GiveawayRecord[];
  status: () => GiveawayStatus;
  triggerNow: () => void;
  reschedule: () => void;
  snapshot: (round: number) => unknown | null;
  preview: () => Promise<{ source: "blockscout" | "rpc"; floorLabel: string; floorTokens: string; count: number; sample: { addr: string; tokens: string }[] }>;
} {
  const log = cfg.log;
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
      if (done || !j.next_page_params) break;
      const qs = new URLSearchParams(Object.entries(j.next_page_params).map(([k, v]) => [k, String(v)]));
      url = `${cfg.holdersApi}?${qs.toString()}`;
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
        return (await provider.getLogs({ address: cfg.fletcherToken, topics: [TRANSFER_TOPIC], fromBlock: from, toBlock: to })) as unknown as { topics: ReadonlyArray<string>; data: string }[];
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
        const v = BigInt(l.data);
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
    const eoas: { addr: Hex; bal: bigint }[] = [];
    for (let i = 0; i < candidates.length; i += 10) {
      const chunk = candidates.slice(i, i + 10);
      // eslint-disable-next-line no-await-in-loop
      const codes = await Promise.all(chunk.map((c) => provider.getCode(c.addr).catch(() => "0x")));
      chunk.forEach((c, j) => { if ((codes[j] ?? "0x") === "0x") eoas.push({ addr: c.addr as Hex, bal: c.bal }); });
    }
    log(`giveaway: RPC replay — ${seen} transfers, ${bal.size} addresses, ${candidates.length} over floor, ${eoas.length} eligible EOAs`);
    return eoas;
  }

  /** Primary holder source is Blockscout (clean is_contract flags). If it's unreachable, fall back to
   *  the RPC replay so an explorer outage can't stall a drop — same shape, same exclusions. */
  async function eligibleHolders(minTokens: bigint): Promise<{ addr: Hex; bal: bigint }[]> {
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
    if (cfg.minTokensOverride && cfg.minTokensOverride > 0n) {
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
    let holders: { addr: Hex; bal: bigint }[];
    try {
      holders = await holdersFromBlockscout(minTokens);
    } catch {
      source = "rpc";
      holders = await holdersFromRpc(minTokens);
    }
    const sample = holders
      .slice()
      .sort((a, b) => (b.bal > a.bal ? 1 : b.bal < a.bal ? -1 : 0))
      .slice(0, 5)
      .map((h) => ({ addr: h.addr, tokens: fmtWhole(Number(formatUnits(h.bal, 18))) }));
    return { source, floorLabel, floorTokens: fmtWhole(Number(formatUnits(minTokens, 18))), count: holders.length, sample };
  }

  /** VERIFIABLE DRAW — the winner is a pure function of public inputs (see GiveawayProof). The
   *  snapshot list is persisted and served so anyone can recompute the draw end to end. */
  async function verifiableDraw(
    holders: { addr: Hex; bal: bigint }[],
    round: number,
    floorLabel: string,
  ): Promise<{ winner: { addr: Hex; bal: bigint }; proof: GiveawayProof }> {
    // canonical order: by address, so the snapshot hash is reproducible from the published list
    const sorted = holders.slice().sort((x, y) => (x.addr.toLowerCase() < y.addr.toLowerCase() ? -1 : 1));
    const canonical = sorted.map((h) => `${h.addr.toLowerCase()}:${h.bal.toString()}`).join(";");
    const snapshotHash = keccak256(toUtf8Bytes(canonical));
    // public entropy: a finalized Robinhood block hash (independently checkable on the explorer); if the
    // node doesn't support the "finalized" tag, use latest-10 for reorg safety
    const provider = cfg.giveawaySigner.provider!;
    let blk = await provider.getBlock("finalized").catch(() => null);
    if (!blk?.hash) {
      const latest = await provider.getBlock("latest");
      blk = await provider.getBlock(Math.max(1, (latest?.number ?? 11) - 10));
    }
    if (!blk?.hash) throw new Error("no block hash available for the draw");
    const digest = keccak256(toUtf8Bytes(`${blk.hash.toLowerCase()}|${snapshotHash}|${round}`));
    const winnerIndex = Number(BigInt(digest) % BigInt(sorted.length));
    const proof: GiveawayProof = {
      round,
      blockNumber: blk.number,
      blockHash: blk.hash.toLowerCase(),
      snapshotHash,
      eligible: sorted.length,
      winnerIndex,
    };
    // publish the snapshot so the draw is recomputable by anyone. If we can't publish it, we don't
    // draw — a proof whose snapshot can never be fetched would read as fraud in the verifier.
    fs.mkdirSync(`${cfg.dataDir}/giveaway-snapshots`, { recursive: true });
    fs.writeFileSync(
      `${cfg.dataDir}/giveaway-snapshots/round-${round}.json`,
      JSON.stringify({ floor: floorLabel, ...proof, holders: sorted.map((h) => ({ addr: h.addr.toLowerCase(), bal: h.bal.toString() })) }, null, 1),
    );
    return { winner: sorted[winnerIndex]!, proof };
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

  /** Post the giveaway tweet with the card composite. Never throws (a tweet must never strand funds). */
  async function tweetGiveaway(rec: GiveawayRecord): Promise<string | null> {
    try {
      const who = rec.handle ? `@${rec.handle}` : short(rec.winner);
      const worth = rec.card?.insuredUsd ? ` (market ~$${Math.round(rec.card.insuredUsd).toLocaleString("en-US")})` : "";
      const tx = rec.txHash ? `\n\nOn-chain: ${cfg.explorerTxBase}${rec.txHash}` : "";
      const everyH = Math.max(1, Math.round(cfg.intervalMs / 3_600_000)); // cadence from GIVEAWAY_INTERVAL_MS
      const text =
        `Flywheel giveaway — $FLETCHER holders.\n\n` +
        `${who} (${rec.tokens} $FLETCHER) just won a free rip: ${rec.card?.name ?? "a graded card"}${worth}.` +
        `${tx}\n\nHold $FLETCHER, get picked. Next drop in ${everyH}h.`;
      const imgUrl = cardImageUrl(cfg.siteUrl, rec.card ?? {}, parseCardMeta(rec.card?.name ?? ""), { mirrorTokenId: rec.mirrorTokenId });
      const mediaId = await uploadMedia(cfg.x, imgUrl, log);
      return await postTweet(cfg.x, text, mediaId ? [mediaId] : undefined);
    } catch (e) {
      log(`giveaway: tweet failed (card is delivered regardless): ${String(e).slice(0, 140)}`);
      return null;
    }
  }

  /** Poll a giveaway saga to a terminal state, then record + tweet. */
  async function settle(sagaId: string, winner: Hex, tokens: string, handle: string | undefined, proof?: GiveawayProof): Promise<void> {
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
          rec.tweetId = (await tweetGiveaway(rec)) ?? undefined;
          persist();
          log(`giveaway: ${handle ? "@" + handle : short(winner)} won ${rec.card?.name ?? "a card"}${rec.tweetId ? " (tweeted)" : ""}`);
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
          await settle(f.sagaId, f.winner, f.tokens, f.handle, f.proof);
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
        // swing can never change how much money leaves.
        let minTokens: bigint;
        let floorLabel: string;
        if (cfg.minTokensOverride && cfg.minTokensOverride > 0n) {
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
        const { winner: win, proof } = await verifiableDraw(holders, round, floorLabel);
        const link = cfg.links.byWallet(win.addr);
        const handle = link && !link.hidden ? link.handle : undefined;
        const tokens = fmtWhole(Number(formatUnits(win.bal, 18)));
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
        state.inFlight = { sagaId, winner: win.addr, tokens, handle, at: Date.now(), depositUsdc: deposit.toString(), funded: false, proof };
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

        await settle(sagaId, win.addr, tokens, handle, proof);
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
