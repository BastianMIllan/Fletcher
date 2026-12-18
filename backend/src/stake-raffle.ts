// STAKE RAFFLE — "Stake $FLETCHER, win a $100 slab daily." Holders stake $FLETCHER into the
// FletcherStake contract; every $100 of USD value AT STAKE TIME (snapshot-priced when the stake
// lands, never repriced) earns 1 raffle ticket, hard-capped at 25 tickets per wallet. Once a day
// a ticket-weighted verifiable keccak draw picks a winner and the engine buys them a ~$100 pack
// via the existing rip saga (funded by the SAME giveaway wallet), then tweets the win.
//
// Mirrors src/giveaway.ts 1:1 wherever possible:
//   - startRip with user.base = WINNER and giftPayer = the giveaway wallet (refunds route back
//     to the wallet, never the winner).
//   - Intake.deposit(sagaId, amount) funded by the giveaway wallet (its balance is the spend cap).
//   - the X bot's card-image + tweet primitives (postTweet / uploadMedia / cardImageUrl).
//   - the verifiable draw: winner = keccak256(blockHash | snapshotHash | round) mod totalTickets
//     over a published, canonical ticket snapshot.
//
// EVENT INGESTION: Staked/Unstaked are read by POLLING getLogs with a PERSISTED block cursor
// (never contract.on() — Alchemy live filters die with "filter not found"). The lock uses the
// event's own timestamp arg (block.timestamp on-chain) — NEVER block numbers (Robinhood's
// block.number opcode disagrees with RPC eth_blockNumber).
//
// SAFETY: draws are gated by STAKE_RAFFLE_ENABLED. One draw per interval; a skipped round
// (budget depleted, no ticket-holders, machine down) NEVER queues or cascades.

import { Contract, Interface, Wallet, formatUnits, keccak256, toUtf8Bytes, type JsonRpcProvider } from "ethers";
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
const STAKE_ABI = [
  "function stakedOf(address) view returns (uint256)",
  "function lockedUntil(address) view returns (uint256)",
  "function totalStaked() view returns (uint256)",
  "event Staked(address indexed user, uint256 amount, uint256 timestamp)",
  "event Unstaked(address indexed user, uint256 amount, uint256 timestamp)",
];
const stakeIface = new Interface(STAKE_ABI);
const STAKED_TOPIC = stakeIface.getEvent("Staked")!.topicHash;
const UNSTAKED_TOPIC = stakeIface.getEvent("Unstaked")!.topicHash;

const LOCK_SECONDS = 7 * 86_400; // mirrors the contract: lockedUntil = stake timestamp + 7 days

/** Public fairness proof for one draw — the winner is a pure function of public inputs:
 *    winningTicket = keccak256( blockHash | snapshotHash | round ) mod totalTickets
 *  where snapshotHash = keccak256 of the canonical entrant list (sorted by address,
 *  "addr:tickets" joined with ";"), persisted at dataDir/stake-raffle-snapshots/round-N.json.
 *  Anyone can recompute the whole draw from the snapshot + a public Robinhood block hash. */
export type StakeRaffleProof = {
  round: number;
  blockNumber: number;
  blockHash: string;
  snapshotHash: string;
  entrants: number;
  totalTickets: number;
  winningTicket: number;
};

export type StakeRaffleRound = {
  at: number;
  round: number;
  sagaId: string;
  winner: Hex;
  handle?: string; // @handle if the winner linked their X (and didn't hide it)
  tickets: number; // the winner's tickets at draw time
  totalTickets: number;
  card?: { name?: string; image?: string; rarity?: string; insuredUsd?: number; mint?: string };
  mirrorTokenId?: string;
  txHash?: string; // Robinhood mint tx (mirror.txHash)
  tweetId?: string;
  state: string; // final saga state (completed / refunded / manual_review / timeout)
  proof?: StakeRaffleProof;
};

/** One staker's durable position. usdBasis is SNAPSHOT-PRICED: incremented at stake time with the
 *  then-live $FLETCHER price and never repriced; an unstake reduces it proportionally to the
 *  FRACTION of tokens removed. */
type Position = {
  staked: string; // 18-dec wei, exact (string for JSON)
  usdBasis: number; // USD value credited at stake time (never repriced)
  lockedUntil: number; // unix seconds — most recent stake's timestamp + 7 days
};

