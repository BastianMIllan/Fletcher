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

// The two V2 pairs the sale route rides — factory.getPair-canonical, verified on-chain.
// Overridable in case the token's liquidity migrates. Lowercased for log comparison.
export const FLETCHER_VIRTUAL_PAIR = (process.env.FL_FV_PAIR || "0x3859304dB902E3cc529e4418FE200A22B8De027B").toLowerCase();
export const VIRTUAL_USDG_PAIR = (process.env.FL_VU_PAIR || "0xee8D21C0E5AAA31269867Db4E3C66a90C3D5951D").toLowerCase();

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

/** Judge a swap receipt as proof that `user` funded a `minUsdgOut` deposit by SELLING
 *  $FLETCHER through the canonical route. Returns null when the proof holds, else a
 *  human-readable rejection.
 *
 *  ROUTE-BOUND, not merely net-delta (the fix for the decoupling bypass): a proof passes
 *  only if the deposit-worth USDG the user received is provably the OUTPUT of selling
 *  $FLETCHER — traced through the pool transfers user→FLETCHER→FV pair→VIRTUAL→VU pair→
 *  USDG→user. It is NOT enough to shed dust $FLETCHER and fund the USDG leg from some other
 *  asset: every VIRTUAL that entered the VU pair must have come FROM the FV pair, so the
 *  USDG output is backed solely by the user's $FLETCHER sale (magnitude enforced by the
 *  pools' constant-product math). */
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
  const virtual = VIRTUAL_TOKEN.toLowerCase();
  const fv = FLETCHER_VIRTUAL_PAIR;
  const vu = VIRTUAL_USDG_PAIR;

  let flUserToFv = 0n; //  $FLETCHER: user -> FV pair (the sale INPUT)
  let usdgVuToUser = 0n; // USDG:   VU pair -> user (the sale OUTPUT)
  let usdgUserOut = 0n; //  USDG:   user -> anywhere (must net out of the credit)
  let virtToVu = 0n; //     VIRTUAL: any -> VU pair (all USDG-side liquidity input)
  let virtFvToVu = 0n; //   VIRTUAL: FV pair -> VU pair (the connecting hop)

  for (const l of r.logs) {
    if (l.topics[0] !== TRANSFER_TOPIC || l.topics.length < 3) continue;
    const token = l.address.toLowerCase();
    let value: bigint;
    try {
      value = BigInt(l.data === "0x" || !l.data ? 0 : l.data);
    } catch {
      continue;
    }
    const from = topicAddr(l.topics[1]);
    const to = topicAddr(l.topics[2]);
    if (token === fletcher && from === user && to === fv) flUserToFv += value;
    else if (token === usdg && from === vu && to === user) usdgVuToUser += value;
    else if (token === usdg && from === user) usdgUserOut += value;
    else if (token === virtual && to === vu) {
      virtToVu += value;
      if (from === fv) virtFvToVu += value;
    }
  }
  if (flUserToFv <= 0n) return "swap did not sell $FLETCHER into the FLETCHER pool";
  if (usdgVuToUser - usdgUserOut < opts.minUsdgOut) {
    return "the $FLETCHER sale produced less USDG than this rip's deposit — sell at least the deposit amount of $FLETCHER";
  }
  // Every VIRTUAL that fed the USDG pool must have come from the FLETCHER pool, so the USDG
  // the user received is backed by the $FLETCHER they sold and nothing else. A tx that funds
  // the USDG leg with foreign VIRTUAL (or a different asset entirely) fails here.
  if (virtToVu <= 0n || virtToVu !== virtFvToVu) {
    return "the USDG must come from selling $FLETCHER through the FLETCHER -> VIRTUAL -> USDG route";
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

/** Which saga (if any) already owns `swapTxHash`. For a fast, non-authoritative POST-time
 *  reject — the authoritative single-use claim happens at deposit confirmation via markSwapUsed. */
export function swapOwner(swapTxHash: string): string | undefined {
  return loadUsed()[swapTxHash.toLowerCase()];
}

/** Claim `swapTxHash` for `sagaId`. True on first claim (or an idempotent re-claim by the
 *  SAME saga — a re-delivered deposit event); false once another saga owns it. Called at
 *  DEPOSIT CONFIRMATION, never at the unauthenticated POST (or an attacker could burn a
 *  victim's swap by pre-claiming it without ever funding). The persist is fail-CLOSED: a
 *  write error rolls back the in-memory claim and refuses, so the single-use guarantee can't
 *  silently break across a restart. */
export function markSwapUsed(swapTxHash: string, sagaId: string): boolean {
  const m = loadUsed();
  const key = swapTxHash.toLowerCase();
  const owner = m[key];
  if (owner !== undefined) return owner === sagaId; // already claimed: only the SAME saga passes
  m[key] = sagaId;
  try {
    mkdirSync(dirname(USED_FILE), { recursive: true });
    const tmp = `${USED_FILE}.tmp`;
    writeFileSync(tmp, JSON.stringify(m));
    renameSync(tmp, USED_FILE);
  } catch {
    delete m[key]; // roll back — refuse the claim rather than grant an unpersisted one
    return false;
  }
  return true;
}

/** Test hook. */
export function __resetSwapRegistryForTest(): void {
  used = {};
}
