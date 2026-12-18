"use client";

import { ConnectButton as RKConnectButton } from "@rainbow-me/rainbowkit";

// RainbowKit's connect flow, rendered with our header pill styling so it matches
// the rest of the nav. Opens RainbowKit's wallet modal (injected + Coinbase).
export default function ConnectButton() {
  return (
    <RKConnectButton.Custom>
      {({ account, chain, openConnectModal, openAccountModal, openChainModal, mounted }) => {
        if (!mounted) {
          return (
            <button className="cc-signin" disabled>
              …
            </button>
          );
        }
        if (!account || !chain) {
          return (
            <button className="cc-signin" onClick={openConnectModal}>
              Connect Wallet
            </button>
          );
        }
        if (chain.unsupported) {
          return (
            <button className="cc-signin" onClick={openChainModal}>
              Wrong network
            </button>
          );
        }
        return (
          <button className="cc-signin cc-signin-on" onClick={openAccountModal} title="Account">
            <span className="cc-dot-on" />
            {account.displayName}
          </button>
        );
      }}
    </RKConnectButton.Custom>
  );
}
