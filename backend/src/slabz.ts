// SLABZ SCRATCH — worker glue for SlabzScratch.sol ($10 ticket plays for the front card
// of a vaulted MirrorCard prize rack; posted odds frozen per ticket).
//
// Two halves, same file because they share the ABI + status names:
//
//   1. slabzReader() — read model the host serves at GET /slabz (the current prize card,
//      rack depth, a player's tickets, recent wins). Pure reads, cached briefly.
//   2. slabzKeeper() — maintenance-tick driver. There is NO fulfiller here: the prize is
//      a card already escrowed in the game's own PrizeVault, and the WINNER claims it
//      directly (claimPrize -> vault.release) — nothing for us to deliver. The only
//      upkeep the game needs is nudging stuck randomness: retryRandomness on tickets
//      pending longer than the on-chain timeout (anyone may call it; the ticket — player,
//      odds, locked card — is unchanged).
//
// Scanning is STATE-based with a persisted cursor, not event logs — free-tier RPCs cap
// eth_getLogs ranges (see serve.ts), and ticket structs are cheap eth_calls.

import { Contract, type JsonRpcProvider, type Signer } from "ethers";

const SLABZ_ABI = [
  "function nextTicketId() view returns (uint256)",
  "function tickets(uint256) view returns (address player, uint64 priceUsdc, uint64 prizeValueUsdc, uint32 winChancePpm, uint32 prizeIndex, uint64 requestedAt, uint64 resolvedAt, uint256 requestId, uint256 roll, uint8 status)",
  "function ticketPriceUsdc() view returns (uint64)",
  "function currentPrize() view returns (bool exists, uint256 prizeIndex, uint256 tokenId, uint64 valueUsdc, uint32 winChancePpm)",
  "function availableCount() view returns (uint256)",
  "function playable() view returns (bool open, string reason)",
  "function randomnessTimeout() view returns (uint64)",
  "function ticketsOfSlice(address player, uint256 start, uint256 count) view returns (uint256[])",
  "function ticketCountOf(address player) view returns (uint256)",
  "function retryRandomness(uint256 ticketId)",
] as const;

const STATUS = ["none", "pending", "lost", "won", "claimed"] as const;
export type SlabzStatus = (typeof STATUS)[number];

export type SlabzTicketView = {
  id: number;
  player: string;
  priceUsdc: string; //      6-decimal base units as strings (JSON-safe); 0 = free ticket
  prizeValueUsdc: string; // frozen — what this ticket played for
  winChancePpm: number; //   frozen posted odds
  prizeIndex: number; //     rack slot the ticket locked
  requestedAt: number; //    unix seconds
  resolvedAt: number; //     0 while pending
  roll: number; //           PPM-space, meaningful once resolved (also the scratch-grid seed)
  status: SlabzStatus;
};

export type SlabzSnapshot = {
  gameAddress: string;
  ticketPriceUsdc: string;
  /** The card the NEXT ticket plays for (front of the rack). */
  prize: { exists: boolean; prizeIndex: number; tokenId: string; valueUsdc: string; winChancePpm: number };
  availableCount: number;
  open: boolean;
  closedReason: string | null;
  recentWins: SlabzTicketView[]; // newest first, won/claimed only
};

/** Per-wallet SLABZ spend for the points leaderboard. */
export type SlabzPointsScan = {
  byWallet: Record<string, { tickets: number; usd: number }>; // keys lowercased
};

export type SlabzReader = {
  snapshot: () => Promise<SlabzSnapshot>;
  ticketsFor: (player: string, count?: number) => Promise<SlabzTicketView[]>; // newest first
  pointsScan: () => Promise<SlabzPointsScan>;
};

function toTicketView(id: number, t: Record<string, unknown>): SlabzTicketView {
  return {
    id,
    player: String(t.player),
    priceUsdc: String(t.priceUsdc),
    prizeValueUsdc: String(t.prizeValueUsdc),
    winChancePpm: Number(t.winChancePpm),
    prizeIndex: Number(t.prizeIndex),
    requestedAt: Number(t.requestedAt),
    resolvedAt: Number(t.resolvedAt),
    roll: Number(t.roll),
    status: STATUS[Number(t.status)] ?? "none",
  };
}

const RECENT_SCAN = 60; // how many trailing tickets the snapshot scans for recent wins

