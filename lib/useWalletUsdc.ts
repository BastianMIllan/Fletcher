"use client";

// Reads the connected wallet's REAL USDC balance on Base (6-decimals ERC-20),
// so the app can show the user's actual on-chain balance on connect instead of a
// hardcoded mock. Read-only: the gacha demo economy still spends locally.

import { useAccount, useReadContract } from "wagmi";
import { base } from "wagmi/chains";

/** Native USDC on Base. */
export const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const;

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
  /** USDC balance in whole dollars (undefined until loaded). */
  usdc?: number;
  isLoading: boolean;
};

export function useWalletUsdc(): WalletUsdc {
  const { address, isConnected } = useAccount();
  const { data, isLoading } = useReadContract({
    address: BASE_USDC,
    abi: ERC20_BALANCE_ABI,
    functionName: "balanceOf",
    args: address ? [address] : undefined,
    chainId: base.id,
    query: { enabled: !!address },
  });
  const usdc = typeof data === "bigint" ? Number(data) / 1_000_000 : undefined;
  return { address, isConnected, usdc, isLoading };
}
