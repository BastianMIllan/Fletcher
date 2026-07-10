"use client";

import "@rainbow-me/rainbowkit/styles.css";
import { useState, type ReactNode } from "react";
import { RainbowKitProvider, darkTheme, getDefaultConfig } from "@rainbow-me/rainbowkit";
import { WagmiProvider, createConfig, http, fallback } from "wagmi";
import { base } from "wagmi/chains";
import { injected, coinbaseWallet } from "wagmi/connectors";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// Base is the chain users pay USDC on. Connection:
//   - With NEXT_PUBLIC_WC_PROJECT_ID set (a free WalletConnect/Reown projectId),
//     getDefaultConfig wires WalletConnect + injected + Coinbase + the popular
//     wallet list. This is what makes MOBILE work: on a phone browser there is no
//     injected provider, so without WalletConnect the connect sheet dead-ends on
//     "Get a Wallet". WalletConnect deep-links straight into the installed app.
//   - Without it, we fall back to injected + Coinbase only (desktop / in-app
//     browsers), so dev and builds still work before the id is provisioned.
//
// READS: a FALLBACK list of public Base RPCs — the bare default (mainnet.base.org alone)
// rate-limits under real traffic ("over rate limit" on allowance/balance reads); with a
// fallback, a throttled endpoint just hands off to the next. NEXT_PUBLIC_BASE_RPC (an
// optional paid, domain-restricted endpoint) goes first when configured.
const RPCS = [
  process.env.NEXT_PUBLIC_BASE_RPC,
  "https://base-rpc.publicnode.com",
  "https://base.llamarpc.com",
  "https://1rpc.io/base",
  "https://mainnet.base.org",
].filter((u): u is string => !!u);

const WC_PROJECT_ID = process.env.NEXT_PUBLIC_WC_PROJECT_ID;
const transports = { [base.id]: fallback(RPCS.map((u) => http(u, { batch: true }))) };

const wagmiConfig = WC_PROJECT_ID
  ? getDefaultConfig({
      appName: "SCALPERS",
      projectId: WC_PROJECT_ID,
      chains: [base],
      transports,
      ssr: true,
    })
  : createConfig({
      chains: [base],
      connectors: [injected(), coinbaseWallet({ appName: "SCALPERS" })],
      transports,
      ssr: true,
    });

export default function WalletProvider({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => new QueryClient());
  return (
    <WagmiProvider config={wagmiConfig}>
      <QueryClientProvider client={queryClient}>
        <RainbowKitProvider theme={darkTheme({ accentColor: "#ee1c2e", borderRadius: "medium" })}>
          {children}
        </RainbowKitProvider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}
