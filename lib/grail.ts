// Grail Break frontend glue: the worker's /grail snapshot + the two on-chain calls the
// user makes from their own wallet (approve $SCALPERS, hit the glass / claim the prize).
// The game state itself lives on Robinhood Chain (GrailBreak.sol); the worker just serves a cached
// read model — see wrapper/src/grail.ts.

export type GrailGame = {
  id: number;
  state: "none" | "active" | "broken" | "cancelled" | "unknown";
  paused: boolean;
  prizeTokenId: string;
  hitCostTokens: string; // wei-string (18 decimals)
  totalTokensBurned: string;
  breakChancePpm: number;
  maxHits: number;
  totalHits: number;
  maxHitsPerWallet: number;
  winner: string | null;
  prizeClaimed: boolean;
  pendingHit: { hitter: string; hitIndex: number } | null;
  recentHitters: string[];
};

export type GrailSnapshot = {
  gameAddress: `0x${string}`;
  tokenAddress: `0x${string}` | null;
  game: GrailGame | null;
};

export const GRAIL_GAME_ABI = [
  { type: "function", name: "hit", stateMutability: "nonpayable", inputs: [{ name: "gameId", type: "uint256" }], outputs: [] },
  { type: "function", name: "claimPrize", stateMutability: "nonpayable", inputs: [{ name: "gameId", type: "uint256" }], outputs: [] },
] as const;

export const SCALPERS_TOKEN_ABI = [
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "spender", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ type: "uint256" }] },
] as const;

export function grailWorkerUrl(): string | null {
  return process.env.NEXT_PUBLIC_WORKER_URL || null;
}

/** Latest round (or null when the worker has no game configured yet). */
export async function fetchGrail(workerUrl: string): Promise<GrailSnapshot | null> {
  try {
    const r = await fetch(`${workerUrl}/grail`, { cache: "no-store" });
    if (!r.ok) return null;
    return (await r.json()) as GrailSnapshot;
  } catch {
    return null;
  }
}

export type PrizeMeta = {
  name?: string;
  image?: string;
  back?: string; // card-back photo (served by the worker when the saga recorded one)
  attributes?: { trait_type: string; value: string | number }[];
};

/** Mirror metadata (name/image/traits of the real vaulted card) from the worker's /meta route. */
export async function fetchPrizeMeta(workerUrl: string, tokenId: string): Promise<PrizeMeta | null> {
  try {
    const r = await fetch(`${workerUrl}/meta/${encodeURIComponent(tokenId)}`, { cache: "force-cache" });
    if (!r.ok) return null;
    return (await r.json()) as PrizeMeta;
  } catch {
    return null;
  }
}

/** Pull a display trait out of the meta attributes by fuzzy name ("grade", "year", …). */
export function metaTrait(meta: PrizeMeta | null, re: RegExp): string | null {
  const hit = meta?.attributes?.find((a) => re.test(a.trait_type));
  return hit ? String(hit.value) : null;
}

/** "12,500" from an 18-decimal wei string — whole tokens, grouped. */
export function formatTokens(wei: string): string {
  const whole = BigInt(wei) / 10n ** 18n;
  return whole.toLocaleString("en-US");
}

/** 2000 ppm -> "1 in 500". */
export function oddsLabel(ppm: number): string {
  if (ppm <= 0) return "fallback raffle only";
  return `1 in ${Math.round(1_000_000 / ppm).toLocaleString("en-US")}`;
}

export const shortAddr = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