type RaffleState = {
  cursor: number | null; // last block whose Staked/Unstaked logs are fully applied
  positions: Record<string, Position>; // lowercased wallet -> position
  rounds: StakeRaffleRound[];
  round?: number; // monotonically increasing draw counter (proof input)
  nextDrawAt: number;
  inFlight?: {
    sagaId: string;
    winner: Hex;
    tickets: number;
    totalTickets: number;
    handle?: string;
    at: number;
    /** exact USDG (6-dec) this saga was armed with — re-used verbatim if the deposit must be retried */
    depositUsdc?: string;
    /** true once intake.deposit() has confirmed — a crash before this means the winner would be
     *  stranded, so resume re-runs the deposit (the sagaId guard on Intake makes that idempotent) */
    funded?: boolean;
    proof?: StakeRaffleProof;
  };
};

export type StakeRaffleConfig = {
  stakeAddress: string; // deployed FletcherStake
  provider: JsonRpcProvider;
  worker: Worker;
  wallet: Wallet; // the SAME giveaway signer/wallet the holder giveaway uses (budget-isolated)
  intakeAddress: string;
  usdcAddress: string; // USDG on Robinhood
  vaultRecipient: string; // Solana CC vault
  fletcherToken: string; // $FLETCHER ERC20 — snapshot pricing reads DexScreener for this token
  dexChain: string; // dexscreener chain slug, "robinhood"
  dexPairAddress?: string; // known FLETCHER pair — fallback price read
  machineSlug: string; // env STAKE_RAFFLE_MACHINE, e.g. "pokemon_151" (CC has no $100 machine)
  budgetUsd: number; // env STAKE_RAFFLE_BUDGET_USD (default 151) — pack-price fallback
  intervalMs: number; // env STAKE_RAFFLE_INTERVAL_MS (default 86_400_000 — daily)
  ticketUsd: number; // 100 — one ticket per $100 of stake-time USD value
  ticketCap: number; // 25 — hard per-wallet ticket cap
  ccGachaUrl: string;
  explorerTxBase: string; // https://robinhoodchain.blockscout.com/tx/
  x: XCreds; // tweet rail
  links: XLinkStore;
  siteUrl: string;
  dataDir: string;
  log: (m: string) => void;
};

const genSagaId = (): Hex => ("0x" + require("node:crypto").randomBytes(32).toString("hex")) as Hex;
// Match QUIVER/lib/rip-live.ts + xbot.ts bridgeFeeBuffer EXACTLY (bridge near-fixed fee).
const bridgeFeeBuffer = (ccBase: bigint): bigint => 250_000n + ccBase / 1000n;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export type StakeRaffleStatus = {
  enabled: boolean;
  intervalMs: number;
  nextDrawAt: number;
  totalStaked: string; // 18-dec wei sum of all tracked positions
  stakerCount: number;
  totalTickets: number;
  token: string; // $FLETCHER ERC-20 — the /stake page's stake-widget target
  priceUsd?: number; // last good DexScreener read (absent until one succeeds)
  ticketUsd: number; // $ of stake-time value per ticket (100)
  maxTickets: number; // per-wallet ticket cap (25)
  minLockDays: number; // 7 — mirrors the contract's LOCK_PERIOD
};
export type StakeRafflePosition = { staked: string; usdBasis: number; tickets: number; lockedUntil: number };

