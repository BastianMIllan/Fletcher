// Relay (relay.link) Solana leg — signs + sends the v0 transaction Relay returns for a Solana-ORIGIN
// bridge (Solana USDC -> Robinhood USDG: payouts / refunds / proceeds). Relay hands us the exact
// instructions + address-lookup-tables; we compile a VersionedTransaction, sign with the treasury
// Keypair, and submit. (The Robinhood-ORIGIN direction is a plain EVM tx, handled in relay.live.ts.)
//
// Injected so relay.live.ts never imports @solana/web3.js (same split as across.live/across.solana).

import { Connection, Keypair, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction, type AddressLookupTableAccount } from "@solana/web3.js";
import type { RelaySolana, RelaySolIx } from "./relay.live";

export type RelaySolanaConfig = {
  connection: Connection;
  treasury: Keypair;
  log?: (m: string) => void;
};

/** Relay instruction `data` is a HEX string (verified live 2026-07-17: the u64 deposit amount appears
 *  little-endian in these bytes, e.g. `…5542a90000000000…` == 11092565). An earlier version decoded it
 *  as base64 — and because every hex char is also a valid base64 char, the base64 guard PASSED while
 *  producing corrupt instruction bytes, so every Solana-origin bridge tx failed preflight with a bare
 *  "Simulation failed" (all sell payouts + refunds stuck on Solana). Decode as hex. */
function decodeIxData(data: string): Buffer {
  const hex = data.startsWith("0x") ? data.slice(2) : data;
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new Error(`relay.solana: instruction data is not hex (got "${data.slice(0, 16)}…") — verify Relay's encoding`);
  }
  return Buffer.from(hex, "hex");
}

export function relaySolana(cfg: RelaySolanaConfig): RelaySolana {
  const log = cfg.log ?? (() => {});
  return {
    recipientOwner: () => cfg.treasury.publicKey.toBase58(),

    async sendInstructions({ instructions, altAddresses, beforeBroadcast }): Promise<{ sig: string }> {
      const ixs = instructions.map(
        (ix: RelaySolIx) =>
          new TransactionInstruction({
            programId: new PublicKey(ix.programId),
            keys: ix.keys.map((k) => ({ pubkey: new PublicKey(k.pubkey), isSigner: k.isSigner, isWritable: k.isWritable })),
            data: decodeIxData(ix.data),
          })
      );
      const alts: AddressLookupTableAccount[] = [];
      for (const addr of altAddresses ?? []) {
        // eslint-disable-next-line no-await-in-loop
        const acc = await cfg.connection.getAddressLookupTable(new PublicKey(addr));
        if (acc.value) alts.push(acc.value);
      }
      const { blockhash } = await cfg.connection.getLatestBlockhash("confirmed");
      const msg = new TransactionMessage({
        payerKey: cfg.treasury.publicKey,
        recentBlockhash: blockhash,
        instructions: ixs,
      }).compileToV0Message(alts);
      const tx = new VersionedTransaction(msg);
      tx.sign([cfg.treasury]);
      // SIMULATE FIRST. A preflight failure means the tx never broadcasts (no funds move), so the caller
      // can safely retry — we therefore run the PENDING-sentinel write (beforeBroadcast) only AFTER a
      // clean simulation, right before the real send. That way a simulation failure never strands a saga
      // behind the "deposit may be in flight" guard, and the real error logs are surfaced for diagnosis.
      const sim = await cfg.connection.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: false, commitment: "confirmed" });
      if (sim.value.err) {
        throw new Error(`relay.solana simulation failed: ${JSON.stringify(sim.value.err)} :: ${(sim.value.logs ?? []).slice(-5).join(" | ")}`);
      }
      await beforeBroadcast?.();
      const sig = await cfg.connection.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 3 });
      await cfg.connection.confirmTransaction(sig, "confirmed");
      log(`relay.solana sent ${ixs.length} ix (${alts.length} ALT): ${sig}`);
      return { sig };
    },
  };
}
