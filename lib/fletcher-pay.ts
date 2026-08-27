// Pay-with-$FLETCHER lane (edge-swap) — sell $FLETCHER for exactly the rip's USDG deposit,
// in the buyer's own wallet, then run the normal USDG rip margin-free.
//
// $FLETCHER's only pool is FLETCHER/VIRTUAL (Virtuals launch pattern), so the sale routes
// FLETCHER -> VIRTUAL -> USDG through TWO V2 pairs on the chain's canonical V2 factory —
// executed by the SAME UniversalRouter + Permit2 the stock lane already uses (the router's
// v2 factory is verified in its bytecode), invisible to the user like any GMGN-style trade.
// Exact-OUTPUT: the swap mints precisely the deposit; price variance lands on the $FLETCHER
// side, capped at 150bps over the fresh quote or the whole swap reverts and nothing moves.
//
// The swap's tx hash is the DISCOUNT PROOF: POST /rip carries payFletcher.swapTxHash and the
// worker verifies on-chain (net FLETCHER sold, net USDG >= deposit, recent, single-use)
// before waiving the pack fee. Quoting is pure getReserves math (2 batched eth_calls on the
// free RPC) — it must mirror the router's own 997/1000 V2 formula or exact-out reverts.

import type { PublicClient, WalletClient } from "viem";
import { encodeAbiParameters } from "viem";
import { UNIVERSAL_ROUTER, USDG } from "./stocks";
import { quoteClient, ensurePermit2 } from "./stock-swap";

// Two V2 hops (FLETCHER->VIRTUAL->USDG) on a thin Virtuals-launch pool: 0.60% in pool fees
// plus price impact and inter-block drift. 300bps caps the input generously; the swap reverts
// (nothing moves) rather than fill worse. The stock lane's 150bps is a single V3 hop and does
// not apply here.
export const FLETCHER_SLIPPAGE_BPS = 300;

export const FLETCHER_TOKEN = "0x5f18b02b8320ef1c5b7d7a5a8bad482a767f4716" as const;
export const VIRTUAL_TOKEN = "0xc6911796042b15d7fa4f6cde69e245ddcd3d9c31" as const;
/** The two canonical V2 pairs the route rides (factory.getPair-verified). */
export const FLETCHER_VIRTUAL_PAIR = "0x3859304dB902E3cc529e4418FE200A22B8De027B" as const;
export const VIRTUAL_USDG_PAIR = "0xee8D21C0E5AAA31269867Db4E3C66a90C3D5951D" as const;

const PAIR_ABI = [
  { type: "function", name: "getReserves", stateMutability: "view", inputs: [],
    outputs: [{ name: "reserve0", type: "uint112" }, { name: "reserve1", type: "uint112" }, { name: "blockTimestampLast", type: "uint32" }] },
] as const;

const ROUTER_ABI = [
  { type: "function", name: "execute", stateMutability: "payable",
    inputs: [{ type: "bytes", name: "commands" }, { type: "bytes[]", name: "inputs" }, { type: "uint256", name: "deadline" }],
    outputs: [] },
] as const;

const ERC20_BAL_ABI = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
] as const;

const V2_SWAP_EXACT_OUT = "0x09"; // UniversalRouter command byte

/** V2 exact-output input math — MUST mirror UniswapV2Library.getAmountIn (997/1000 fee,
 *  +1 wei round-up) or the router computes a bigger required input than we allowed. */
function getAmountIn(amountOut: bigint, reserveIn: bigint, reserveOut: bigint): bigint {
  if (amountOut <= 0n) throw new Error("fletcher quote: zero output");
  if (reserveIn <= 0n || reserveOut <= amountOut) throw new Error("fletcher quote: not enough pool liquidity for this ticket");
  return (reserveIn * amountOut * 1000n) / ((reserveOut - amountOut) * 997n) + 1n;
}

/** In a V2 pair token0 is always the numerically lower address — orient reserves for a hop. */
function oriented(tokenIn: string, tokenOut: string, r0: bigint, r1: bigint): [bigint, bigint] {
  return tokenIn.toLowerCase() < tokenOut.toLowerCase() ? [r0, r1] : [r1, r0];
}

export type FletcherQuote = {
  /** $FLETCHER needed (18-dec wei) to mint exactly `usdgBase` USDG. */
  fletcherBase: bigint;
  usdgBase: bigint;
};

