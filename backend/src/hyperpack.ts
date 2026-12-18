// HYPER PACK — worker glue for HyperPack.sol (pay X USDC for a chance at a pack worth Y).
//
// Two halves, same file because they share the ABI + status names:
//
//   1. hyperReader()    — read model the host serves at GET /hyperpack (tiers, pool,
//                         a player's tickets, recent wins). Pure reads, cached briefly.
//   2. hyperFulfiller() — maintenance-tick driver that DELIVERS wins. A won entry's
//                         locked USDC is collected to the operator wallet, deposited
//                         into Intake under a deterministic saga id, and the EXISTING
//                         rip pipeline does the rest (sweep -> CCTP bridge -> CC
//                         generatePack with the winner as recipient -> mirror mint).
//                         Zero new saga code; every leg is idempotent.
//
// Fulfillment is exactly-once by construction:
//   - collectWin() can only succeed once per entry (on-chain status guard);
//   - Intake.deposit reverts "saga used" on a re-deposit of the same saga id;
//   - the rip saga id is keccak256("hyper:<entryId>") — re-creating it is refused by
//     the engine, and the store survives crashes;
//   - cash settlements (machine dead / rip refunded) go through the wallet adapter's
//     durable payout store (pinned nonces), keyed `hyper-cash:<entryId>`.
//
// Scanning is STATE-based with a persisted cursor, not event logs — free-tier RPCs cap
// eth_getLogs ranges (see serve.ts), and entry structs are cheap eth_calls.

import { Contract, MaxUint256, keccak256, toUtf8Bytes, type JsonRpcProvider, type Signer } from "ethers";
import type { Worker } from "./worker";
import type { Hex } from "./orchestrator/types";

const HYPER_ABI = [
  "function nextEntryId() view returns (uint256)",
  "function entries(uint256) view returns (address player, uint8 tierId, uint64 entryCostUsdc, uint64 packCostUsdc, uint32 winChancePpm, uint64 requestedAt, uint64 resolvedAt, uint256 requestId, uint256 roll, uint8 status)",
  "function tiers(uint8) view returns (uint64 entryCostUsdc, uint64 packCostUsdc, uint32 winChancePpm, uint32 maxEntriesPerWalletDay, bool paused, bool exists)",
  "function tierOpen(uint8) view returns (bool open, string reason)",
  "function lockedUsdc() view returns (uint256)",
  "function freeBalance() view returns (uint256)",
  "function randomnessTimeout() view returns (uint64)",
  "function entriesOfSlice(address player, uint256 start, uint256 count) view returns (uint256[])",
  "function entryCountOf(address player) view returns (uint256)",
  "function collectWin(uint256 entryId)",
  "function retryRandomness(uint256 entryId)",
] as const;

const STATUS = ["none", "pending", "lost", "won", "collected", "cashed_out"] as const;
export type HyperStatus = (typeof STATUS)[number];

/** Which CC machine each tier's win rips. Mirrors the launch tier table in HyperPack.sol. */
export const HYPER_TIER_MACHINES: Record<number, string> = {
  1: "pokemon_25", //    $5 entry  -> $25 Starter pack
  2: "pokemon_50", //    $20 entry -> $50 Elite pack
  3: "firegrass_100", // $50 entry -> $100 Fire & Grass pack
  4: "pokemon_250", //   $100 entry -> $250 Legendary pack
  5: "pokemon_1000", //  $300 entry -> $1000 Grail pack
};

export const HYPER_TIER_IDS = Object.keys(HYPER_TIER_MACHINES).map(Number);

/** Deterministic rip saga id for a won entry — also the Intake bytes32 deposit key. */
export const hyperSagaId = (entryId: number | bigint): Hex => keccak256(toUtf8Bytes(`hyper:${entryId}`)) as Hex;

export type HyperTierView = {
  id: number;
  entryCostUsdc: string; // 6-decimal base units as strings (JSON-safe)
  packCostUsdc: string;
  winChancePpm: number;
  maxEntriesPerWalletDay: number;
  paused: boolean;
  open: boolean;
  closedReason: string | null;
  machineSlug: string;
};

