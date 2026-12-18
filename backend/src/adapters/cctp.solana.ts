// Solana on-chain CCTP V2 legs for the bridge router (treasury wallet as a normal signer).
//
// ⚠️ MAINNET-VALIDATE (D1): the off-chain account vector for `deposit_for_burn` mirrors the
// VERIFIED V2 IDL layout used on-chain by the vault (CONTRACTS-REVIEW.md), with the treasury
// wallet as `owner` instead of the vault PDA. It compiles + is structurally correct, but the
// live PDAs + a real burn->attest->mint round-trip can only be confirmed on mainnet (no devnet).
//
// `burn` (solana -> base payout) is built. `receive` (mint INTO Solana; only the background
// base->solana rebalance uses it) is a FLAGGED SEAM: minting via CCTP `receive_message` on
// Solana needs the V2 receive IDL (a different, larger account set) — fetch + validate before
// enabling. We deliberately DO NOT ship a guessed account vector for a mint that moves funds.

import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import type { Attestation } from "./cctp";
import type { SolanaCctp } from "./bridge.live";
import { CCTP_V2, USDC, DOMAIN } from "./cctp";

const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
// sha256("global:deposit_for_burn")[..8]
const DEPOSIT_FOR_BURN_IX = Buffer.from([215, 60, 61, 46, 114, 55, 128, 176]);
// sha256("global:receive_message")[..8]
const RECEIVE_MESSAGE_IX = Buffer.from([38, 144, 127, 225, 31, 225, 238, 25]);
const FINALITY_FINALIZED = 2000;
// Base USDC (0x833589…2913) as a 32-byte right-aligned token id (the CCTP token_pair seed).
const REMOTE_USDC_BASE32 = (() => {
  const b = Buffer.alloc(32);
  Buffer.from(USDC.base.replace(/^0x/, ""), "hex").copy(b, 12);
  return b;
})();

