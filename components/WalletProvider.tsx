"use client";

import "@rainbow-me/rainbowkit/styles.css";
import { useState, type ReactNode } from "react";
import { RainbowKitProvider, darkTheme, getDefaultConfig } from "@rainbow-me/rainbowkit";
import { WagmiProvider, createConfig, http, fallback } from "wagmi";
import { injected, coinbaseWallet } from "wagmi/connectors";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Chain } from "viem";
import { robinhoodChain } from "@/lib/chain";
import { ripChains } from "@/lib/chains";

// Robinhood Chain (chainId 4663, ETH gas) is the chain users pay USDG on.
// Connection:
//   - With NEXT_PUBLIC_WC_PROJECT_ID set (a free WalletConnect/Reown projectId),
//     getDefaultConfig wires WalletConnect + injected + Coinbase + the popular
//     wallet list. This is what makes MOBILE work: on a phone browser there is no
//     injected provider, so without WalletConnect the connect sheet dead-ends on
//     "Get a Wallet". WalletConnect deep-links straight into the installed app.
//   - Without it, we fall back to injected + Coinbase only (desktop / in-app
//     browsers), so dev and builds still work before the id is provisioned.
//
// READS: NEXT_PUBLIC_ROBINHOOD_RPC (an Alchemy/QuickNode key-gated endpoint) first when
// set, then the public rate-limited RPC as a fallback.
const RPCS = [
  process.env.NEXT_PUBLIC_ROBINHOOD_RPC,
  "https://rpc.mainnet.chain.robinhood.com",
].filter((u): u is string => !!u);

const WC_PROJECT_ID = process.env.NEXT_PUBLIC_WC_PROJECT_ID;

// MULTICHAIN: Robinhood is always present; Base/BSC join only when their rip env is configured
// (ripChains() gates on it), which is what makes RainbowKit show the network switcher. Each
// second chain uses its viem default RPC unless NEXT_PUBLIC_<PREFIX>_RPC overrides it.
const RIP_CHAINS = ripChains();
const CHAINS: readonly [Chain, ...Chain[]] = (RIP_CHAINS.length ? RIP_CHAINS.map((c) => c.chain) : [robinhoodChain]) as [Chain, ...Chain[]];
const rpcOverride = (chainId: number): string | undefined =>
  chainId === 8453 ? process.env.NEXT_PUBLIC_BASE_RPC : chainId === 56 ? process.env.NEXT_PUBLIC_BSC_RPC : undefined;
const transports = Object.fromEntries(
  CHAINS.map((c) => {
    const urls = c.id === robinhoodChain.id ? RPCS : [rpcOverride(c.id), ...(c.rpcUrls.default.http ?? [])].filter((u): u is string => !!u);
    return [c.id, fallback(urls.map((u) => http(u, { batch: true })))];
  }),
);

const wagmiConfig = WC_PROJECT_ID
  ? getDefaultConfig({
      appName: "FLETCHER",
      projectId: WC_PROJECT_ID,
      chains: CHAINS,
      transports,
      ssr: true,
    })
  : createConfig({
      chains: CHAINS,
      connectors: [injected(), coinbaseWallet({ appName: "FLETCHER" })],
      transports,
      ssr: true,
    });

export default function WalletProvider({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => new QueryClient());
  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <RainbowKitProvider theme={darkTheme({ accentColor: "#9aff00", borderRadius: "medium" })}>
          {children}
        </RainbowKitProvider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}
