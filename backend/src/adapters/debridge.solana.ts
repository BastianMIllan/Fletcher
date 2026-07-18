// deBridge Solana leg — deBridge's create-tx returns a fully-built v0 VersionedTransaction (hex in
// tx.data, the treasury's single signature slot zeroed). We deserialize it, sign with the treasury,
// SIMULATE, then send. Injected so debridge.live.ts never imports @solana/web3.js (same split as
// relay.solana.ts). No instruction decoding here — deBridge hands us the whole tx, unlike Relay.

import { Connection, Keypair, VersionedTransaction } from "@solana/web3.js";
import type { DebridgeSolana } from "./debridge.live";

export type DebridgeSolanaConfig = {
  connection: Connection;
  treasury: Keypair;
  log?: (m: string) => void;
};

export function debridgeSolana(cfg: DebridgeSolanaConfig): DebridgeSolana {
  const log = cfg.log ?? (() => {});
  return {
    ownerBase58: () => cfg.treasury.publicKey.toBase58(),

    async sendSerializedTx({ txHex, beforeBroadcast }): Promise<{ sig: string }> {
      const raw = Buffer.from(txHex.startsWith("0x") ? txHex.slice(2) : txHex, "hex");
      const tx = VersionedTransaction.deserialize(raw); // deBridge builds it; we only add the signature
      tx.sign([cfg.treasury]);
      // SIMULATE FIRST. A preflight failure means nothing broadcasts (no funds move) — the caller can
      // safely re-attempt with a fresh create-tx — so the PENDING-sentinel write (beforeBroadcast) runs
      // only AFTER a clean simulation, right before the real send. Real error logs are surfaced.
      const sim = await cfg.connection.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: false, commitment: "confirmed" });
      if (sim.value.err) {
        throw new Error(`debridge.solana simulation failed: ${JSON.stringify(sim.value.err)} :: ${(sim.value.logs ?? []).slice(-5).join(" | ")}`);
      }
      await beforeBroadcast?.();
      const sig = await cfg.connection.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 3 });
      await cfg.connection.confirmTransaction(sig, "confirmed");
      log(`debridge.solana sent: ${sig}`);
      return { sig };
    },
  };
}
