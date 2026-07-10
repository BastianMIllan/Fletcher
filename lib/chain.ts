import { defineChain } from "viem";

/**
 * Robinhood Chain — the settlement chain FLETCHER runs on. An Arbitrum-Orbit,
 * fully-EVM Layer 2 (ETH gas). USDG (Global Dollar, 6 decimals) is the stablecoin
 * users pay in; the Solana <-> Robinhood bridge is Across (USDC <-> USDG).
 */
export const ROBINHOOD_CHAIN_ID = 4663;

export const robinhoodChain = defineChain({
  id: ROBINHOOD_CHAIN_ID,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: {
    default: {
      http: [process.env.NEXT_PUBLIC_ROBINHOOD_RPC || "https://rpc.mainnet.chain.robinhood.com"],
    },
  },
  blockExplorers: {
    default: { name: "Blockscout", url: "https://robinhoodchain.blockscout.com" },
  },
});

/** USDG (Global Dollar / Paxos) on Robinhood Chain — 6 decimals, LayerZero OFT. */
export const ROBINHOOD_USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168" as const;
