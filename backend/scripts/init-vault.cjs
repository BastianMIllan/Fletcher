// One-time vault initialize() — sets the Config PDA (admin, authority, wormhole_core,
// base_emitter = MirrorCard as a 32-byte Wormhole emitter). REQUIRED after the program
// deploy or the vault is inert. Hand-built ix (no Anchor IDL tooling needed).
//
//   node scripts/init-vault.cjs            # dry run (prints everything, sends nothing)
//   RUN=1 node scripts/init-vault.cjs      # actually send
//
// Env:
//   SOLANA_RPC            mainnet RPC
//   VAULT_PROGRAM_ID      deployed vault program id (base58)
//   ADMIN_KEYPAIR         path to the admin/payer keypair json (becomes config.admin)
//   AUTHORITY             (opt) worker/orchestrator pubkey (config.authority). default=admin
//   WORMHOLE_CORE         (opt) default worm2ZoG2kUd4vFXhvjh93UUH596ayRfgQ2MgjNMTth
//   BASE_EMITTER          MirrorCard address (0x… 20-byte; left-padded to 32) OR a full 0x 32-byte
try { require("dotenv").config(); } catch { /* optional */ }
const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction,
} = require("@solana/web3.js");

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
function loadKp(path) { return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8")))); }
function emitter32(hex) {
  const h = hex.replace(/^0x/, "");
  if (h.length === 64) return Buffer.from(h, "hex");           // already 32 bytes
  if (h.length === 40) return Buffer.concat([Buffer.alloc(12), Buffer.from(h, "hex")]); // pad 20->32
  throw new Error(`BASE_EMITTER must be a 0x 20-byte or 32-byte hex, got ${hex}`);
}

async function main() {
  const RUN = process.env.RUN === "1";
  const conn = new Connection(need("SOLANA_RPC"), "confirmed");
  const programId = new PublicKey(need("VAULT_PROGRAM_ID"));
  const admin = loadKp(need("ADMIN_KEYPAIR"));
  const authority = new PublicKey(process.env.AUTHORITY || admin.publicKey.toBase58());
  const wormholeCore = new PublicKey(process.env.WORMHOLE_CORE || "worm2ZoG2kUd4vFXhvjh93UUH596ayRfgQ2MgjNMTth");
  const baseEmitter = emitter32(need("BASE_EMITTER"));

  const [configPda, bump] = PublicKey.findProgramAddressSync([Buffer.from("config")], programId);
  const disc = createHash("sha256").update("global:initialize").digest().subarray(0, 8);
  const data = Buffer.concat([disc, authority.toBuffer(), wormholeCore.toBuffer(), baseEmitter]);

  const ix = new TransactionInstruction({
    programId,
    keys: [
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: admin.publicKey, isSigner: true, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });

  console.log("── vault initialize() ──");
  console.log("  program:       ", programId.toBase58());
  console.log("  config PDA:    ", configPda.toBase58(), `(bump ${bump})`);
  console.log("  admin (signer):", admin.publicKey.toBase58());
  console.log("  authority:     ", authority.toBase58());
  console.log("  wormhole_core: ", wormholeCore.toBase58());
  console.log("  base_emitter:   0x" + baseEmitter.toString("hex"));

  const existing = await conn.getAccountInfo(configPda);
  if (existing) { console.log("\n⚠️  config PDA ALREADY initialized — nothing to do. Aborting (safe)."); return; }

  if (!RUN) { console.log("\nDRY RUN — set RUN=1 to send."); return; }
  const tx = new Transaction().add(ix);
  const sig = await conn.sendTransaction(tx, [admin]);
  await confirmSig(conn, sig);
  console.log("\n✅ initialized. tx:", sig);
}
main().catch((e) => { console.error("INIT FAILED:", e.message || e); process.exit(1); });