export type HyperEntryView = {
  id: number;
  player: string;
  tierId: number;
  entryCostUsdc: string;
  packCostUsdc: string;
  winChancePpm: number;
  requestedAt: number; // unix seconds
  resolvedAt: number; //  0 while pending
  roll: number; //        PPM-space, meaningful once resolved
  status: HyperStatus;
};

export type HyperSnapshot = {
  gameAddress: string;
  pool: { balanceUsdc: string; lockedUsdc: string; freeUsdc: string };
  tiers: HyperTierView[];
  recentWins: HyperEntryView[]; // newest first, terminal-won states only
};

/** Per-wallet HYPER spend for the points leaderboard. `ripSagaIds` carries the
 *  deterministic rip-saga id of EVERY entry so the gacha side can exclude prize-
 *  fulfillment rips (only won entries ever get a saga; extra ids are no-ops). */
export type HyperPointsScan = {
  byWallet: Record<string, { entries: number; usd: number }>; // keys lowercased
  ripSagaIds: string[];
};

export type HyperReader = {
  snapshot: () => Promise<HyperSnapshot>;
  entriesFor: (player: string, count?: number) => Promise<HyperEntryView[]>; // newest first
  pointsScan: () => Promise<HyperPointsScan>;
};

function toEntryView(id: number, e: Record<string, unknown>): HyperEntryView {
  return {
    id,
    player: String(e.player),
    tierId: Number(e.tierId),
    entryCostUsdc: String(e.entryCostUsdc),
    packCostUsdc: String(e.packCostUsdc),
    winChancePpm: Number(e.winChancePpm),
    requestedAt: Number(e.requestedAt),
    resolvedAt: Number(e.resolvedAt),
    roll: Number(e.roll),
    status: STATUS[Number(e.status)] ?? "none",
  };
}

const RECENT_SCAN = 60; // how many trailing entries the snapshot scans for recent wins

