// Pay-with-$FLETCHER lane (edge-swap design) — the discount rail for rips funded by selling
// $FLETCHER.
//
// THE DEAL: a buyer who funds their rip by selling $FLETCHER skips the pack margin — they
// deposit only gachaCost (CC base + bridge buffer) in USDG. The sale happens in THEIR wallet
// (UniversalRouter, FLETCHER -> VIRTUAL -> USDG, same router the stock lane uses), so the
// deposit that reaches the Intake is byte-identical USDG and the whole saga rail — sweep,
// bridge, refunds — is untouched. The treasury fronts nothing and holds nothing.
//
// WHAT THIS MODULE GUARDS: the margin waiver. A rip claiming the discount must PROVE the
// funding sale with its swap transaction hash. The proof is judged on NET wallet deltas in
// that tx — net $FLETCHER OUT of the buyer's wallet > 0 AND net USDG INTO it >= the deposit —
// which only a genuine sale of >= deposit-worth of $FLETCHER can satisfy (a same-tx round
// trip nets ~zero on both counts and fails). Each swap tx is single-use and must be recent.
//
// $FLETCHER's volatility is the BUYER's exposure here, priced by the DEX at execution like
// any market sell — the house takes no price risk, so no quotes/TTLs/haircuts/caps exist.

import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve, dirname } from "node:path";

export const FLETCHER_TOKEN_DEFAULT = "0x5f18b02b8320ef1c5b7d7a5a8bad482a767f4716";
export const VIRTUAL_TOKEN = "0xc6911796042b15d7fa4f6cde69e245ddcd3d9c31";
export const fletcherTokenAddr = (): string => process.env.FLETCHER_TOKEN || FLETCHER_TOKEN_DEFAULT;

/** Lane switch: FLETCHER_LANE=1 shows the option and accepts proofs; anything else = dark. */
export const fletcherLaneOn = (): boolean => process.env.FLETCHER_LANE === "1";

/** Swap proofs older than this are rejected (stale price no longer funds THIS rip). */
export const flSwapMaxAgeMs = (): number => {
  const v = Number(process.env.FL_SWAP_MAX_AGE_MS);
  return Number.isFinite(v) && v > 0 ? v : 900_000; // 15 min
};

// ---------------------------------------------------------------------------
// Display price — DexScreener, most-liquid pair where $FLETCHER is base (the giveaway /
// stake-raffle pattern), 30s cache. DISPLAY ONLY: the swap itself is priced by the DEX pools
// at execution, so a stale read here can mislabel a button but can never mis-price money.

let priceCache: { px: number; at: number } | null = null;

