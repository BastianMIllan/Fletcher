// Grail Break read model — a thin on-chain reader the worker host serves at GET /grail.
// The game itself is fully on-chain (GrailBreak.sol); the frontend COULD read it with a
// public RPC, but routing through the worker keeps one RPC config, one cache, and lets the
// UI hydrate with a single fetch (game + pending + recent hit history).
//
// Pure reads, no signer, no saga state. Snapshots are cached briefly so a busy round
// doesn't fan out RPC calls per page view.

import { Contract, type JsonRpcProvider } from "ethers";

const GRAIL_ABI = [
  "function nextGameId() view returns (uint256)",
  "function games(uint256) view returns (uint256 prizeTokenId, uint256 hitCostTokens, uint256 totalTokensBurned, uint32 breakChancePpm, uint32 maxHits, uint32 totalHits, uint32 maxHitsPerWallet, address winner, uint8 state, bool paused, bool prizeClaimed)",
  "function pending(uint256) view returns (uint256 requestId, address hitter, uint32 hitIndex, uint64 requestedAt)",
  "function hittersSlice(uint256 gameId, uint256 start, uint256 count) view returns (address[])",
] as const;

const STATES = ["none", "active", "broken", "cancelled"] as const;
const ZERO = "0x0000000000000000000000000000000000000000";
const RECENT_HITS = 25;

export type GrailGame = {
  id: number;
  state: (typeof STATES)[number] | "unknown";
  paused: boolean;
  prizeTokenId: string;
  hitCostTokens: string; //   wei-string; the UI formats with the token's 18 decimals
  totalTokensBurned: string;
  breakChancePpm: number;
  maxHits: number;
  totalHits: number;
  maxHitsPerWallet: number;
  winner: string | null;
  prizeClaimed: boolean;
  pendingHit: { hitter: string; hitIndex: number } | null;
  recentHitters: string[]; // newest last, at most RECENT_HITS
};

export type GrailSnapshot = {
  gameAddress: string;
  tokenAddress: string | null;
  game: GrailGame | null; // the latest round, or null before the first one
};

export type GrailProvider = {
  snapshot: (gameId?: number) => Promise<GrailSnapshot>;
  /** Lifetime Grail Break hits per wallet (keys lowercased), across ALL rounds — the game
   *  half of the points leaderboard. Hits are append-only on-chain, so caching hard is safe. */
  hitCounts: () => Promise<Record<string, number>>;
};

export function grailReader(
  provider: JsonRpcProvider,
  gameAddress: string,
  tokenAddress?: string,
  cacheMs = 5_000
): GrailProvider {
  const game = new Contract(gameAddress, GRAIL_ABI, provider);
  // getFunction() instead of the dynamic proxy props — strict TS can't see those.
  const fNextGameId = game.getFunction("nextGameId");
  const fGames = game.getFunction("games");
  const fPending = game.getFunction("pending");
  const fHitters = game.getFunction("hittersSlice");
  const cache = new Map<number, { at: number; snap: GrailSnapshot }>(); // 0 = "latest"

  async function read(gameId?: number): Promise<GrailSnapshot> {
    let id = gameId ?? 0;
    if (id === 0) {
      const next = (await fNextGameId()) as bigint;
      id = Number(next) - 1; // latest round
    }
    const base: GrailSnapshot = { gameAddress, tokenAddress: tokenAddress ?? null, game: null };
    if (id < 1) return base;

    const [g, p] = await Promise.all([fGames(id), fPending(id)]);
    const totalHits = Number(g.totalHits);
    const recent = totalHits
      ? ((await fHitters(id, Math.max(0, totalHits - RECENT_HITS), RECENT_HITS)) as string[])
      : [];

    base.game = {
      id,
      state: STATES[Number(g.state)] ?? "unknown",
      paused: Boolean(g.paused),
      prizeTokenId: String(g.prizeTokenId),
      hitCostTokens: String(g.hitCostTokens),
      totalTokensBurned: String(g.totalTokensBurned),
      breakChancePpm: Number(g.breakChancePpm),
      maxHits: Number(g.maxHits),
      totalHits,
      maxHitsPerWallet: Number(g.maxHitsPerWallet),
      winner: g.winner === ZERO ? null : (g.winner as string),
      prizeClaimed: Boolean(g.prizeClaimed),
      pendingHit: p.hitter === ZERO ? null : { hitter: p.hitter as string, hitIndex: Number(p.hitIndex) },
      recentHitters: [...recent],
    };
    return base;
  }

  // hitCounts is a full-history scan (every round, every hitter) — cache it much longer
  // than snapshots; the leaderboard tolerates a minute of lag, the RPC doesn't tolerate
  // a paged scan per page view.
  const HITTERS_PAGE = 500;
  let hitCache: { at: number; counts: Record<string, number> } | null = null;

  return {
    async snapshot(gameId?: number): Promise<GrailSnapshot> {
      const key = gameId ?? 0;
      const hit = cache.get(key);
      if (hit && Date.now() - hit.at < cacheMs) return hit.snap;
      const snap = await read(gameId);
      cache.set(key, { at: Date.now(), snap });
      return snap;
    },

    async hitCounts(): Promise<Record<string, number>> {
      if (hitCache && Date.now() - hitCache.at < 60_000) return hitCache.counts;
      const counts: Record<string, number> = {};
      const next = Number((await fNextGameId()) as bigint);
      for (let id = 1; id < next; id++) {
        const g = await fGames(id);
        const total = Number(g.totalHits);
        for (let start = 0; start < total; start += HITTERS_PAGE) {
          const slice = (await fHitters(id, start, Math.min(HITTERS_PAGE, total - start))) as string[];
          for (const h of slice) {
            const who = h.toLowerCase();
            counts[who] = (counts[who] ?? 0) + 1;
          }
        }
      }
      hitCache = { at: Date.now(), counts };
      return counts;
    },
  };
}
