// ============================================================
// STOCK <-> USDG swaps at the edge of the rip/sell flows.
//
// Quoting: QuoterV2.quoteExactOutputSingle / quoteExactInputSingle via eth_call
// (simulateContract) — one RPC round-trip, no gas, fresh every call.
// Execution: UniversalRouter V3_SWAP_EXACT_OUT / V3_SWAP_EXACT_IN, paying through
// Permit2 (two one-time approvals per token, then every swap is a single tx —
// the same "approve once" UX the USDG -> Intake path already uses).
// ============================================================

import type { PublicClient, WalletClient } from "viem";
import { createPublicClient, encodeAbiParameters, encodePacked, http, maxUint256 } from "viem";
import { robinhoodChain } from "./chain";
import {
  DEFAULT_MAX_SLIPPAGE_BPS,
  PERMIT2,
  QUOTER_V2,
  UNIVERSAL_ROUTER,
  USDG,
  type StockToken,
} from "./stocks";

// ---- minimal ABIs ----
const QUOTER_ABI = [
  {
    type: "function", name: "quoteExactOutputSingle", stateMutability: "nonpayable",
    inputs: [{ type: "tuple", name: "params", components: [
      { name: "tokenIn", type: "address" }, { name: "tokenOut", type: "address" },
      { name: "amount", type: "uint256" }, { name: "fee", type: "uint24" },
      { name: "sqrtPriceLimitX96", type: "uint160" } ] }],
    outputs: [
      { name: "amountIn", type: "uint256" }, { name: "sqrtPriceX96After", type: "uint160" },
      { name: "initializedTicksCrossed", type: "uint32" }, { name: "gasEstimate", type: "uint256" } ],
  },
  { // MULTI-HOP exact-output: path is REVERSED (tokenOut, fee, mid, fee, tokenIn)
    type: "function", name: "quoteExactOutput", stateMutability: "nonpayable",
    inputs: [{ name: "path", type: "bytes" }, { name: "amountOut", type: "uint256" }],
    outputs: [
      { name: "amountIn", type: "uint256" }, { name: "sqrtPriceX96AfterList", type: "uint160[]" },
      { name: "initializedTicksCrossedList", type: "uint32[]" }, { name: "gasEstimate", type: "uint256" } ],
  },
  {
    type: "function", name: "quoteExactInputSingle", stateMutability: "nonpayable",
    inputs: [{ type: "tuple", name: "params", components: [
      { name: "tokenIn", type: "address" }, { name: "tokenOut", type: "address" },
      { name: "amountIn", type: "uint256" }, { name: "fee", type: "uint24" },
      { name: "sqrtPriceLimitX96", type: "uint160" } ] }],
    outputs: [
      { name: "amountOut", type: "uint256" }, { name: "sqrtPriceX96After", type: "uint160" },
      { name: "initializedTicksCrossed", type: "uint32" }, { name: "gasEstimate", type: "uint256" } ],
  },
  { // MULTI-HOP exact-input: path is FORWARD (tokenIn, fee, mid, fee, tokenOut)
    type: "function", name: "quoteExactInput", stateMutability: "nonpayable",
    inputs: [{ name: "path", type: "bytes" }, { name: "amountIn", type: "uint256" }],
    outputs: [
      { name: "amountOut", type: "uint256" }, { name: "sqrtPriceX96AfterList", type: "uint160[]" },
      { name: "initializedTicksCrossedList", type: "uint32[]" }, { name: "gasEstimate", type: "uint256" } ],
  },
] as const;

