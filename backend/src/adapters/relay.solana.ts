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

/** Relay instruction `data` is base64. Guard: if the string isn't valid base64 we surface a clear
 *  error (a format change should fail loud, never send a corrupt instruction). */
function decodeIxData(data: string): Buffer {
  const b64 = Buffer.from(data, "base64");
  if (b64.toString("base64").replace(/=+$/, "") !== data.replace(/=+$/, "")) {
    throw new Error(`relay.solana: instruction data is not base64 (got "${data.slice(0, 16)}…") — verify Relay's encoding`);
  }
  return b64;
}

export function relaySolana(cfg: RelaySolanaConfig): RelaySolana {
  const log = cfg.log ?? (() => {});
  return {
    recipientOwner: () => cfg.treasury.publicKey.toBase58(),

    async sendInstructions({ instructions, altAddresses }): Promise<{ sig: string }> {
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
      const sig = await cfg.connection.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
      await cfg.connection.confirmTransaction(sig, "confirmed");
      log(`relay.solana sent ${ixs.length} ix (${alts.length} ALT): ${sig}`);
      return { sig };
    },
  };
}
