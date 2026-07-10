// SLABZ frontend glue: the worker's /slabz snapshot + the on-chain calls the player makes
// from their own wallet (approve USDC, buyTicket, claimPrize). The game state lives on
// Robinhood Chain (SlabzScratch.sol); the worker serves a cached read model — see wrapper/src/slabz.ts.
//
// The scratch grid itself is pure reveal theater: the chain resolves won/lost (and the
// roll doubles as the grid's layout seed) before the first scratch — see ScratchTicket3D.

export type SlabzStatus = "none" | "pending" | "lost" | "won" | "claimed";

export type SlabzPrize = {
  exists: boolean;
  prizeIndex: number;
  tokenId: string; //   MirrorCard id (meta served at /meta/{tokenId})
  valueUsdc: string; // 6-decimal base units as strings
  winChancePpm: number;
};

export type SlabzTicket = {
  id: number;
  player: string;
  priceUsdc: string;
  prizeValueUsdc: string;
  winChancePpm: number;
  prizeIndex: number;
  requestedAt: number;
  resolvedAt: number;
  roll: number; //   PPM-space; also the scratch-grid seed
  status: SlabzStatus;
};

export type SlabzSnapshot = {
  gameAddress: `0x${string}`;
  ticketPriceUsdc: string;
  prize: SlabzPrize; //      the card the NEXT ticket plays for (front of the rack)
  availableCount: number; // cards in the rack right now
  open: boolean;
  closedReason: string | null;
  recentWins: SlabzTicket[];
};

export const SLABZ_ABI = [
  { type: "function", name: "buyTicket", stateMutability: "nonpayable", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "claimPrize", stateMutability: "nonpayable", inputs: [{ name: "ticketId", type: "uint256" }], outputs: [] },
  {
    type: "function",
    name: "tickets",
    stateMutability: "view",
    inputs: [{ name: "", type: "uint256" }],
    outputs: [
      { name: "player", type: "address" },
      { name: "priceUsdc", type: "uint64" },
      { name: "prizeValueUsdc", type: "uint64" },
      { name: "winChancePpm", type: "uint32" },
      { name: "prizeIndex", type: "uint32" },
      { name: "requestedAt", type: "uint64" },
      { name: "resolvedAt", type: "uint64" },
      { name: "requestId", type: "uint256" },
      { name: "roll", type: "uint256" },
      { name: "status", type: "uint8" },
    ],
  },
  {
    type: "event",
    name: "TicketBought",
    inputs: [
      { name: "ticketId", type: "uint256", indexed: true },
      { name: "player", type: "address", indexed: true },
      { name: "prizeIndex", type: "uint256", indexed: true },
      { name: "prizeTokenId", type: "uint256", indexed: false },
      { name: "priceUsdc", type: "uint64", indexed: false },
      { name: "prizeValueUsdc", type: "uint64", indexed: false },
      { name: "winChancePpm", type: "uint32", indexed: false },
      { name: "requestId", type: "uint256", indexed: false },
      { name: "free", type: "bool", indexed: false },
    ],
  },
] as const;

export const SLABZ_STATUS: SlabzStatus[] = ["none", "pending", "lost", "won", "claimed"];

export function slabzWorkerUrl(): string | null {
  return process.env.NEXT_PUBLIC_WORKER_URL || null;
}

export async function fetchSlabz(workerUrl: string): Promise<SlabzSnapshot | null> {
  try {
    const r = await fetch(`${workerUrl}/slabz`, { cache: "no-store" });
    if (!r.ok) return null;
    return (await r.json()) as SlabzSnapshot;
  } catch {
    return null;
  }
}

export async function fetchSlabzTickets(workerUrl: string, player: string): Promise<SlabzTicket[]> {
  try {
    const r = await fetch(`${workerUrl}/slabz/tickets/${player}`, { cache: "no-store" });
    if (!r.ok) return [];
    return ((await r.json()) as { tickets: SlabzTicket[] }).tickets ?? [];
  } catch {
    return [];
  }
}
