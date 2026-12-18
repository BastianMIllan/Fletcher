// Across Solana (SVM) SpokePool deposit leg — the injected AcrossSolana used by across.live.ts
// for the Solana -> Robinhood direction (proceeds / sell payouts / refunds bridging back).
// Replaces cctp.solana.ts. Treasury Keypair is the depositor + signer; no vault program.
//
// Instruction spec VERIFIED three ways (across-protocol/contracts master `declare_id!` == this
// program id, a decoded live mainnet `deposit` tx, and the live State account):
//   program:      DLv3NggMiSaef97YCkew5xKUHDh13tVGZ7tydt3ZeAru
//   ix:           `deposit`  (NOT deposit_v3)  disc sha256("global:deposit")[0..8]
//   output_amount: [u8;32] BIG-ENDIAN (not u64!)
//   destination_chain_id: u64 LE = 4663 (the EVM chainId, NOT Across's synthetic Solana id)
//   REQUIRES: an SPL ApproveChecked to a per-deposit `delegate` PDA (keccak256(args)) IN THE
//             SAME TX before the deposit — the program pulls tokens via that delegate.
// The 11-account vector + arg layout below match the decoded live tx byte-for-byte.

import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction, SystemProgram, ComputeBudgetProgram } from "@solana/web3.js";
import { keccak256 } from "ethers";
import type { AcrossSolana } from "./across.live";
import { ACROSS_CHAIN_ID, TOKEN } from "./across";

const PROGRAM_ID = new PublicKey(process.env.ACROSS_SPOKE_SOLANA || "DLv3NggMiSaef97YCkew5xKUHDh13tVGZ7tydt3ZeAru");
const USDC_MINT = new PublicKey(process.env.SOLANA_USDC || "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const DEPOSIT_DISC = Buffer.from([242, 35, 198, 137, 82, 225, 242, 182]); // global:deposit

// ---- encoders (verified against the live tx) ----
const u64le = (n: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b; };
const u32le = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const u256be = (n: bigint) => Buffer.from(n.toString(16).padStart(64, "0"), "hex"); // output_amount [u8;32] BE
/** 20-byte EVM address -> right-aligned 32 bytes (12 zero bytes + address). */
const evmTo32 = (addr: string) => Buffer.concat([Buffer.alloc(12), Buffer.from(addr.replace(/^0x/, "").padStart(40, "0"), "hex")]);

/** Hand-derived associated token account (works for off-curve PDA owners too). */
function ata(mint: PublicKey, owner: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()], ASSOCIATED_TOKEN_PROGRAM_ID)[0];
}

/** SPL Token ApproveChecked (ix #13): data = [13][amount u64 LE][decimals u8]. */
function approveChecked(source: PublicKey, mint: PublicKey, delegate: PublicKey, owner: PublicKey, amount: bigint, decimals: number): TransactionInstruction {
  const data = Buffer.concat([Buffer.from([13]), u64le(amount), Buffer.from([decimals])]);
  return new TransactionInstruction({
    programId: TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: source, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: delegate, isSigner: false, isWritable: false },
      { pubkey: owner, isSigner: true, isWritable: false },
    ],
    data,
  });
}

export type AcrossSolanaConfig = {
  connection: Connection;
  treasury: Keypair;
  log?: (m: string) => void;
};

export function acrossSolana(cfg: AcrossSolanaConfig): AcrossSolana {
  const log = cfg.log ?? (() => {});
  const depositor = cfg.treasury.publicKey;
  const [statePda] = PublicKey.findProgramAddressSync([Buffer.from("state"), u64le(0n)], PROGRAM_ID);
  const [eventAuthority] = PublicKey.findProgramAddressSync([Buffer.from("__event_authority")], PROGRAM_ID);
  const vault = ata(USDC_MINT, statePda);
  const depositorAta = ata(USDC_MINT, depositor);

  return {
    recipientOwner: () => depositor.toBase58(),
    canFill: () => process.env.ACROSS_ROUTE_ENABLED === "1",

    /** Treasury's USDC balance (base units). Powers the FAST fill confirmation: an inbound
     *  Across fill credits this ATA within seconds, minutes before the status API reports it. */
    async usdcBalance(): Promise<bigint> {
      const bal = await cfg.connection.getTokenAccountBalance(depositorAta, "confirmed").catch(() => null);
      return BigInt(bal?.value?.amount ?? "0");
    },

    async deposit(input) {
      // Robinhood is the DESTINATION here (Solana USDC -> Robinhood USDG).
      const args = Buffer.concat([
        depositor.toBuffer(), // depositor
        evmTo32(input.recipientEvm), // recipient (treasury Robinhood addr)
        USDC_MINT.toBuffer(), // input_token (Solana USDC)
        evmTo32(TOKEN.robinhood), // output_token (USDG on Robinhood)
        u64le(input.inputAmount), // input_amount u64 LE
        u256be(input.outputAmount), // output_amount [u8;32] BE
        u64le(BigInt(ACROSS_CHAIN_ID.robinhood)), // destination_chain_id = 4663
        evmTo32(input.exclusiveRelayer || "0x0000000000000000000000000000000000000000"), // exclusive_relayer [u8;32]
        u32le(input.quoteTimestamp),
        u32le(input.fillDeadline),
        u32le(input.exclusivityDeadline),
        u32le(0), // message: empty Vec<u8>
      ]);

      // delegate PDA binds to the exact args (Ethereum keccak256, NOT sha256).
      const seedHash = Buffer.from(keccak256(args).slice(2), "hex");
      const [delegate] = PublicKey.findProgramAddressSync([Buffer.from("delegate"), seedHash], PROGRAM_ID);

      const approveIx = approveChecked(depositorAta, USDC_MINT, delegate, depositor, input.inputAmount, 6);
      const depositIx = new TransactionInstruction({
        programId: PROGRAM_ID,
        data: Buffer.concat([DEPOSIT_DISC, args]),
        keys: [
          { pubkey: depositor, isSigner: true, isWritable: true }, // signer
          { pubkey: statePda, isSigner: false, isWritable: true }, // state
          { pubkey: delegate, isSigner: false, isWritable: false }, // delegate
          { pubkey: depositorAta, isSigner: false, isWritable: true }, // depositor_token_account
          { pubkey: vault, isSigner: false, isWritable: true }, // vault (init_if_needed)
          { pubkey: USDC_MINT, isSigner: false, isWritable: false }, // mint
          { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
          { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
          { pubkey: eventAuthority, isSigner: false, isWritable: false },
          { pubkey: PROGRAM_ID, isSigner: false, isWritable: false },
        ],
      });

      const tx = new Transaction()
        .add(ComputeBudgetProgram.setComputeUnitLimit({ units: 350_000 }))
        .add(approveIx)
        .add(depositIx);
      const { blockhash } = await cfg.connection.getLatestBlockhash("confirmed");
      tx.recentBlockhash = blockhash;
      tx.feePayer = depositor;
      tx.sign(cfg.treasury);
      const sig = await cfg.connection.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
      await cfg.connection.confirmTransaction(sig, "confirmed");
      log(`across.solana deposit ${input.inputAmount} USDC -> Robinhood: ${sig}`);
      return { sig };
    },
  };
}