/** How much $FLETCHER mints EXACTLY `usdgBase` USDG through FLETCHER->VIRTUAL->USDG.
 *  Two batched getReserves eth_calls on the free quote RPC. */
export async function quoteFletcherForExactUsdg(usdgBase: bigint, client: PublicClient = quoteClient()): Promise<FletcherQuote> {
  const [flPair, vuPair] = await Promise.all([
    client.readContract({ address: FLETCHER_VIRTUAL_PAIR, abi: PAIR_ABI, functionName: "getReserves" }),
    client.readContract({ address: VIRTUAL_USDG_PAIR, abi: PAIR_ABI, functionName: "getReserves" }),
  ]);
  // Walk the route BACKWARDS from the exact USDG out: VIRTUAL needed, then FLETCHER needed.
  const [vuIn, vuOut] = oriented(VIRTUAL_TOKEN, USDG, vuPair[0], vuPair[1]);
  const virtualNeeded = getAmountIn(usdgBase, vuIn, vuOut);
  const [flIn, flOut] = oriented(FLETCHER_TOKEN, VIRTUAL_TOKEN, flPair[0], flPair[1]);
  const fletcherBase = getAmountIn(virtualNeeded, flIn, flOut);
  return { fletcherBase, usdgBase };
}

/** Sell $FLETCHER for EXACTLY `usdgBase` USDG into the user's wallet. Fresh quote, input
 *  capped at quote*(1+150bps) — the swap reverts (nothing moves) rather than fill worse.
 *  Returns the swap tx hash: it is the rip's discount proof. */
export async function swapFletcherToExactUsdg(
  wallet: WalletClient,
  client: PublicClient,
  usdgBase: bigint,
  owner: `0x${string}`,
  slippageBps: number = FLETCHER_SLIPPAGE_BPS,
): Promise<{ txHash: `0x${string}`; spentMax: bigint }> {
  const q = await quoteFletcherForExactUsdg(usdgBase, client);
  const maxIn = (q.fletcherBase * BigInt(10_000 + slippageBps)) / 10_000n;

  const bal = await client.readContract({ address: FLETCHER_TOKEN, abi: ERC20_BAL_ABI, functionName: "balanceOf", args: [owner] });
  if (bal < maxIn) {
    throw new Error(`not enough $FLETCHER — this pack needs up to ${fmtFletcher(maxIn)} and the wallet holds ${fmtFletcher(bal)}`);
  }

  await ensurePermit2(wallet, client, FLETCHER_TOKEN, owner);

  // V2 exact-out input: (recipient, amountOut, amountInMax, address[] path IN ORDER, payerIsUser)
  const input = encodeAbiParameters(
    [{ type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "address[]" }, { type: "bool" }],
    [owner, usdgBase, maxIn, [FLETCHER_TOKEN, VIRTUAL_TOKEN, USDG], true],
  );
  const txHash = await wallet.writeContract({
    address: UNIVERSAL_ROUTER, abi: ROUTER_ABI, functionName: "execute",
    args: [V2_SWAP_EXACT_OUT, [input], BigInt(Math.floor(Date.now() / 1000) + 300)],
    account: owner, chain: wallet.chain,
  });
  const rc = await client.waitForTransactionReceipt({ hash: txHash });
  if (rc.status !== "success") {
    throw new Error("$FLETCHER swap reverted — no funds moved; try again or pay in USDG");
  }
  return { txHash, spentMax: maxIn };
}

export type FletcherLane = {
  enabled: boolean;
  fletcherToken: `0x${string}` | null;
  priceUsd: number | null;
  priceAgeMs: number | null;
};

/** Lane status from the worker. Null on any failure — callers treat null as "lane hidden". */
export async function fetchFletcherLane(workerUrl: string): Promise<FletcherLane | null> {
  try {
    const r = await fetch(`${workerUrl}/fletcher-lane`, { cache: "no-store" });
    if (!r.ok) return null;
    const lane = (await r.json()) as FletcherLane;
    return typeof lane?.enabled === "boolean" ? lane : null;
  } catch {
    return null;
  }
}

/** "64135.31…e18 wei" -> "64,135 FLETCHER" (whole tokens — sub-token dust is meaningless here). */
export function fmtFletcher(wei: bigint): string {
  return `${Number(wei / 10n ** 18n).toLocaleString("en-US")} FLETCHER`;
}
