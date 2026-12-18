// Derive the two cross-chain emitter values the deploy needs to wire. PURE computation
// (no RPC) — run it any time to get the exact bytes to pass on each side. Getting these
// wrong silently breaks settlement, so this is the canonical source.
//
//   node scripts/derive-emitters.cjs <SOLANA_VAULT_PROGRAM_ID> <BASE_MIRRORCARD_ADDRESS>
//
//   1) Solana vault Wormhole emitter = PDA(["emitter"], programId). The 32-byte pubkey
//      is what you pass to MirrorCard.setSolanaEmitter(bytes32) on Base.
//   2) Base emitter = the MirrorCard address left-padded to 32 bytes — what you pass to
//      the vault's initialize(base_emitter: [u8;32]) on Solana.

const { PublicKey } = require("@solana/web3.js");

function bytes32FromEvm(addr) {
  const hex = addr.replace(/^0x/, "").toLowerCase().padStart(64, "0");
  if (hex.length !== 64) throw new Error(`bad EVM address: ${addr}`);
  return "0x" + hex;
}

function main() {
  const [programIdStr, mirrorAddr] = process.argv.slice(2);
  if (!programIdStr || !mirrorAddr) {
    console.error("usage: node scripts/derive-emitters.cjs <SOLANA_VAULT_PROGRAM_ID> <BASE_MIRRORCARD_ADDRESS>");
    process.exit(2);
  }

  const programId = new PublicKey(programIdStr);
  const [emitter] = PublicKey.findProgramAddressSync([Buffer.from("emitter")], programId);
  const emitterBytes = emitter.toBytes();
  const emitterHex = "0x" + Buffer.from(emitterBytes).toString("hex");

  console.log("\nSolana vault emitter PDA (seeds = [\"emitter\"]):");
  console.log("  base58 :", emitter.toBase58());
  console.log("  bytes32:", emitterHex, "  <- MirrorCard.setSolanaEmitter(this)");

  console.log("\nBase emitter (MirrorCard address, left-padded to 32 bytes):");
  console.log("  bytes32:", bytes32FromEvm(mirrorAddr), "  <- vault initialize(base_emitter = this)");
  console.log("");
}

main();
