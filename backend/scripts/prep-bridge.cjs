// Prep for the $1 CCTP test: ensure the treasury's Solana USDC ATA exists (the mint target),
// and dump the on-chain TokenMessenger pubkeys so we can identify the fee_recipient.
try { require("dotenv").config(); } catch {}
const { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } = require("@solana/web3.js");

const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const USDC_SOL = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const TMM = new PublicKey("CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe");

function solKp(secret) {
  const s = (secret || "").trim();
  const b = s.startsWith("[") ? Uint8Array.from(JSON.parse(s)) : require("bs58").decode(s);
  return Keypair.fromSecretKey(b);
}
const ata = (owner, mint) => PublicKey.findProgramAddressSync([owner.toBytes(), TOKEN_PROGRAM.toBytes(), mint.toBytes()], ATA_PROGRAM)[0];
async function confirmSig(conn, sig) {
  for (let i = 0; i < 45; i++) {
    const st = (await conn.getSignatureStatuses([sig])).value[0];
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) {
      if (st.err) throw new Error("tx failed: " + JSON.stringify(st.err));
      return;
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error("timeout " + sig);
}

(async () => {
  const conn = new Connection(process.env.SOLANA_RPC, "confirmed");
  const treasury = solKp(process.env.SOLANA_TREASURY_SECRET);
  console.log("treasury:          ", treasury.publicKey.toBase58());
  const tAta = ata(treasury.publicKey, USDC_SOL);
  console.log("treasury USDC ATA: ", tAta.toBase58());

  const exists = await conn.getAccountInfo(tAta);
  if (exists) {
    console.log("  -> already exists ✓");
  } else {
    console.log("  -> creating it (CreateIdempotent)...");
    const ix = new TransactionInstruction({
      programId: ATA_PROGRAM,
      keys: [
        { pubkey: treasury.publicKey, isSigner: true, isWritable: true },
        { pubkey: tAta, isSigner: false, isWritable: true },
        { pubkey: treasury.publicKey, isSigner: false, isWritable: false },
        { pubkey: USDC_SOL, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false },
      ],
      data: Buffer.from([1]),
    });
    const tx = new Transaction().add(ix);
    const { blockhash } = await conn.getLatestBlockhash();
    tx.recentBlockhash = blockhash;
    tx.feePayer = treasury.publicKey;
    tx.sign(treasury);
    const sig = await conn.sendRawTransaction(tx.serialize());
    await confirmSig(conn, sig);
    console.log("  -> created ✓ tx", sig);
  }

  const tmPda = PublicKey.findProgramAddressSync([Buffer.from("token_messenger")], TMM)[0];
  console.log("\nTokenMessenger PDA:", tmPda.toBase58());
  const tm = await conn.getAccountInfo(tmPda);
  if (!tm) { console.log("  (not found?!)"); return; }
  console.log("  size:", tm.data.length, "bytes — candidate pubkeys (fee_recipient is one of these):");
  for (let off = 8; off + 32 <= tm.data.length; off += 8) {
    try {
      const pk = new PublicKey(tm.data.subarray(off, off + 32));
      const aiAta = ata(pk, USDC_SOL);
      console.log(`  off ${String(off).padStart(3)}: ${pk.toBase58()}   (its USDC ATA: ${aiAta.toBase58()})`);
    } catch { /* not a valid pubkey window */ }
  }
})().catch((e) => { console.error(e); process.exit(1); });