export function stakeRaffleEngine(cfg: StakeRaffleConfig): {
  tick: () => Promise<void>;
  list: () => StakeRaffleRound[];
  state: () => StakeRaffleStatus;
  positionOf: (wallet: string) => StakeRafflePosition;
  armNow: () => void;
  snapshot: (round: number) => unknown | null;
} {
  const log = cfg.log;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("node:fs") as typeof import("node:fs");
  const statePath = `${cfg.dataDir}/stake-raffle-state.json`;
  let state: RaffleState = { cursor: null, positions: {}, rounds: [], nextDrawAt: 0 };
  try {
    if (fs.existsSync(statePath)) state = { ...state, ...(JSON.parse(fs.readFileSync(statePath, "utf8")) as RaffleState) };
  } catch (e) {
    throw new Error(`stake raffle state ${statePath} unreadable — fix/remove before serving: ${String(e)}`);
  }
  // First ever boot: the first draw is a full interval out (armNow() fires one sooner on demand).
  if (!state.nextDrawAt) state.nextDrawAt = Date.now() + cfg.intervalMs;
  const persist = () => {
    if (state.rounds.length > 400) state.rounds = state.rounds.slice(-400);
    const tmp = `${statePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, statePath);
  };

  const usdg = new Contract(cfg.usdcAddress, USDG_ABI, cfg.wallet);
  const intake = new Contract(cfg.intakeAddress, INTAKE_DEPOSIT_ABI, cfg.wallet);
  const stakeRead = new Contract(cfg.stakeAddress, STAKE_ABI, cfg.provider);

  const ticketsOf = (p: Position): number => Math.min(cfg.ticketCap, Math.floor(p.usdBasis / cfg.ticketUsd));

  /** Live $FLETCHER price in USD from DexScreener — same routes as giveaway.ts (token search by
   *  most-liquid base pair, then the known pair), with the same retry-on-blip loop. Every good
   *  read refreshes priceCache, which /stake-raffle serves as priceUsd (the stake widget's
   *  ticket-preview input). */
  let priceCache: { px: number; at: number } | null = null;
  let priceAttemptAt = 0;
  async function fletcherPriceUsd(): Promise<number | null> {
    const pickFrom = (pairs: unknown): number | null => {
      if (!Array.isArray(pairs)) return null;
      const mine = (pairs as any[])
        .filter((p) => String(p?.baseToken?.address ?? "").toLowerCase() === cfg.fletcherToken.toLowerCase() && Number(p?.priceUsd) > 0)
        .sort((a, b) => Number(b?.liquidity?.usd ?? 0) - Number(a?.liquidity?.usd ?? 0));
      const px = Number(mine[0]?.priceUsd);
      return Number.isFinite(px) && px > 0 ? px : null;
    };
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
    for (let i = 0; i < 3; i++) {
      const px = await attempt();
      if (px) {
        priceCache = { px, at: Date.now() };
        return px;
      }
      if (i < 2) await sleep(1500);
    }
    return null;
  }

  // ---------------------------------------------------------------------------------------------
  // EVENT INGESTION — poll getLogs with a persisted cursor (NEVER live filters). The cursor and
  // positions persist ATOMICALLY in the same file, so a crash can never double-apply an event.
  // ---------------------------------------------------------------------------------------------

  /** Fetch every Staked/Unstaked log in [from,to], retrying transient errors and halving the range
   *  when the RPC rejects it as too wide — same adaptive pattern as giveaway.ts's fetchTransfers. */
  async function fetchStakeLogs(from: number, to: number): Promise<{ topics: ReadonlyArray<string>; data: string; blockNumber: number; index?: number }[]> {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        // eslint-disable-next-line no-await-in-loop
        return (await cfg.provider.getLogs({
          address: cfg.stakeAddress,
          topics: [[STAKED_TOPIC, UNSTAKED_TOPIC]],
          fromBlock: from,
          toBlock: to,
        })) as unknown as { topics: ReadonlyArray<string>; data: string; blockNumber: number; index?: number }[];
      } catch (e) {
        const msg = String((e as { message?: string })?.message ?? e).toLowerCase();
        const tooWide = /range|limit|too many|results|large|exceed|10000|response size|block range/.test(msg);
        if (tooWide && to > from) {
          const mid = Math.floor((from + to) / 2);
          // eslint-disable-next-line no-await-in-loop
          const a = await fetchStakeLogs(from, mid);
          // eslint-disable-next-line no-await-in-loop
          const b = await fetchStakeLogs(mid + 1, to);
          return a.concat(b);
        }
        if (attempt >= 3) throw new Error(`stake getLogs failed for blocks ${from}-${to}: ${msg.slice(0, 80)}`);
        // eslint-disable-next-line no-await-in-loop
        await sleep(1500);
      }
    }
    return [];
  }

  /** Apply one parsed event to the position book. `price` is the live snapshot price (only needed
   *  for Staked). Returns false only when a Staked event has no price (caller aborts the batch). */
  function applyEvent(topic: string, user: string, amount: bigint, ts: number, price: number | null): boolean {
    const key = user.toLowerCase();
    if (topic === STAKED_TOPIC) {
      if (price == null) return false;
      const p = state.positions[key] ?? { staked: "0", usdBasis: 0, lockedUntil: 0 };
      p.staked = (BigInt(p.staked) + amount).toString();
      p.usdBasis += Number(formatUnits(amount, 18)) * price; // SNAPSHOT pricing — recorded now, never repriced
      p.lockedUntil = ts + LOCK_SECONDS; // every top-up re-locks the whole position (event timestamp, never block numbers)
      state.positions[key] = p;
      return true;
    }
    // Unstaked: reduce usdBasis proportionally to the FRACTION of tokens removed.
    const p = state.positions[key];
    if (!p) return true; // unknown position (pre-cursor history) — nothing tracked to reduce
    const before = BigInt(p.staked);
    const amt = amount > before ? before : amount;
    const after = before - amt;
    p.usdBasis = before > 0n ? p.usdBasis * (Number((after * 1_000_000n) / before) / 1_000_000) : 0;
    p.staked = after.toString();
    if (after === 0n) delete state.positions[key];
    else state.positions[key] = p;
    return true;
  }

  /** Catch up the cursor to the chain head, applying every Staked/Unstaked in order. First boot
   *  starts from STAKE_RAFFLE_FROM_BLOCK (set it to the FletcherStake deploy block); without it,
   *  ingestion starts at the current head (no history replay). A missing $FLETCHER price defers
   *  the WHOLE batch to the next tick — the cursor never advances past an unapplied event. */
  async function ingest(): Promise<void> {
    const head = await cfg.provider.getBlockNumber();
    let from: number;
    if (state.cursor != null) {
      from = state.cursor + 1;
    } else if (process.env.STAKE_RAFFLE_FROM_BLOCK) {
      from = Math.max(0, Number(process.env.STAKE_RAFFLE_FROM_BLOCK));
      log(`stake raffle: first boot — replaying stake events from STAKE_RAFFLE_FROM_BLOCK ${from}..${head}`);
    } else {
      from = head;
      log(`stake raffle: first boot with no STAKE_RAFFLE_FROM_BLOCK — starting at head ${head} (set it to the FletcherStake deploy block to replay history)`);
    }
    if (from > head) return;
    // Chunked catch-up: bounded windows per getLogs call, adaptive halving inside on RPC caps.
    const WIN = Math.max(1000, Number(process.env.STAKE_RAFFLE_LOG_WINDOW || 45_000));
    const logs: { topics: ReadonlyArray<string>; data: string; blockNumber: number; index?: number }[] = [];
    for (let f = from; f <= head; f += WIN + 1) {
      // eslint-disable-next-line no-await-in-loop
      logs.push(...(await fetchStakeLogs(f, Math.min(f + WIN, head))));
    }
    if (logs.length === 0) {
      state.cursor = head;
      persist();
      return;
    }
    // Snapshot price — fetched once per batch, only when the batch contains a Staked event.
    let price: number | null = null;
    if (logs.some((l) => l.topics[0] === STAKED_TOPIC)) {
      price = await fletcherPriceUsd();
      if (price == null) {
        log("stake raffle: $FLETCHER price unavailable — deferring stake-event ingestion to the next tick (cursor held)");
        return; // cursor NOT advanced; the whole batch retries next tick
      }
    }
    logs.sort((a, b) => a.blockNumber - b.blockNumber || (a.index ?? 0) - (b.index ?? 0));
    let staked = 0;
    let unstaked = 0;
    for (const l of logs) {
      const ev = stakeIface.parseLog({ topics: l.topics as string[], data: l.data });
      if (!ev) continue;
      const ok = applyEvent(l.topics[0]!, String(ev.args.user), ev.args.amount as bigint, Number(ev.args.timestamp), price);
      if (!ok) return; // unpriceable Staked — abort without advancing (unreachable given the batch pre-check)
      if (l.topics[0] === STAKED_TOPIC) staked++;
      else unstaked++;
    }
    state.cursor = head;
    persist();
    log(`stake raffle: ingested ${staked} stake / ${unstaked} unstake events through block ${head}${price != null ? ` @ $${price.toPrecision(4)}` : ""}`);
  }

  /** One-per-boot reconcile: tracked staked amounts vs the contract's stakedOf(). A drift (missed
   *  window, manual state surgery) scales usdBasis by the same fraction so tickets stay honest.
   *  Every read is PINNED to the ingested cursor block: comparing against "latest" races a stake
   *  landing mid-reconcile — the drift adjustment would credit it, then the next ingest would
   *  apply the SAME event again (double-counted tokens AND basis). Pinned at the cursor, chain
   *  state and the applied-event book describe the same block, so the comparison is exact. */
  let reconciledThisBoot = false;
  async function reconcile(): Promise<void> {
    if (reconciledThisBoot) return;
    if (state.cursor == null) return; // nothing ingested yet (first batch deferred) — retry next tick
    const tag = state.cursor;
    reconciledThisBoot = true;
    let fixed = 0;
    for (const [addr, p] of Object.entries(state.positions)) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const chain = (await stakeRead.getFunction("stakedOf")(addr, { blockTag: tag })) as bigint;
        const stored = BigInt(p.staked);
        if (chain !== stored) {
          fixed++;
          const ratio = stored > 0n ? Number((chain * 1_000_000n) / stored) / 1_000_000 : 0;
          p.usdBasis = p.usdBasis * ratio;
          p.staked = chain.toString();
          if (chain === 0n) delete state.positions[addr];
          log(`stake raffle: reconciled ${short(addr)} — stored ${formatUnits(stored, 18)} vs chain ${formatUnits(chain, 18)} $FLETCHER (basis scaled)`);
        }
        // eslint-disable-next-line no-await-in-loop
        const lu = Number((await stakeRead.getFunction("lockedUntil")(addr, { blockTag: tag })) as bigint);
        if (lu > 0 && state.positions[addr]) state.positions[addr]!.lockedUntil = lu;
      } catch {
        /* keep the stored position; retried implicitly next boot */
      }
    }
    if (fixed > 0) persist();
  }

  // ---------------------------------------------------------------------------------------------
  // VERIFIABLE DRAW — identical construction to giveaway.ts, weighted by tickets.
  // ---------------------------------------------------------------------------------------------

  async function verifiableDraw(
    entrants: { addr: Hex; tickets: number }[],
    round: number,
  ): Promise<{ winner: { addr: Hex; tickets: number }; proof: StakeRaffleProof }> {
    // canonical order: by address, so the snapshot hash is reproducible from the published list
    const sorted = entrants.slice().sort((x, y) => (x.addr.toLowerCase() < y.addr.toLowerCase() ? -1 : 1));
    const canonical = sorted.map((e) => `${e.addr.toLowerCase()}:${e.tickets}`).join(";");
    const snapshotHash = keccak256(toUtf8Bytes(canonical));
    const totalTickets = sorted.reduce((n, e) => n + e.tickets, 0);
    // public entropy: a finalized Robinhood block hash; latest-10 fallback for reorg safety
    let blk = await cfg.provider.getBlock("finalized").catch(() => null);
    if (!blk?.hash) {
      const latest = await cfg.provider.getBlock("latest");
      blk = await cfg.provider.getBlock(Math.max(1, (latest?.number ?? 11) - 10));
    }
    if (!blk?.hash) throw new Error("no block hash available for the draw");
    const digest = keccak256(toUtf8Bytes(`${blk.hash.toLowerCase()}|${snapshotHash}|${round}`));
    const winningTicket = Number(BigInt(digest) % BigInt(totalTickets));
    let acc = 0;
    let winner = sorted[0]!;
    for (const e of sorted) {
      acc += e.tickets;
      if (winningTicket < acc) {
        winner = e;
        break;
      }
    }
    const proof: StakeRaffleProof = {
      round,
      blockNumber: blk.number,
      blockHash: blk.hash.toLowerCase(),
      snapshotHash,
      entrants: sorted.length,
      totalTickets,
      winningTicket,
    };
    // publish the snapshot so the draw is recomputable by anyone; no snapshot -> no draw
    fs.mkdirSync(`${cfg.dataDir}/stake-raffle-snapshots`, { recursive: true });
    fs.writeFileSync(
      `${cfg.dataDir}/stake-raffle-snapshots/round-${round}.json`,
      JSON.stringify({ ...proof, entrantList: sorted.map((e) => ({ addr: e.addr.toLowerCase(), tickets: e.tickets })) }, null, 1),
    );
    return { winner, proof };
  }

  async function packPriceUsd(): Promise<number> {
    try {
      const r = await fetch(`${cfg.ccGachaUrl}/api/machines`, { headers: { accept: "application/json" } });
      const rows = ((await r.json()) as { machines?: { code: string; price: number }[] }).machines ?? [];
      const m = rows.find((x) => String(x.code) === cfg.machineSlug);
      if (m && Number(m.price) > 0) return Number(m.price);
    } catch {
      /* fall through to the configured budget */
    }
    const n = Number(cfg.machineSlug.split("_").pop());
    return n > 0 ? n : cfg.budgetUsd;
  }

  // Base58 (Solana alphabet) — one-off throwaway probe addresses (a reservation that is never signed).
  const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  function throwawaySolAddr(): string {
    const b = new Uint8Array(32);
    globalThis.crypto.getRandomValues(b);
    let n = 0n;
    for (const byte of b) n = (n << 8n) + BigInt(byte);
    let s = "";
    while (n > 0n) {
      s = B58_ALPHABET[Number(n % 58n)] + s;
      n /= 58n;
    }
    for (const byte of b) {
      if (byte === 0) s = "1" + s;
      else break;
    }
    return s || "1";
  }

  /** Probe CC to see if the machine will fill in the given turbo mode — same semantics as
   *  giveaway.ts: fail OPEN on a network hiccup, fail CLOSED on an explicit empty/low/off refusal. */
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
      return false;
    } catch {
      return true; // network blip probing CC — the real buy + auto-refund is the backstop
    }
  }

  /** Post the win tweet with the card composite. Never throws (a tweet must never strand funds). */
  async function tweetWin(rec: StakeRaffleRound): Promise<string | null> {
    try {
      const who = rec.handle ? `@${rec.handle}` : short(rec.winner);
      const worth = rec.card?.insuredUsd ? ` (market ~$${Math.round(rec.card.insuredUsd).toLocaleString("en-US")})` : "";
      const tx = rec.txHash ? `\n\nOn-chain: ${cfg.explorerTxBase}${rec.txHash}` : "";
      const everyH = Math.max(1, Math.round(cfg.intervalMs / 3_600_000));
      const text =
        `Daily stake raffle — $FLETCHER stakers.\n\n` +
        `${who} (${rec.tickets} of ${rec.totalTickets} tickets) just won today's slab: ${rec.card?.name ?? "a graded card"}${worth}.` +
        `${tx}\n\nStake $FLETCHER, win a $${Math.round(cfg.budgetUsd)} slab daily. Next draw in ${everyH}h.`;
      const imgUrl = cardImageUrl(cfg.siteUrl, rec.card ?? {}, parseCardMeta(rec.card?.name ?? ""), { mirrorTokenId: rec.mirrorTokenId });
      const mediaId = await uploadMedia(cfg.x, imgUrl, log);
      return await postTweet(cfg.x, text, mediaId ? [mediaId] : undefined);
    } catch (e) {
      log(`stake raffle: tweet failed (card is delivered regardless): ${String(e).slice(0, 140)}`);
      return null;
    }
  }

  /** Poll a raffle saga to a terminal state, then record + tweet. */
  async function settle(f: NonNullable<RaffleState["inFlight"]>): Promise<void> {
    const deadline = Date.now() + 8 * 60_000;
    for (;;) {
      const s = await cfg.worker.ripStatus(f.sagaId);
      const terminal = s.found && (s.status === "done" || s.state === "manual_review" || s.state === "refunded");
      if (terminal || Date.now() > deadline) {
        const card = s.found && s.card ? { name: s.card.name, image: s.card.image, rarity: s.card.rarity, insuredUsd: s.card.insuredUsd, mint: s.card.mint } : undefined;
        const mirror = s.found ? s.mirror : undefined;
        const rec: StakeRaffleRound = {
          at: Date.now(),
          round: f.proof?.round ?? state.round ?? 0,
          sagaId: f.sagaId,
          winner: f.winner,
          handle: f.handle,
          tickets: f.tickets,
          totalTickets: f.totalTickets,
          state: s.found ? String(s.state) : "timeout",
          card,
          mirrorTokenId: mirror?.tokenId,
          txHash: mirror?.txHash,
          proof: f.proof,
        };
        // Announce any draw that revealed a card (a genuine win AND a turbo cash-out — same
        // operator policy as the giveaway). A true refund/timeout stays silent.
        const won = s.found && s.status === "done" && !!card && (!!mirror || String(s.state) === "auto_sold");
        state.rounds.push(rec);
        state.inFlight = undefined;
        persist();
        if (won) {
          rec.tweetId = (await tweetWin(rec)) ?? undefined;
          persist();
          log(`stake raffle: ${f.handle ? "@" + f.handle : short(f.winner)} won ${rec.card?.name ?? "a card"}${rec.tweetId ? " (tweeted)" : ""}`);
        } else {
          log(`stake raffle: saga ${f.sagaId.slice(0, 10)}… ended ${rec.state} (no card) — refund routes to the raffle wallet, not tweeted`);
        }
        return;
      }
      await sleep(4000);
    }
  }

  let busy = false;
  return {
    list: () => state.rounds.slice().reverse(),

    state: (): StakeRaffleStatus => {
      let total = 0n;
      let tickets = 0;
      for (const p of Object.values(state.positions)) {
        total += BigInt(p.staked);
        tickets += ticketsOf(p);
      }
      return {
        enabled: process.env.STAKE_RAFFLE_ENABLED === "1",
        intervalMs: cfg.intervalMs,
        nextDrawAt: state.nextDrawAt,
        totalStaked: total.toString(),
        stakerCount: Object.keys(state.positions).length,
        totalTickets: tickets,
        token: cfg.fletcherToken,
        ...(priceCache ? { priceUsd: priceCache.px } : {}),
        ticketUsd: cfg.ticketUsd,
        maxTickets: cfg.ticketCap,
        minLockDays: LOCK_SECONDS / 86_400,
      };
    },

    // The published ticket snapshot for one round — everything needed to independently recompute
    // winningTicket = keccak256(blockHash | snapshotHash | round) mod totalTickets.
    snapshot: (round: number): unknown | null => {
      if (!Number.isInteger(round) || round < 1) return null;
      try {
        return JSON.parse(fs.readFileSync(`${cfg.dataDir}/stake-raffle-snapshots/round-${round}.json`, "utf8"));
      } catch {
        return null;
      }
    },

    positionOf: (wallet: string): StakeRafflePosition => {
      const p = state.positions[wallet.toLowerCase()];
      if (!p) return { staked: "0", usdBasis: 0, tickets: 0, lockedUntil: 0 };
      return { staked: p.staked, usdBasis: p.usdBasis, tickets: ticketsOf(p), lockedUntil: p.lockedUntil };
    },

    // Force the NEXT tick to draw immediately. Every gate — enabled, budget, ticket-holders —
    // still applies; this only skips the interval timer.
    armNow: (): void => {
      state.nextDrawAt = 0;
      persist();
      log("stake raffle: manual trigger armed — next maintenance tick will draw");
    },

    async tick(): Promise<void> {
      if (busy) return;
      busy = true;
      const beforeNextDrawAt = state.nextDrawAt;
      const beforeRound = state.round ?? 0;
      let committed = false; // true once the draw is armed in-flight; guards the rollback below
      try {
        // Resume a draw that was mid-flight across a restart — same crash-safe deposit resume as
        // the giveaway (Intake.payer(sagaId) is the deterministic funded check).
        if (state.inFlight) {
          let f = state.inFlight;
          if (!f.funded && f.depositUsdc) {
            try {
              const payer = (await intake.getFunction("payer")(f.sagaId)) as string;
              if (payer && payer !== "0x0000000000000000000000000000000000000000") {
                log(`stake raffle: deposit for ${f.sagaId.slice(0, 10)}… already on-chain (payer ${short(payer)}) — proceeding`);
                f = { ...f, funded: true };
                state.inFlight = f;
                persist();
              } else {
                const deposit = BigInt(f.depositUsdc);
                const bal = (await usdg.getFunction("balanceOf")(cfg.wallet.address)) as bigint;
                if (bal < deposit) {
                  log(`stake raffle: cannot re-fund ${f.sagaId.slice(0, 10)}… — wallet holds ${formatUnits(bal, 6)} USDG, needs ${formatUnits(deposit, 6)}. Fund it; the winner stays queued.`);
                  return; // keep inFlight; retries once the wallet is topped up
                }
                log(`stake raffle: resuming UNFUNDED ${f.sagaId.slice(0, 10)}… — re-running the deposit`);
                const allowance = (await usdg.getFunction("allowance")(cfg.wallet.address, cfg.intakeAddress)) as bigint;
                if (allowance < deposit) await (await usdg.getFunction("approve")(cfg.intakeAddress, (1n << 256n) - 1n)).wait();
                await (await intake.getFunction("deposit")(f.sagaId, deposit)).wait();
                f = { ...f, funded: true };
                state.inFlight = f;
                persist();
              }
            } catch (e) {
              log(`stake raffle: re-fund attempt failed, will retry next tick: ${String(e).slice(0, 140)}`);
              return; // keep inFlight; the payer() check makes the retry idempotent
            }
          }
          log(`stake raffle: resuming in-flight ${f.sagaId.slice(0, 10)}…`);
          await settle(f);
        }

        // Always ingest stake events (snapshot pricing must record the price near stake time even
        // while draws are disabled), then reconcile against the contract once per boot.
        await ingest();
        await reconcile();

        // Keep a fresh-enough price cached for GET /stake-raffle's priceUsd (the stake widget's
        // ticket preview). Ingest refreshes it whenever stake events land; this covers quiet
        // spells — and runs even while draws are disabled, so the page previews correctly.
        if ((!priceCache || Date.now() - priceCache.at > 600_000) && Date.now() - priceAttemptAt > 60_000) {
          priceAttemptAt = Date.now();
          await fletcherPriceUsd();
        }

        if (process.env.STAKE_RAFFLE_ENABLED !== "1") return; // draws off; ingestion stays live
        if (Date.now() < state.nextDrawAt) return; // not due yet

        const prevNextDrawAt = state.nextDrawAt;
        state.nextDrawAt = Date.now() + cfg.intervalMs; // claim the round up front — skips NEVER queue or cascade
        persist();

        // Budget check FIRST: if the wallet cannot cover the pack, log and skip WITHOUT queueing.
        const price = await packPriceUsd();
        const ccBase = BigInt(Math.round(price * 1e6));
        const deposit = ccBase + bridgeFeeBuffer(ccBase);
        const bal = (await usdg.getFunction("balanceOf")(cfg.wallet.address)) as bigint;
        if (bal < deposit) {
          log(`stake raffle: budget depleted — wallet holds ${formatUnits(bal, 6)} USDG, need ${formatUnits(deposit, 6)}. Fund it to resume.`);
          return;
        }

        // At least one ticket-holder or the round is skipped (never queued).
        const entrants: { addr: Hex; tickets: number }[] = [];
        for (const [addr, p] of Object.entries(state.positions)) {
          const t = ticketsOf(p);
          if (t >= 1) entrants.push({ addr: addr as Hex, tickets: t });
        }
        if (entrants.length === 0) {
          log("stake raffle: no ticket-holders this round — skipping");
          return;
        }

        // TURBO DECISION — same CC quirk handling as the giveaway: prefer non-turbo (real card of
        // any rarity), escalate to turbo when the machine is low, and if even turbo can't fill,
        // roll the clock back and retry next tick instead of burning the round on a dead refund.
        let useTurbo = process.env.STAKE_RAFFLE_FORCE_TURBO === "1";
        if (!useTurbo) {
          if (await machineFillable(false)) {
            useTurbo = false;
          } else if (await machineFillable(true)) {
            useTurbo = true;
            log(`stake raffle: ${cfg.machineSlug} low on non-turbo stock — using turbo so the draw lands`);
          } else {
            state.nextDrawAt = prevNextDrawAt;
            persist();
            log(`stake raffle: ${cfg.machineSlug} down at CC in both modes — skipping without consuming the interval (will retry next tick)`);
            return;
          }
        }

        // VERIFIABLE ticket-weighted draw over the published snapshot.
        const round = (state.round ?? 0) + 1;
        state.round = round;
        persist();
        const { winner, proof } = await verifiableDraw(entrants, round);
        const link = cfg.links.byWallet(winner.addr);
        const handle = link && !link.hidden ? link.handle : undefined;
        log(`stake raffle: round ${round} picked ${handle ? "@" + handle : short(winner.addr)} — ${winner.tickets} of ${proof.totalTickets} tickets across ${proof.entrants} stakers (ticket ${proof.winningTicket}, block ${proof.blockNumber})`);

        // Arm the saga to mint to the WINNER; refunds route to the raffle (giveaway) wallet.
        const sagaId = genSagaId();
        await cfg.worker.startRip({
          id: sagaId,
          user: { base: winner.addr },
          machineSlug: cfg.machineSlug,
          pricePaidUsdc: deposit.toString(),
          gachaCostUsdc: deposit.toString(),
          vaultRecipient: cfg.vaultRecipient,
          via: "stake_raffle",
          giftPayer: cfg.wallet.address as Hex,
          turbo: useTurbo,
        });
        // Record in-flight BEFORE any money moves (crash-safe resume).
        let inFlight: NonNullable<RaffleState["inFlight"]> = { sagaId, winner: winner.addr, tickets: winner.tickets, totalTickets: proof.totalTickets, handle, at: Date.now(), depositUsdc: deposit.toString(), funded: false, proof };
        state.inFlight = inFlight;
        committed = true;
        persist();

        // Fund it from the raffle wallet (approve once, then deposit the exact amount).
        const allowance = (await usdg.getFunction("allowance")(cfg.wallet.address, cfg.intakeAddress)) as bigint;
        if (allowance < deposit) await (await usdg.getFunction("approve")(cfg.intakeAddress, (1n << 256n) - 1n)).wait();
        await (await intake.getFunction("deposit")(sagaId, deposit)).wait();
        inFlight = { ...inFlight, funded: true };
        state.inFlight = inFlight;
        persist();
        log(`stake raffle: funded saga ${sagaId.slice(0, 10)}… (${formatUnits(deposit, 6)} USDG) — waiting on the rip`);

        await settle(inFlight);
        state.nextDrawAt = Date.now() + cfg.intervalMs;
        persist();
      } catch (e) {
        log(`stake raffle: tick error: ${String(e).slice(0, 180)}`);
        if (!committed) {
          // Pre-commit failure (ingestion, the draw, or arming — before any money moved). Roll the
          // clock and round back so the next 45s tick retries instead of burning the whole interval.
          state.nextDrawAt = beforeNextDrawAt;
          state.round = beforeRound;
          persist();
        }
      } finally {
        busy = false;
      }
    },
  };
}
