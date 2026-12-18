"use client";

// Reads the connected wallet's REAL stablecoin balance on the ACTIVE chain (USDG on
// Robinhood, USDC on Base, USDT on BSC — with that chain's decimals), so the app shows the
// user's actual on-chain balance on connect. Read-only: the gacha demo economy spends locally.

import { useAccount, useReadContract } from "wagmi";
import { ROBINHOOD_USDG } from "@/lib/chain";
import { ripChainFor } from "@/lib/chains";

/** USDG (Global Dollar) on Robinhood Chain — 6 decimals. */
export const USDG = ROBINHOOD_USDG;

const ERC20_BALANCE_ABI = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
] as const;

export type WalletUsdc = {
  address?: `0x${string}`;
  isConnected: boolean;
  /** USDG balance in whole dollars (undefined until loaded). */
  usdc?: number;
  isLoading: boolean;
};

export function useWalletUsdc(): WalletUsdc {
  const { address, isConnected, chainId } = useAccount();
  const chain = ripChainFor(chainId); // active chain (defaults to Robinhood)
  const token = (chain?.usdcAddress ?? USDG) as `0x${string}`;
  const decimals = chain?.stablecoinDecimals ?? 6;
  const { data, isLoading } = useReadContract({
    address: token,
    abi: ERC20_BALANCE_ABI,
    functionName: "balanceOf",
    args: address ? [address] : undefined,
    chainId: chain?.chainId,
    query: { enabled: !!address },
  });
  const usdc = typeof data === "bigint" ? Number(data) / 10 ** decimals : undefined;
  return { address, isConnected, usdc, isLoading };
}
