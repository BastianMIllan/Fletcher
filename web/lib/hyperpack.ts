// HYPER PACK frontend glue: the worker's /hyperpack snapshot + the two on-chain calls the
// user makes from their own wallet (approve USDC, enter a tier). The game state lives on
// Robinhood Chain (HyperPack.sol); the worker serves a cached read model + fulfills wins as real pack
// rips — see wrapper/src/hyperpack.ts.

export type HyperStatus = "none" | "pending" | "lost" | "won" | "collected" | "cashed_out";

export type HyperTier = {
  id: number;
  entryCostUsdc: string; // 6-decimal base units as strings
  packCostUsdc: string;
  winChancePpm: number;
  maxEntriesPerWalletDay: number;
  paused: boolean;
  open: boolean;
  closedReason: string | null;
  machineSlug: string;
};

export type HyperEntry = {
  id: number;
  player: string;
  tierId: number;
  entryCostUsdc: string;
  packCostUsdc: string;
  winChancePpm: number;
  requestedAt: number;
  resolvedAt: number;
  roll: number;
  status: HyperStatus;
};

export type HyperSnapshot = {
  gameAddress: `0x${string}`;
  pool: { balanceUsdc: string; lockedUsdc: string; freeUsdc: string };
  tiers: HyperTier[];
  recentWins: HyperEntry[];
};

export const HYPERPACK_ABI = [
  { type: "function", name: "enter", stateMutability: "nonpayable", inputs: [{ name: "tierId", type: "uint8" }], outputs: [{ type: "uint256" }] },
  {
    type: "function",
    name: "entries",
    stateMutability: "view",
    inputs: [{ name: "", type: "uint256" }],
    outputs: [
      { name: "player", type: "address" },
      { name: "tierId", type: "uint8" },
      { name: "entryCostUsdc", type: "uint64" },
      { name: "packCostUsdc", type: "uint64" },
      { name: "winChancePpm", type: "uint32" },
      { name: "requestedAt", type: "uint64" },
      { name: "resolvedAt", type: "uint64" },
      { name: "requestId", type: "uint256" },
      { name: "roll", type: "uint256" },
      { name: "status", type: "uint8" },
    ],
  },
  {
    type: "event",
    name: "EntryPlaced",
    inputs: [
      { name: "entryId", type: "uint256", indexed: true },
      { name: "tierId", type: "uint8", indexed: true },
      { name: "player", type: "address", indexed: true },
      { name: "entryCostUsdc", type: "uint64", indexed: false },
      { name: "packCostUsdc", type: "uint64", indexed: false },
      { name: "winChancePpm", type: "uint32", indexed: false },
      { name: "requestId", type: "uint256", indexed: false },
      { name: "free", type: "bool", indexed: false },
    ],
  },
] as const;

export const USDC_ABI = [
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "spender", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ type: "uint256" }] },
] as const;

export const HYPER_STATUS: HyperStatus[] = ["none", "pending", "lost", "won", "collected", "cashed_out"];

export function hyperWorkerUrl(): string | null {
  return process.env.NEXT_PUBLIC_WORKER_URL || null;
}

export function usdcAddress(): `0x${string}` {
  return (process.env.NEXT_PUBLIC_USDC_ADDRESS || "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913") as `0x${string}`;
}

export async function fetchHyper(workerUrl: string): Promise<HyperSnapshot | null> {
  try {
    const r = await fetch(`${workerUrl}/hyperpack`, { cache: "no-store" });
    if (!r.ok) return null;
    return (await r.json()) as HyperSnapshot;
  } catch {
    return null;
  }
}

export async function fetchHyperEntries(workerUrl: string, player: string): Promise<HyperEntry[]> {
  try {
    const r = await fetch(`${workerUrl}/hyperpack/entries/${player}`, { cache: "no-store" });
    if (!r.ok) return [];
    return ((await r.json()) as { entries: HyperEntry[] }).entries ?? [];
  } catch {
    return [];
  }
}

/** "$5" from 6-decimal base units (whole dollars — every tier price is whole). */
export function usdcWhole(baseUnits: string): string {
  return `$${(Number(BigInt(baseUnits)) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
}

/** 160000 ppm -> "16%". */
export function winPct(ppm: number): string {
  const pct = ppm / 10_000;
  return `${Number.isInteger(pct) ? pct : pct.toFixed(1)}%`;
}

/** 160000 ppm -> "1 in 6.3". */
export function oddsIn(ppm: number): string {
  if (ppm <= 0) return "—";
  const n = 1_000_000 / ppm;
  return `1 in ${n >= 10 ? Math.round(n) : n.toFixed(1)}`;
}

export const shortAddr = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