export function hyperReader(provider: JsonRpcProvider, gameAddress: string, cacheMs = 5_000): HyperReader {
  const game = new Contract(gameAddress, HYPER_ABI, provider);
  const fNext = game.getFunction("nextEntryId");
  const fEntries = game.getFunction("entries");
  const fTiers = game.getFunction("tiers");
  const fTierOpen = game.getFunction("tierOpen");
  const fLocked = game.getFunction("lockedUsdc");
  const fFree = game.getFunction("freeBalance");
  const fSlice = game.getFunction("entriesOfSlice");
  const fCount = game.getFunction("entryCountOf");

  let snapCache: { at: number; snap: HyperSnapshot } | null = null;

  // The points scan is INCREMENTAL: a ticket's player + cost are fixed at creation (only
  // its status moves), so each call reads only entries created since the last one. Points
  // accrue at purchase regardless of outcome — pending/lost/won all count.
  const pointsState: { scannedTo: number; at: number; byWallet: Record<string, { entries: number; usd: number }>; ripSagaIds: string[] } = {
    scannedTo: 1,
    at: 0,
    byWallet: {},
    ripSagaIds: [],
  };

  return {
    async snapshot(): Promise<HyperSnapshot> {
      if (snapCache && Date.now() - snapCache.at < cacheMs) return snapCache.snap;

      const [locked, free, next] = await Promise.all([fLocked(), fFree(), fNext()]);
      const tiers: HyperTierView[] = [];
      for (const id of HYPER_TIER_IDS) {
        const [t, open] = await Promise.all([fTiers(id), fTierOpen(id)]);
        if (!t.exists) continue;
        tiers.push({
          id,
          entryCostUsdc: String(t.entryCostUsdc),
          packCostUsdc: String(t.packCostUsdc),
          winChancePpm: Number(t.winChancePpm),
          maxEntriesPerWalletDay: Number(t.maxEntriesPerWalletDay),
          paused: Boolean(t.paused),
          open: Boolean(open[0]),
          closedReason: open[0] ? null : String(open[1]),
          machineSlug: HYPER_TIER_MACHINES[id] ?? "",
        });
      }

      // Recent winners for the page's social proof — scan the trailing entries only.
      const nextId = Number(next);
      const recentWins: HyperEntryView[] = [];
      for (let id = nextId - 1; id >= Math.max(1, nextId - RECENT_SCAN); id--) {
        const e = await fEntries(id);
        const v = toEntryView(id, e);
        if (v.status === "won" || v.status === "collected" || v.status === "cashed_out") recentWins.push(v);
        if (recentWins.length >= 10) break;
      }

      const lockedB = BigInt(locked);
      const freeB = BigInt(free);
      const snap: HyperSnapshot = {
        gameAddress,
        pool: { balanceUsdc: String(lockedB + freeB), lockedUsdc: String(lockedB), freeUsdc: String(freeB) },
        tiers,
        recentWins,
      };
      snapCache = { at: Date.now(), snap };
      return snap;
    },

    async entriesFor(player: string, count = 25): Promise<HyperEntryView[]> {
      const total = Number(await fCount(player));
      if (total === 0) return [];
      const start = Math.max(0, total - count);
      const ids = (await fSlice(player, start, count)) as bigint[];
      const out: HyperEntryView[] = [];
      for (const id of ids) out.push(toEntryView(Number(id), await fEntries(id)));
      return out.reverse(); // newest first
    },

    async pointsScan(): Promise<HyperPointsScan> {
      if (Date.now() - pointsState.at < 30_000) {
        return { byWallet: pointsState.byWallet, ripSagaIds: pointsState.ripSagaIds };
      }
      const next = Number(await fNext());
      for (let id = pointsState.scannedTo; id < next; id++) {
        const e = await fEntries(id);
        const v = toEntryView(id, e);
        if (v.status === "none") continue;
        const who = v.player.toLowerCase();
        const cur = pointsState.byWallet[who] ?? { entries: 0, usd: 0 };
        cur.entries += 1;
        cur.usd += Number(v.entryCostUsdc) / 1e6;
        pointsState.byWallet[who] = cur;
        // EVERY entry's saga id goes in the exclusion list — a pending ticket scanned now
        // may win later, and its prize rip must already be excluded from gacha points.
        pointsState.ripSagaIds.push(hyperSagaId(id));
      }
      pointsState.scannedTo = next;
      pointsState.at = Date.now();
      return { byWallet: pointsState.byWallet, ripSagaIds: pointsState.ripSagaIds };
    },
  };
}

// =============================================================================
// FULFILLER — turns on-chain wins into real pack rips (or USDC when a rip can't run).
// =============================================================================

export type HyperFulfillerConfig = {
  worker: Worker;
  signer: Signer; //          operator wallet: collectWin + Intake deposits (also the fulfiller addr)
  gameAddress: string;
  intakeAddress: string;
  usdcAddress: string;
  vaultRecipient: string; //  our Solana vault (CC altRecipient), same as user rips
  dataDir: string;
  log?: (m: string) => void;
};

type FulfillerState = {
  cursor: number; //                       lowest entry id not yet fully settled
  cashSettled: Record<string, string>; //  entryId -> payout tx (machine-dead/refund path)
};

const SCAN_CAP = 200; // max entries examined per tick (bounds RPC on a hot day)
/** How long a won entry waits for a machine restock before cash-settling — kept inside
 *  the contract's 24h fulfillTimeout so we pay the winner before they have to self-serve. */
const CASH_SETTLE_AFTER_S = 20 * 3600;

