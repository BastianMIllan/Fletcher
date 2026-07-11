// Solana ack source for crankAcks() — scans the vault for queued settlement acks and
// publishes each to Base via the vault's `publish_ack` (Wormhole core-bridge post_message).
//
// ⚠️ D1 SEAM (un-validatable without a live cluster, like the bridge's Solana receive leg):
//   - pendingAcks(): getProgramAccounts(vault) filtered to Card accounts with pending_ack != 0
//     (needs the exact Card layout offset for the filter).
//   - publishAck(): build the `publish_ack` instruction — its account vector is the Wormhole
//     core-bridge set already implemented on-chain in `solana-vault/.../wormhole_post.rs`
//     (bridge_config, a fresh message keypair, the emitter PDA [b"emitter"], the sequence PDA,
//     fee_collector, clock, rent, system). Replicate that client-side + validate on D1.
//
// Until wired, pendingAcks() returns [] so the background tick is a SAFE NO-OP (never crashes);
// publishAck throws a clear message if ever reached. Mirrors burn/unlock on Base only after
// this is live — flagged in PREMAINNET-CHECKLIST A4.

import type { AckSource } from "../treasury/cranks";

export type SolanaAckConfig = {
  // connection: Connection; program: PublicKey; signer: Keypair; wormholeCore: PublicKey;
  // (wired on D1)
  log?: (m: string) => void;
};

export function solanaAckSource(cfg: SolanaAckConfig = {}): AckSource {
  return {
    async pendingAcks() {
      // TODO(D1): getProgramAccounts(vault) where Card.pending_ack != 0 → [{ mint, ack }]
      return [];
    },
    async publishAck(mint: string): Promise<string> {
      cfg.log?.(`publish_ack reached for ${mint} but the client tx is not wired`);
      throw new Error(
        `publish_ack not wired for ${mint} — replicate the core-bridge account vector ` +
          `(see wormhole_post.rs) client-side + validate on D1`
      );
    },
  };
}