export function slabzReader(provider: JsonRpcProvider, gameAddress: string, cacheMs = 5_000): SlabzReader {
  const game = new Contract(gameAddress, SLABZ_ABI, provider);
  const fNext = game.getFunction("nextTicketId");
  const fTickets = game.getFunction("tickets");
  const fPrice = game.getFunction("ticketPriceUsdc");
  const fPrize = game.getFunction("currentPrize");
  const fAvailable = game.getFunction("availableCount");
  const fPlayable = game.getFunction("playable");
  const fSlice = game.getFunction("ticketsOfSlice");
  const fCount = game.getFunction("ticketCountOf");

  let snapCache: { at: number; snap: SlabzSnapshot } | null = null;

  // The points scan is INCREMENTAL: a ticket's player + price are fixed at creation (only
  // its status moves), so each call reads only tickets created since the last one. Points
  // accrue at purchase regardless of outcome — pending/lost/won/claimed all count, and a
  // free ticket's priceUsdc is 0 so it adds $0.
  const pointsState: { scannedTo: number; at: number; byWallet: Record<string, { tickets: number; usd: number }> } = {
    scannedTo: 1,
    at: 0,
    byWallet: {},
  };

  return {
    async snapshot(): Promise<SlabzSnapshot> {
      if (snapCache && Date.now() - snapCache.at < cacheMs) return snapCache.snap;

      const [price, prize, available, open, next] = await Promise.all([
        fPrice(),
        fPrize(),
        fAvailable(),
        fPlayable(),
        fNext(),
      ]);

      // Recent winners for the page's social proof — scan the trailing tickets only.
      const nextId = Number(next);
      const recentWins: SlabzTicketView[] = [];
      for (let id = nextId - 1; id >= Math.max(1, nextId - RECENT_SCAN); id--) {
        const v = toTicketView(id, await fTickets(id));
        if (v.status === "won" || v.status === "claimed") recentWins.push(v);
        if (recentWins.length >= 10) break;
      }

      const snap: SlabzSnapshot = {
        gameAddress,
        ticketPriceUsdc: String(price),
        prize: {
          exists: Boolean(prize.exists),
          prizeIndex: Number(prize.prizeIndex),
          tokenId: String(prize.tokenId),
          valueUsdc: String(prize.valueUsdc),
          winChancePpm: Number(prize.winChancePpm),
        },
        availableCount: Number(available),
        open: Boolean(open[0]),
        closedReason: open[0] ? null : String(open[1]),
        recentWins,
      };
      snapCache = { at: Date.now(), snap };
      return snap;
    },

    async ticketsFor(player: string, count = 25): Promise<SlabzTicketView[]> {
      const total = Number(await fCount(player));
      if (total === 0) return [];
      const start = Math.max(0, total - count);
      const ids = (await fSlice(player, start, count)) as bigint[];
      const out: SlabzTicketView[] = [];
      for (const id of ids) out.push(toTicketView(Number(id), await fTickets(id)));
      return out.reverse(); // newest first
    },

    async pointsScan(): Promise<SlabzPointsScan> {
      if (Date.now() - pointsState.at < 30_000) return { byWallet: pointsState.byWallet };
      const next = Number(await fNext());
      for (let id = pointsState.scannedTo; id < next; id++) {
        const v = toTicketView(id, await fTickets(id));
        if (v.status === "none") continue;
        const who = v.player.toLowerCase();
        const cur = pointsState.byWallet[who] ?? { tickets: 0, usd: 0 };
        cur.tickets += 1;
        cur.usd += Number(v.priceUsdc) / 1e6;
        pointsState.byWallet[who] = cur;
      }
      pointsState.scannedTo = next;
      pointsState.at = Date.now();
      return { byWallet: pointsState.byWallet };
    },
  };
}

// =============================================================================
// KEEPER — retries stuck randomness so a pending ticket can never strand. The prize side
// needs no help: the card is vaulted before the ticket exists and the winner self-claims.
// =============================================================================

export type SlabzKeeperConfig = {
  signer: Signer; //     any funded wallet — retryRandomness is permissionless
  gameAddress: string;
  dataDir: string;
  log?: (m: string) => void;
};

type KeeperState = {
  cursor: number; // lowest ticket id that might still be pending
};

const SCAN_CAP = 200; // max tickets examined per tick (bounds RPC on a hot day)

export function slabzKeeper(cfg: SlabzKeeperConfig): { tick: () => Promise<void> } {
  const log = cfg.log ?? (() => {});
  const game = new Contract(cfg.gameAddress, SLABZ_ABI, cfg.signer);

  // Durable cursor (atomic write, same pattern as the saga stores).
  const statePath = `${cfg.dataDir}/slabz.json`;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("node:fs") as typeof import("node:fs");
  let state: KeeperState = { cursor: 1 };
  try {
    if (fs.existsSync(statePath)) state = JSON.parse(fs.readFileSync(statePath, "utf8")) as KeeperState;
  } catch (e) {
    throw new Error(`slabz state ${statePath} unreadable — fix/remove before serving: ${String(e)}`);
  }
  const persist = () => {
    const tmp = `${statePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, statePath);
  };

  return {
    async tick(): Promise<void> {
      const next = Number(await game.getFunction("nextTicketId")());
      const timeout = Number(await game.getFunction("randomnessTimeout")());
      const end = Math.min(next, state.cursor + SCAN_CAP);
      let cursorMovable = true;

      for (let id = state.cursor; id < end; id++) {
        const t = await game.getFunction("tickets")(id);
        const status = STATUS[Number(t.status)] ?? "none";

        if (status === "pending") {
          cursorMovable = false;
          // Nudge a stuck randomness request (anyone may; the ticket is unchanged).
          const age = Math.floor(Date.now() / 1000) - Number(t.requestedAt);
          if (age > timeout) {
            try {
              await (await game.getFunction("retryRandomness")(id)).wait();
              log(`SLABZ ticket #${id}: randomness retried after ${age}s`);
            } catch {
              /* raced with the fulfillment or another retrier — next tick re-reads */
            }
          }
          continue;
        }

        // lost / won / claimed: terminal for US — wins are the winner's to claim.
        if (cursorMovable && id === state.cursor) {
          state.cursor = id + 1;
          persist();
        }
      }
    },
  };
}