const ERC20_ABI = [
  { type: "function", name: "allowance", stateMutability: "view",
    inputs: [{ type: "address" }, { type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable",
    inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "balanceOf", stateMutability: "view",
    inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
] as const;

const PERMIT2_ABI = [
  { type: "function", name: "allowance", stateMutability: "view",
    inputs: [{ type: "address" }, { type: "address" }, { type: "address" }],
    outputs: [{ name: "amount", type: "uint160" }, { name: "expiration", type: "uint48" }, { name: "nonce", type: "uint48" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable",
    inputs: [{ type: "address", name: "token" }, { type: "address", name: "spender" },
             { type: "uint160", name: "amount" }, { type: "uint48", name: "expiration" }],
    outputs: [] },
] as const;

const ROUTER_ABI = [
  { type: "function", name: "execute", stateMutability: "payable",
    inputs: [{ type: "bytes", name: "commands" }, { type: "bytes[]", name: "inputs" }, { type: "uint256", name: "deadline" }],
    outputs: [] },
] as const;

// FREE quote RPC. Every price read (5 tokens x every 20s) goes here, NOT through
// wagmi's transport which in production is a metered Alchemy/QuickNode endpoint.
// A single eth_call per quote against the chain's own public node costs nothing.
// Prefer the key-gated endpoint when one is configured — the public RPC rate-limits and
// drops connections under load. Falls back to public so nothing breaks without the env.
const RPC_URL = process.env.NEXT_PUBLIC_ROBINHOOD_RPC || "https://rpc.mainnet.chain.robinhood.com";
let _quoteClient: PublicClient | null = null;
export function quoteClient(): PublicClient {
  if (!_quoteClient) {
    _quoteClient = createPublicClient({ chain: robinhoodChain, transport: http(RPC_URL, { batch: true }) }) as PublicClient;
  }
  return _quoteClient;
}

// UniversalRouter command bytes
const V3_SWAP_EXACT_IN = "0x00";
const V3_SWAP_EXACT_OUT = "0x01";

const MAX_UINT160 = (1n << 160n) - 1n;
const MAX_UINT48 = (1n << 48n) - 1n;

export type StockQuote = {
  /** stock needed (buy) or stock received (sell), in the stock's base units */
  stockBase: bigint;
  /** the USDG side, base units (6dp) */
  usdgBase: bigint;
  feeTier: number;
  ticksCrossed: number;
};

/** The exact-OUTPUT v3 path for a token->USDG swap, encoded REVERSED (tokenOut..tokenIn).
 *  Single hop: [USDG, fee, token]. Multi-hop (stock.route): [USDG, feeOut, mid, feeIn, token]. */
export function usdgOutPath(stock: StockToken): `0x${string}` {
  return stock.route
    ? encodePacked(
        ["address", "uint24", "address", "uint24", "address"],
        [USDG, stock.route.feeOut, stock.route.mid, stock.route.feeIn, stock.address],
      )
    : encodePacked(["address", "uint24", "address"], [USDG, stock.fee, stock.address]);
}

/** BUY-side quote: how much `stock` mints EXACTLY `usdgBase` USDG. One eth_call. Routes
 *  through the multi-hop path when the token has no deep direct USDG pool. */
export async function quoteStockForExactUsdg(
  stock: StockToken, usdgBase: bigint, client: PublicClient = quoteClient(),
): Promise<StockQuote> {
  if (stock.route) {
    const { result } = await client.simulateContract({
      address: QUOTER_V2, abi: QUOTER_ABI, functionName: "quoteExactOutput",
      args: [usdgOutPath(stock), usdgBase],
    });
    return { stockBase: result[0], usdgBase, feeTier: stock.route.feeIn, ticksCrossed: 0 };
  }
  const { result } = await client.simulateContract({
    address: QUOTER_V2, abi: QUOTER_ABI, functionName: "quoteExactOutputSingle",
    args: [{ tokenIn: stock.address, tokenOut: USDG, amount: usdgBase, fee: stock.fee, sqrtPriceLimitX96: 0n }],
  });
  return { stockBase: result[0], usdgBase, feeTier: stock.fee, ticksCrossed: result[2] };
}

/** The exact-INPUT v3 path for a USDG->token swap, FORWARD (tokenIn..tokenOut).
 *  Single hop: [USDG, fee, token]. Multi-hop: [USDG, feeOut, mid, feeIn, token]. */
export function usdgInPath(stock: StockToken): `0x${string}` {
  return stock.route
    ? encodePacked(
        ["address", "uint24", "address", "uint24", "address"],
        [USDG, stock.route.feeOut, stock.route.mid, stock.route.feeIn, stock.address],
      )
    : encodePacked(["address", "uint24", "address"], [USDG, stock.fee, stock.address]);
}

/** SELL-side quote: how much `stock` `usdgBase` USDG buys. One eth_call. */
export async function quoteUsdgToStock(
  stock: StockToken, usdgBase: bigint, client: PublicClient = quoteClient(),
): Promise<StockQuote> {
  if (stock.route) {
    const { result } = await client.simulateContract({
      address: QUOTER_V2, abi: QUOTER_ABI, functionName: "quoteExactInput",
      args: [usdgInPath(stock), usdgBase],
    });
    return { stockBase: result[0], usdgBase, feeTier: stock.route.feeIn, ticksCrossed: 0 };
  }
  const { result } = await client.simulateContract({
    address: QUOTER_V2, abi: QUOTER_ABI, functionName: "quoteExactInputSingle",
    args: [{ tokenIn: USDG, tokenOut: stock.address, amountIn: usdgBase, fee: stock.fee, sqrtPriceLimitX96: 0n }],
  });
  return { stockBase: result[0], usdgBase, feeTier: stock.fee, ticksCrossed: result[2] };
}

/** The two one-time approvals Permit2 routing needs for `token`:
 *  ERC20.approve(token -> Permit2, max) and Permit2.approve(token -> router, max).
 *  Skips whatever is already in place; returns the tx hashes it sent.
 *  (Exported for the $FLETCHER pay lane, which swaps through the same router.) */
export async function ensurePermit2(
  wallet: WalletClient, client: PublicClient, token: `0x${string}`, owner: `0x${string}`,
): Promise<`0x${string}`[]> {
  const sent: `0x${string}`[] = [];
  const erc = await client.readContract({ address: token, abi: ERC20_ABI, functionName: "allowance", args: [owner, PERMIT2] });
  if (erc < maxUint256 / 2n) {
    const h = await wallet.writeContract({
      address: token, abi: ERC20_ABI, functionName: "approve", args: [PERMIT2, maxUint256],
      account: owner, chain: wallet.chain,
    });
    await client.waitForTransactionReceipt({ hash: h });
    sent.push(h);
  }
  const [amt] = await client.readContract({ address: PERMIT2, abi: PERMIT2_ABI, functionName: "allowance", args: [owner, token, UNIVERSAL_ROUTER] });
  if (amt < MAX_UINT160 / 2n) {
    const h = await wallet.writeContract({
      address: PERMIT2, abi: PERMIT2_ABI, functionName: "approve",
      args: [token, UNIVERSAL_ROUTER, MAX_UINT160, Number(MAX_UINT48)],
      account: owner, chain: wallet.chain,
    });
    await client.waitForTransactionReceipt({ hash: h });
    sent.push(h);
  }
  return sent;
}

/** BUY side: swap `stock` for EXACTLY `usdgBase` USDG into the user's wallet.
 *  Quotes fresh, caps the input at quote * (1 + slippageBps), executes, and
 *  reverts (safe) rather than overpaying. */
export async function swapStockToExactUsdg(
  wallet: WalletClient, client: PublicClient, stock: StockToken,
  usdgBase: bigint, owner: `0x${string}`,
  slippageBps: number = stock.slippageBps ?? DEFAULT_MAX_SLIPPAGE_BPS,
): Promise<{ txHash: `0x${string}`; spentMax: bigint }> {
  const q = await quoteStockForExactUsdg(stock, usdgBase, client);
  const maxIn = (q.stockBase * BigInt(10_000 + slippageBps)) / 10_000n;

  const bal = await client.readContract({ address: stock.address, abi: ERC20_ABI, functionName: "balanceOf", args: [owner] });
  if (bal < maxIn) {
    throw new Error(
      "not enough " + stock.symbol + " — the swap needs up to " + fmtStock(maxIn, stock) +
      " and the wallet holds " + fmtStock(bal, stock),
    );
  }

  await ensurePermit2(wallet, client, stock.address, owner);

  // exact-OUT path, REVERSED (tokenOut..tokenIn) — single or multi-hop per the token's route.
  // UniversalRouter V3_SWAP_EXACT_OUT handles a multi-hop path with the same command.
  const path = usdgOutPath(stock);
  const input = encodeAbiParameters(
    [{ type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "bytes" }, { type: "bool" }],
    [owner, usdgBase, maxIn, path, true], // payerIsUser: router pulls via Permit2
  );
  const txHash = await wallet.writeContract({
    address: UNIVERSAL_ROUTER, abi: ROUTER_ABI, functionName: "execute",
    args: [V3_SWAP_EXACT_OUT, [input], BigInt(Math.floor(Date.now() / 1000) + 300)],
    account: owner, chain: wallet.chain,
  });
  const rc = await client.waitForTransactionReceipt({ hash: txHash });
  if (rc.status !== "success") {
    throw new Error(stock.symbol + " swap reverted — no funds moved; try again or pay in USDG");
  }
  return { txHash, spentMax: maxIn };
}

/** SELL side: swap `usdgBase` USDG into `stock`, floored at quote*(1-slippage). */
export async function swapUsdgToStock(
  wallet: WalletClient, client: PublicClient, stock: StockToken,
  usdgBase: bigint, owner: `0x${string}`,
  slippageBps: number = stock.slippageBps ?? DEFAULT_MAX_SLIPPAGE_BPS,
): Promise<{ txHash: `0x${string}`; minOut: bigint }> {
  const bal = await client.readContract({ address: USDG, abi: ERC20_ABI, functionName: "balanceOf", args: [owner] });
  if (bal < usdgBase) {
    throw new Error("USDG has not landed in your wallet yet — payouts arrive within a minute or two; try again shortly");
  }

  const q = await quoteUsdgToStock(stock, usdgBase, client);
  const minOut = (q.stockBase * BigInt(10_000 - slippageBps)) / 10_000n;

  await ensurePermit2(wallet, client, USDG, owner);

  const path = usdgInPath(stock); // single or multi-hop, FORWARD (USDG..token)
  const input = encodeAbiParameters(
    [{ type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "bytes" }, { type: "bool" }],
    [owner, usdgBase, minOut, path, true],
  );
  const txHash = await wallet.writeContract({
    address: UNIVERSAL_ROUTER, abi: ROUTER_ABI, functionName: "execute",
    args: [V3_SWAP_EXACT_IN, [input], BigInt(Math.floor(Date.now() / 1000) + 300)],
    account: owner, chain: wallet.chain,
  });
  const rc = await client.waitForTransactionReceipt({ hash: txHash });
  if (rc.status !== "success") throw new Error("swap reverted — your USDG is untouched");
  return { txHash, minOut };
}

export function fmtStock(base: bigint, stock: StockToken, dp = 5): string {
  const s = Number(base) / 10 ** stock.decimals;
  return s.toFixed(dp) + " " + stock.symbol;
}