export function hyperFulfiller(cfg: HyperFulfillerConfig): { tick: () => Promise<void> } {
  const log = cfg.log ?? (() => {});
  const game = new Contract(cfg.gameAddress, HYPER_ABI, cfg.signer);
  const usdc = new Contract(
    cfg.usdcAddress,
    [
      "function approve(address,uint256) returns (bool)",
      "function allowance(address,address) view returns (uint256)",
    ],
    cfg.signer
  );
  const intake = new Contract(cfg.intakeAddress, ["function deposit(bytes32,uint256)", "function held(bytes32) view returns (uint256)", "function payer(bytes32) view returns (address)"], cfg.signer);

  // Durable cursor + cash-settlement record (atomic write, same pattern as the saga stores).
  const statePath = `${cfg.dataDir}/hyperpack.json`;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("node:fs") as typeof import("node:fs");
  let state: FulfillerState = { cursor: 1, cashSettled: {} };
  try {
    if (fs.existsSync(statePath)) state = JSON.parse(fs.readFileSync(statePath, "utf8")) as FulfillerState;
  } catch (e) {
    throw new Error(`hyperpack state ${statePath} unreadable — fix/remove before serving: ${String(e)}`);
  }
  const persist = () => {
    const tmp = `${statePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, statePath);
  };

  /** Ensure the rip saga for a won entry exists (idempotent via the durable store). */
  async function ensureSaga(entryId: number, player: string, tierId: number, packCostUsdc: bigint): Promise<Hex> {
    const sagaId = hyperSagaId(entryId);
    if (await cfg.worker.engines.ripStore.load(sagaId)) return sagaId;
    const machineSlug = HYPER_TIER_MACHINES[tierId];
    if (!machineSlug) throw new Error(`hyper entry ${entryId}: no machine mapped for tier ${tierId}`);
    await cfg.worker.startRip({
      id: sagaId,
      user: { base: player as Hex },
      machineSlug,
      // pricePaid == gachaCost == the locked pack cost: the sweep fee is 0 and a
      // pre-purchase refund returns the FULL pack cost (which we then owe the winner).
      pricePaidUsdc: packCostUsdc,
      gachaCostUsdc: packCostUsdc,
      vaultRecipient: cfg.vaultRecipient,
      turbo: false, // the winner gets the real card — never auto-sell their prize
    });
    log(`HYPER win #${entryId}: rip saga ${sagaId.slice(0, 12)}… started for ${player} (tier ${tierId}, ${machineSlug})`);
    return sagaId;
  }

  /** Deposit the collected pack cost into Intake under the saga id (idempotent on-chain). */
  async function ensureDeposit(sagaId: Hex, amount: bigint): Promise<void> {
    if ((await intake.getFunction("payer")(sagaId)) !== "0x0000000000000000000000000000000000000000") return; // already deposited
    const me = await cfg.signer.getAddress();
    if ((await usdc.getFunction("allowance")(me, cfg.intakeAddress)) < amount) {
      await (await usdc.getFunction("approve")(cfg.intakeAddress, MaxUint256)).wait();
    }
    await (await intake.getFunction("deposit")(sagaId, amount)).wait();
  }

  /** Pay the winner the pack cost in USDC — the path when a rip can't run (machine dead at
   *  collect time) or compensated (refund landed back on the operator wallet). Exactly-once
   *  via the wallet adapter's durable payout store. */
  async function cashSettle(entryId: number, player: string, amount: bigint, why: string): Promise<void> {
    if (state.cashSettled[entryId]) return;
    const r = await cfg.worker.engines.deps.wallet.sendUsdc({
      chain: "base",
      to: player as Hex,
      amount,
      idemKey: `hyper-cash:${entryId}`,
    });
    state.cashSettled[entryId] = r.txHash;
    persist();
    log(`💵 HYPER win #${entryId} CASH-SETTLED $${(Number(amount) / 1e6).toFixed(2)} to ${player} (${why}) ${r.txHash.slice(0, 14)}…`);
  }

  /** Is a Collected entry finished from OUR side? (rip terminal, or cash-settled) */
  async function collectedSettled(entryId: number): Promise<boolean> {
    if (state.cashSettled[entryId]) return true;
    const inst = await cfg.worker.engines.ripStore.load(hyperSagaId(entryId));
    if (!inst) return false; // collected but saga missing — handled by the recovery path
    if (inst.status === "done" && inst.state === "refunded") return false; // owe the winner cash
    return inst.status !== "running";
  }

  return {
    async tick(): Promise<void> {
      const next = Number(await game.getFunction("nextEntryId")());
      const timeout = Number(await game.getFunction("randomnessTimeout")());
      const end = Math.min(next, state.cursor + SCAN_CAP);
      let cursorMovable = true;

      for (let id = state.cursor; id < end; id++) {
        const e = await game.getFunction("entries")(id);
        const status = STATUS[Number(e.status)] ?? "none";
        const player = String(e.player);
        const packCost = BigInt(e.packCostUsdc);

        if (status === "pending") {
          cursorMovable = false;
          // Nudge a stuck randomness request (anyone may; the ticket is unchanged).
          const age = Math.floor(Date.now() / 1000) - Number(e.requestedAt);
          if (age > timeout) {
            try {
              await (await game.getFunction("retryRandomness")(id)).wait();
              log(`HYPER entry #${id}: randomness retried after ${age}s`);
            } catch {
              /* raced with the fulfillment or another retrier — next tick re-reads */
            }
          }
          continue;
        }

        if (status === "won") {
          cursorMovable = false;
          // THE LOW-INVENTORY RULE (entry side lives in the frontend: a down machine shows
          // UNAVAILABLE and takes no entries, like the real gacha). A win that slipped into
          // the race window — machine died between entry and fulfillment — WAITS for the
          // restock: CC restocks several times a day, so nearly every win still becomes a
          // real pack rip. Cash is the last resort only, paid just before the winner's
          // on-chain 24h cashOutWin window would open. Never turbo — turbo auto-sells
          // Commons for discounted cash, which is a worse prize than the one promised.
          const machineSlug = HYPER_TIER_MACHINES[Number(e.tierId)];
          let machineUp = true;
          if (cfg.worker.engines.deps.cc.probeAvailability && machineSlug) {
            try {
              await cfg.worker.engines.deps.cc.probeAvailability(machineSlug, false);
            } catch (err) {
              machineUp = false;
              log(`HYPER win #${id}: machine ${machineSlug} low/dead (${String(err).slice(0, 80)}) — waiting for restock`);
            }
          }
          if (!machineUp) {
            const wonAge = Math.floor(Date.now() / 1000) - Number(e.resolvedAt);
            if (wonAge < CASH_SETTLE_AFTER_S) continue; // retry next tick — restock usually lands in hours
            log(`HYPER win #${id}: machine still down after ${Math.round(wonAge / 3600)}h — cash-settling as last resort`);
          }
          if (machineUp) await ensureSaga(id, player, Number(e.tierId), packCost); // saga BEFORE money moves
          await (await game.getFunction("collectWin")(id)).wait(); // on-chain: at most once
          if (machineUp) {
            await ensureDeposit(hyperSagaId(id), packCost);
          } else {
            await cashSettle(id, player, packCost, "machine down past the restock window");
          }
          continue;
        }

        if (status === "collected") {
          // Recovery / monitoring: make sure the saga exists, the deposit landed, and a
          // refunded rip turns into a cash settlement. All legs idempotent.
          if (!state.cashSettled[id]) {
            const sagaId = await ensureSaga(id, player, Number(e.tierId), packCost);
            const inst = await cfg.worker.engines.ripStore.load(sagaId);
            if (inst?.status === "running" && String(inst.state) === "await_deposit") {
              try {
                await ensureDeposit(sagaId, packCost);
              } catch (err) {
                log(`HYPER win #${id}: deposit retry pending: ${String(err).slice(0, 100)}`);
              }
            }
            if (inst && inst.status === "done" && String(inst.state) === "refunded") {
              // The rip compensated pre-purchase — Intake refunded the OPERATOR wallet
              // (we were the depositor), so the winner is still owed their prize.
              await cashSettle(id, player, packCost, "rip refunded");
            }
          }
          if (!(await collectedSettled(id))) {
            cursorMovable = false;
            continue;
          }
        }

        // lost / cashed_out / settled-collected: terminal for us.
        if (cursorMovable && id === state.cursor) {
          state.cursor = id + 1;
          persist();
        }
      }
    },
  };
}
