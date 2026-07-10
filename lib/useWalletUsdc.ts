"use client";

// Reads the connected wallet's REAL USDG balance on Robinhood Chain (6-decimals
// ERC-20), so the app can show the user's actual on-chain balance on connect instead
// of a hardcoded mock. Read-only: the gacha demo economy still spends locally.

import { useAccount, useReadContract } from "wagmi";
import { ROBINHOOD_CHAIN_ID, ROBINHOOD_USDG } from "@/lib/chain";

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
  const { address, isConnected } = useAccount();
  const { data, isLoading } = useReadContract({
    address: USDG,
    abi: ERC20_BALANCE_ABI,
    functionName: "balanceOf",
    args: address ? [address] : undefined,
    chainId: ROBINHOOD_CHAIN_ID,
    query: { enabled: !!address },
  });
  const usdc = typeof data === "bigint" ? Number(data) / 1_000_000 : undefined;
  return { address, isConnected, usdc, isLoading };
}
