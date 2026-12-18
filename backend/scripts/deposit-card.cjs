// deposit_card — vault the freshly-pulled NFT into the [b"vault"] PDA and create the
// Card PDA ([b"card", mint]) that EVERY downstream vault op (set_owner, list, redeem,
// accept_offer) depends on. Authority-gated (signer must == config.authority).
// Hand-built ix (no Anchor IDL needed). Mirrors init-vault.cjs.
//
//   node scripts/deposit-card.cjs           # dry run
//   RUN=1 node scripts/deposit-card.cjs     # send
//
// Env:
//   SOLANA_RPC            mainnet RPC
//   VAULT_PROGRAM_ID      deployed vault program id
//   AUTHORITY_KEYPAIR     path to the treasury/orchestrator keypair json (== config.authority)
//   MINT                  the pulled NFT mint (base58)
//   OWNER_EVM             Base owner who controls the mirror (0x… 20-byte)
//   BASE_TOKEN_ID         mirror token id (uint, decimal)
//   SOURCE_TOKEN          (opt) ATA holding the NFT. default = ATA(mint, authority)
const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } = require("@solana/web3.js");

const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

// HTTP-poll confirmation (works on RPCs without WebSocket subscriptions, e.g. Alchemy Solana).
async function confirmSig(conn, sig) {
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
function need(k) { const v = process.env[k]; if (!v) throw new Error(`missing env: ${k}`); return v; }
function loadKp(p) { return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8")))); }
function evm20(hex) {
  const h = hex.replace(/^0x/, "");
  if (h.length !== 40) throw new Error(`OWNER_EVM must be a 0x 20-byte address, got ${hex}`);
  return Buffer.from(h, "hex");
}
function u64le(n) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; }
function ata(owner, mint) {
  return PublicKey.findProgramAddressSync(
    [owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()], ATA_PROGRAM_ID
  )[0];
}

async function main() {
  const RUN = process.env.RUN === "1";
  const conn = new Connection(need("SOLANA_RPC"), "confirmed");
  const programId = new PublicKey(need("VAULT_PROGRAM_ID"));
  const authority = loadKp(need("AUTHORITY_KEYPAIR"));
  const mint = new PublicKey(need("MINT"));
  const ownerEvm = evm20(need("OWNER_EVM"));
  const baseTokenId = need("BASE_TOKEN_ID");

  const [config] = PublicKey.findProgramAddressSync([Buffer.from("config")], programId);
  const [card] = PublicKey.findProgramAddressSync([Buffer.from("card"), mint.toBuffer()], programId);
  const [vaultAuthority] = PublicKey.findProgramAddressSync([Buffer.from("vault")], programId);
  const sourceToken = process.env.SOURCE_TOKEN ? new PublicKey(process.env.SOURCE_TOKEN) : ata(authority.publicKey, mint);
  const vaultToken = ata(vaultAuthority, mint);

  const disc = createHash("sha256").update("global:deposit_card").digest().subarray(0, 8);
  const data = Buffer.concat([disc, ownerEvm, u64le(baseTokenId)]);

  // account order MUST match DepositCard<'info> in lib.rs exactly
  const keys = [
    { pubkey: config, isSigner: false, isWritable: false },
    { pubkey: authority.publicKey, isSigner: true, isWritable: true },
    { pubkey: mint, isSigner: false, isWritable: false },
    { pubkey: card, isSigner: false, isWritable: true },
    { pubkey: vaultAuthority, isSigner: false, isWritable: false },
    { pubkey: sourceToken, isSigner: false, isWritable: true },
    { pubkey: vaultToken, isSigner: false, isWritable: true },
    { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: ATA_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
  ];
  const ix = new TransactionInstruction({ programId, keys, data });

  console.log("── deposit_card ──");
  console.log("  program:        ", programId.toBase58());
  console.log("  config PDA:     ", config.toBase58());
  console.log("  authority:      ", authority.publicKey.toBase58());
  console.log("  mint:           ", mint.toBase58());
  console.log("  card PDA:       ", card.toBase58());
  console.log("  vault PDA:      ", vaultAuthority.toBase58());
  console.log("  source ATA:     ", sourceToken.toBase58());
  console.log("  vault ATA:      ", vaultToken.toBase58());
  console.log("  owner_evm:       0x" + ownerEvm.toString("hex"));
  console.log("  base_token_id:  ", baseTokenId);

  const existing = await conn.getAccountInfo(card);
  if (existing) { console.log("\n⚠️  Card PDA already exists — already vaulted. Aborting (safe)."); return; }
  if (!RUN) { console.log("\nDRY RUN — set RUN=1 to send."); return; }
  const tx = new Transaction().add(ix);
  const sig = await conn.sendTransaction(tx, [authority]);
  await confirmSig(conn, sig);
  console.log("\n✅ card vaulted. tx:", sig);
}
main().catch((e) => { console.error("DEPOSIT_CARD FAILED:", e.message || e); process.exit(1); });