export async function fletcherPriceUsd(): Promise<{ px: number; at: number } | null> {
  const now = Date.now();
  if (priceCache && now - priceCache.at < 30_000) return priceCache;
  const token = fletcherTokenAddr();
  const pickFrom = (pairs: unknown): number | null => {
    if (!Array.isArray(pairs)) return null;
    const mine = (pairs as { baseToken?: { address?: string }; priceUsd?: unknown; liquidity?: { usd?: unknown } }[])
      .filter((p) => String(p?.baseToken?.address ?? "").toLowerCase() === token.toLowerCase() && Number(p?.priceUsd) > 0)
      .sort((a, b) => Number(b?.liquidity?.usd ?? 0) - Number(a?.liquidity?.usd ?? 0));
    const px = Number(mine[0]?.priceUsd);
    return Number.isFinite(px) && px > 0 ? px : null;
  };
  try {
    const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${token}`, { headers: { accept: "application/json" } });
    if (r.ok) {
      const px = pickFrom(((await r.json()) as { pairs?: unknown }).pairs);
      if (px) {
        priceCache = { px, at: now };
        return priceCache;
      }
    }
  } catch {
    /* display-only — a dead feed serves the stale cache below or null */
  }
  return priceCache; // possibly stale, possibly null — callers surface priceAgeMs
}

// ---------------------------------------------------------------------------
// Swap-proof verification (pure core + provider wrapper)

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

export type SwapProofReceipt = {
  status: number | bigint | null; // 1 = success
  from: string; // tx sender
  logs: readonly { address: string; topics: readonly string[]; data: string }[];
  /** block timestamp, MILLISECONDS (caller converts from the chain's seconds). */
  blockTimestampMs: number;
};

const topicAddr = (t: string | undefined): string => "0x" + String(t ?? "").slice(-40).toLowerCase();

/** Judge a swap receipt as proof that `user` funded a `minUsdgOut` deposit by selling
 *  $FLETCHER. Returns null when the proof holds, else a human-readable rejection.
 *  NET deltas, not individual transfers: self-transfers and same-tx round trips cancel out,
 *  so only a genuine sale of >= minUsdgOut-worth of $FLETCHER passes. */
export function checkSwapProof(
  r: SwapProofReceipt,
  opts: { user: string; usdg: string; fletcher: string; minUsdgOut: bigint; now?: number }
): string | null {
  const now = opts.now ?? Date.now();
  if (Number(r.status) !== 1) return "swap transaction reverted";
  const user = opts.user.toLowerCase();
  if (r.from.toLowerCase() !== user) return "swap was not sent by the ripping wallet";
  if (now - r.blockTimestampMs > flSwapMaxAgeMs()) return "swap is too old — sell and rip in the same session";
  if (r.blockTimestampMs - now > 120_000) return "swap timestamp is in the future"; // absurd clock/receipt

  const usdg = opts.usdg.toLowerCase();
  const fletcher = opts.fletcher.toLowerCase();
  let usdgIn = 0n, usdgOut = 0n, flIn = 0n, flOut = 0n;
  for (const l of r.logs) {
    const token = l.address.toLowerCase();
    if ((token !== usdg && token !== fletcher) || l.topics[0] !== TRANSFER_TOPIC || l.topics.length < 3) continue;
    let value: bigint;
    try {
      value = BigInt(l.data === "0x" || !l.data ? 0 : l.data);
    } catch {
      continue;
    }
    const from = topicAddr(l.topics[1]);
    const to = topicAddr(l.topics[2]);
    if (token === usdg) {
      if (to === user) usdgIn += value;
      if (from === user) usdgOut += value;
    } else {
      if (to === user) flIn += value;
      if (from === user) flOut += value;
    }
  }
  if (flOut <= flIn) return "swap did not sell $FLETCHER from the ripping wallet";
  if (usdgIn - usdgOut < opts.minUsdgOut) {
    return "swap produced less USDG than this rip's deposit — sell at least the deposit amount";
  }
  return null;
}

/** Fetch + judge a swap proof from the chain. Provider is the worker's ethers provider. */
export async function verifyFletcherSwap(
  provider: { getTransactionReceipt(h: string): Promise<{ status: number | null; from: string; blockNumber: number; logs: readonly { address: string; topics: readonly string[]; data: string }[] } | null>; getBlock(n: number): Promise<{ timestamp: number } | null> },
  usdg: string,
  swapTxHash: string,
  user: string,
  minUsdgOut: bigint
): Promise<string | null> {
  let receipt;
  try {
    receipt = await provider.getTransactionReceipt(swapTxHash);
  } catch {
    return "could not read the swap transaction — try again in a few seconds";
  }
  if (!receipt) return "swap transaction not found on-chain yet — wait for it to confirm and retry";
  let block;
  try {
    block = await provider.getBlock(receipt.blockNumber);
  } catch {
    block = null;
  }
  if (!block) return "could not read the swap's block — try again in a few seconds";
  return checkSwapProof(
    { status: receipt.status, from: receipt.from, logs: receipt.logs, blockTimestampMs: Number(block.timestamp) * 1000 },
    { user, usdg, fletcher: fletcherTokenAddr(), minUsdgOut }
  );
}

// ---------------------------------------------------------------------------
// Single-use swap registry — one swap tx funds ONE rip, ever. File-backed (atomic
// tmp+rename); the check-and-mark is one synchronous step, so two concurrent /rip posts
// racing the same swap tx cannot both claim it.

const DATA_DIR = resolve(process.env.DATA_DIR || join(__dirname, "..", ".saga-state"));
const USED_FILE = join(DATA_DIR, "fletcher-swaps-used.json");

let used: Record<string, string> | null = null; // swapTxHash -> sagaId
function loadUsed(): Record<string, string> {
  if (used) return used;
  try {
    used = existsSync(USED_FILE) ? (JSON.parse(readFileSync(USED_FILE, "utf8")) as Record<string, string>) : {};
  } catch {
    // Unreadable registry: fail CLOSED for the discount (worst case a legit user re-swaps),
    // never open (which would let one swap fund unlimited margin-free rips).
    used = null;
    throw new Error("fletcher swap registry unreadable — lane refuses discounts until it is fixed");
  }
  return used;
}

/** Claim `swapTxHash` for `sagaId`. True on first claim (or an idempotent re-claim by the
 *  SAME saga — a client retrying a timed-out POST); false once another saga owns it. */
export function markSwapUsed(swapTxHash: string, sagaId: string): boolean {
  const m = loadUsed();
  const key = swapTxHash.toLowerCase();
  const owner = m[key];
  if (owner !== undefined && owner !== sagaId) return false;
  m[key] = sagaId;
  try {
    mkdirSync(dirname(USED_FILE), { recursive: true });
    const tmp = `${USED_FILE}.tmp`;
    writeFileSync(tmp, JSON.stringify(m));
    renameSync(tmp, USED_FILE);
  } catch {
    /* in-memory claim already made — a crash before flush costs at most one re-verified swap */
  }
  return true;
}

/** Test hook. */
export function __resetSwapRegistryForTest(): void {
  used = {};
}
