"use client";

import "@rainbow-me/rainbowkit/styles.css";
import { useState, type ReactNode } from "react";
import { RainbowKitProvider, darkTheme, getDefaultConfig } from "@rainbow-me/rainbowkit";
import { WagmiProvider, createConfig, http, fallback } from "wagmi";
import { injected, coinbaseWallet } from "wagmi/connectors";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { robinhoodChain } from "@/lib/chain";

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
const transports = { [robinhoodChain.id]: fallback(RPCS.map((u) => http(u, { batch: true }))) };

const wagmiConfig = WC_PROJECT_ID
  ? getDefaultConfig({
      appName: "FLETCHER",
      projectId: WC_PROJECT_ID,
      chains: [robinhoodChain],
      transports,
      ssr: true,
    })
  : createConfig({
      chains: [robinhoodChain],
      connectors: [injected(), coinbaseWallet({ appName: "FLETCHER" })],
      transports,
      ssr: true,
    });

export default function WalletProvider({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => new QueryClient());
  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <RainbowKitProvider theme={darkTheme({ accentColor: "#c6ff3a", borderRadius: "medium" })}>
          {children}
        </RainbowKitProvider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}
