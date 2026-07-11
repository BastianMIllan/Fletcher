// CCTP relay source — completes the burn->mint for the vault's `settle_cc_sale` proceeds.
// The vault burns USDC on SOLANA (domain 5); this fetches Circle's attestation and calls
// `receiveMessage` on BASE to mint the native USDC to the recorded payout address.
//
// solana(5) -> base mint = EVM receiveMessage = fully wired here (reuses the tested attest()).
// base(6) -> solana mint  = flagged seam (needs the V2 receive IDL) — but the vault only ever
// burns on Solana, so the relay we actually need is the solana->base one above.

import { Contract, type Signer } from "ethers";
import { attest, CCTP_V2, MESSAGE_TRANSMITTER_V2_ABI } from "./cctp";
import type { CctpRelaySource, PendingBurn, PendingBurnStore } from "../treasury/cranks";

export type CctpRelayConfig = {
  evmSigner: Signer; // Base treasury/operator — calls receiveMessage to mint on Base
  store: PendingBurnStore; // burns the vault-settle path queued for relay
  fetchImpl?: typeof fetch; // overridable for tests
};

export function cctpRelay(cfg: CctpRelayConfig): CctpRelaySource {
  return {
    async pendingBurns() {
      return cfg.store.list();
    },
    async markRelayed(id) {
      await cfg.store.remove(id);
    },
    async relay(b: PendingBurn) {
      const att = await attest(b.sourceDomain, b.burnTx, { fetchImpl: cfg.fetchImpl });
      if (b.sourceDomain === 5) {
        // mint on Base
        const mt = new Contract(CCTP_V2.base.messageTransmitter, MESSAGE_TRANSMITTER_V2_ABI, cfg.evmSigner) as unknown as {
          receiveMessage: (m: string, a: string) => Promise<{ wait: () => Promise<{ hash?: string } | null>; hash: string }>;
        };
        const tx = await mt.receiveMessage(att.message, att.attestation);
        const r = await tx.wait();
        return r?.hash ?? tx.hash;
      }
      throw new Error(
        "CCTP relay base->solana mint not wired (needs the V2 receive IDL). The vault burns on " +
          "Solana -> mints on Base, which IS wired; base->solana is only background rebalance."
      );
    },
  };
}