function ata(owner: PublicKey, mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [owner.toBytes(), TOKEN_PROGRAM.toBytes(), mint.toBytes()],
    ATA_PROGRAM
  )[0];
}
function pda(seeds: (Buffer | Uint8Array)[], program: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(seeds, program)[0];
}
function u32le(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
}
// HTTP-poll confirmation — works on RPCs without WebSocket subscriptions (e.g. Alchemy Solana),
// where Connection.confirmTransaction (which subscribes) fails even though the tx landed.
async function confirmSig(conn: Connection, sig: string): Promise<void> {
  for (let i = 0; i < 45; i++) {
    const st = (await conn.getSignatureStatuses([sig])).value[0];
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) {
      if (st.err) throw new Error("tx failed on-chain: " + JSON.stringify(st.err));
      return;
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error("confirmation timed out for " + sig);
}

export type SolanaCctpConfig = {
  connection: Connection;
  treasury: Keypair; // the Solana treasury wallet (owner + fee payer)
  /** The CCTP TokenMessenger fee-recipient's USDC ATA — account [13] of receiveMessage.
   *  Determine it on D1 by reading the on-chain TokenMessenger.fee_recipient, then pass via
   *  env CCTP_FEE_RECIPIENT_ATA. maxFee=0 (finalized) so no fee moves, but the account must
   *  still be in the vector or the mint reverts. */
  feeRecipientUsdcAta?: string;
  /** Address Lookup Table holding the receive's static accounts — REQUIRED (the receive tx is
   *  ~1264 bytes > the 1232 limit without it). Create once via scripts/setup-alt.cjs; pass here
   *  or via env CCTP_RECEIVE_ALT. */
  receiveAlt?: string;
};

export function solanaCctp(cfg: SolanaCctpConfig): SolanaCctp {
  const owner = cfg.treasury.publicKey;
  const usdcMint = new PublicKey(USDC.solana);
  const TMM = new PublicKey(CCTP_V2.solana.tokenMessengerMinter);
  const MT = new PublicKey(CCTP_V2.solana.messageTransmitter);
  const ownerUsdc = ata(owner, usdcMint);

  return {
    recipientTokenAccount() {
      return ownerUsdc.toBase58();
    },

    async burn({ amount, destDomain, mintRecipient }) {
      // V2 params: amount u64 | destination_domain u32 | mint_recipient[32] |
      //            destination_caller[32] | max_fee u64 | min_finality_threshold u32
      const data = Buffer.alloc(8 + 8 + 4 + 32 + 32 + 8 + 4);
      let o = 0;
      DEPOSIT_FOR_BURN_IX.copy(data, o); o += 8;
      data.writeBigUInt64LE(amount, o); o += 8;
      data.writeUInt32LE(destDomain, o); o += 4;
      Buffer.from(mintRecipient.replace(/^0x/, ""), "hex").copy(data, o); o += 32; // mint_recipient
      o += 32; // destination_caller = 0 (any caller)
      data.writeBigUInt64LE(0n, o); o += 8; // max_fee = 0 (finalized)
      data.writeUInt32LE(FINALITY_FINALIZED, o);

      const messageSentEvent = Keypair.generate(); // fresh per burn (signer)
      const keys = [
        { pubkey: owner, isSigner: true, isWritable: false },
        { pubkey: owner, isSigner: true, isWritable: true }, // event_rent_payer
        { pubkey: pda([Buffer.from("sender_authority")], TMM), isSigner: false, isWritable: false },
        { pubkey: ownerUsdc, isSigner: false, isWritable: true }, // burn_token_account
        { pubkey: pda([Buffer.from("denylist_account"), owner.toBytes()], TMM), isSigner: false, isWritable: false },
        { pubkey: pda([Buffer.from("message_transmitter")], MT), isSigner: false, isWritable: true },
        { pubkey: pda([Buffer.from("token_messenger")], TMM), isSigner: false, isWritable: false },
        { pubkey: pda([Buffer.from("remote_token_messenger"), Buffer.from(String(destDomain))], TMM), isSigner: false, isWritable: false },
        { pubkey: pda([Buffer.from("token_minter")], TMM), isSigner: false, isWritable: false },
        { pubkey: pda([Buffer.from("local_token"), usdcMint.toBytes()], TMM), isSigner: false, isWritable: true },
        { pubkey: usdcMint, isSigner: false, isWritable: true }, // burn_token_mint
        { pubkey: messageSentEvent.publicKey, isSigner: true, isWritable: true },
        { pubkey: MT, isSigner: false, isWritable: false },
        { pubkey: TMM, isSigner: false, isWritable: false },
        { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        { pubkey: pda([Buffer.from("__event_authority")], TMM), isSigner: false, isWritable: false },
        { pubkey: TMM, isSigner: false, isWritable: false }, // program (event_cpi)
      ];

      const ix = new TransactionInstruction({ programId: TMM, keys, data });
      const tx = new Transaction().add(ix);
      const { blockhash } = await cfg.connection.getLatestBlockhash();
      tx.recentBlockhash = blockhash;
      tx.feePayer = owner;
      tx.sign(cfg.treasury, messageSentEvent);
      const sig = await cfg.connection.sendRawTransaction(tx.serialize());
      await confirmSig(cfg.connection, sig);
      return sig;
    },

    // GATE: false until the D1 $1 burn->attest->mint round-trip validates the account vector
    // on mainnet (Circle has no CCTP V2 test network). fundRip checks this BEFORE burning, so
    // a rip can never burn into a leg that can't mint. Enable with CCTP_RECEIVE_ENABLED=1.
    canReceive() {
      return process.env.CCTP_RECEIVE_ENABLED === "1" && !!feeRecipientAta();
    },

    // base->solana mint via CCTP V2 receive_message (MessageTransmitterV2). The 20-account
    // vector below is the design-verified layout; the two trailing event_cpi pairs (TMM then
    // MT) are mandatory or it hard-reverts. Validate end-to-end on D1 before flipping the gate.
    async receive(att: Attestation): Promise<string> {
      const fee = feeRecipientAta();
      if (!fee) throw new Error("CCTP receive: fee-recipient USDC ATA unknown — set CCTP_FEE_RECIPIENT_ATA (read TokenMessenger.fee_recipient on D1)");

      const message = Buffer.from(att.message.replace(/^0x/, ""), "hex");
      const attestation = Buffer.from(att.attestation.replace(/^0x/, ""), "hex");
      const nonce32 = message.subarray(12, 44); // V2 nonce = 32-byte hash (do NOT truncate to u64)
      const srcSeed = Buffer.from(String(DOMAIN.base)); // "6" decimal-ASCII (matches the burn leg)

      const data = Buffer.concat([
        RECEIVE_MESSAGE_IX,
        u32le(message.length), message,
        u32le(attestation.length), attestation,
      ]);

      // Order (verified by on-chain simulation): MT's own #[event_cpi] pair goes RIGHT AFTER
      // system_program; the remaining_accounts (the inner TMM handle_receive context) follow,
      // with TMM's #[event_cpi] pair at the very end.
      const keys = [
        { pubkey: owner, isSigner: true, isWritable: true }, // [1] payer
        { pubkey: owner, isSigner: true, isWritable: false }, // [2] caller
        { pubkey: pda([Buffer.from("message_transmitter_authority"), TMM.toBytes()], MT), isSigner: false, isWritable: false }, // [3]
        { pubkey: pda([Buffer.from("message_transmitter")], MT), isSigner: false, isWritable: false }, // [4]
        { pubkey: pda([Buffer.from("used_nonce"), nonce32], MT), isSigner: false, isWritable: true }, // [5] replay guard
        { pubkey: TMM, isSigner: false, isWritable: false }, // [6] receiver (executable)
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false }, // [7]
        { pubkey: pda([Buffer.from("__event_authority")], MT), isSigner: false, isWritable: false }, // [8] MT event_cpi authority
        { pubkey: MT, isSigner: false, isWritable: false }, // [9] MT program (event_cpi)
        { pubkey: pda([Buffer.from("token_messenger")], TMM), isSigner: false, isWritable: false }, // [10] -> inner TMM ctx
        { pubkey: pda([Buffer.from("remote_token_messenger"), srcSeed], TMM), isSigner: false, isWritable: false }, // [11] src=Base
        { pubkey: pda([Buffer.from("token_minter")], TMM), isSigner: false, isWritable: false }, // [12] READ-ONLY
        { pubkey: pda([Buffer.from("local_token"), usdcMint.toBytes()], TMM), isSigner: false, isWritable: true }, // [13]
        { pubkey: pda([Buffer.from("token_pair"), srcSeed, REMOTE_USDC_BASE32], TMM), isSigner: false, isWritable: false }, // [14]
        { pubkey: new PublicKey(fee), isSigner: false, isWritable: true }, // [15] fee_recipient ATA
        { pubkey: ownerUsdc, isSigner: false, isWritable: true }, // [16] recipient (treasury) ATA == burn mintRecipient
        { pubkey: pda([Buffer.from("custody"), usdcMint.toBytes()], TMM), isSigner: false, isWritable: true }, // [17]
        { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false }, // [18]
        { pubkey: pda([Buffer.from("__event_authority")], TMM), isSigner: false, isWritable: false }, // [19] TMM event_cpi authority
        { pubkey: TMM, isSigner: false, isWritable: false }, // [20] TMM program (event_cpi)
      ];

      // The receive tx is ~1264 bytes (> the 1232 legacy limit), so it MUST be a v0 versioned
      // tx that compresses the static accounts via an Address Lookup Table.
      const altAddr = cfg.receiveAlt || process.env.CCTP_RECEIVE_ALT;
      if (!altAddr) throw new Error("CCTP receive: no Address Lookup Table — set CCTP_RECEIVE_ALT (run scripts/setup-alt.cjs).");
      const altAcct = (await cfg.connection.getAddressLookupTable(new PublicKey(altAddr))).value;
      if (!altAcct) throw new Error("CCTP receive: ALT " + altAddr + " not found on-chain");

      const cu = ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }); // nested MT->TMM->SPL + 2 event CPIs
      const ix = new TransactionInstruction({ programId: MT, keys, data });
      const { blockhash } = await cfg.connection.getLatestBlockhash();
      const msg = new TransactionMessage({ payerKey: owner, recentBlockhash: blockhash, instructions: [cu, ix] }).compileToV0Message([altAcct]);
      const vtx = new VersionedTransaction(msg);
      vtx.sign([cfg.treasury]);

      // SIMULATE FIRST — a wrong account vector is caught with $0 at risk. The Base burn already
      // happened, but we never SEND a doomed receive; the attestation stays reusable to retry.
      const sim = await cfg.connection.simulateTransaction(vtx, { sigVerify: false });
      if (sim.value.err) {
        const logs = (sim.value.logs || []).join("\n");
        if (/already in use|used.?nonce|AccountAlreadyInitialized/i.test(logs + JSON.stringify(sim.value.err))) return "ALREADY_MINTED";
        throw new Error("receive simulation FAILED (not sent): " + JSON.stringify(sim.value.err) + "\n" + logs);
      }
      try {
        const sig = await cfg.connection.sendTransaction(vtx);
        await confirmSig(cfg.connection, sig);
        return sig;
      } catch (e) {
        if (/used.?nonce|already/i.test(String(e))) return "ALREADY_MINTED";
        throw e;
      }
    },
  };

  function feeRecipientAta(): string | undefined {
    return cfg.feeRecipientUsdcAta ?? process.env.CCTP_FEE_RECIPIENT_ATA;
  }
}
