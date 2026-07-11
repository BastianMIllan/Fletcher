// Post-deploy Base wiring: point MirrorCard at the vault's Wormhole emitter (so it trusts the
// vault's settlement VAAs) and fund it with a little ETH for Wormhole message fees.
//   npx hardhat run scripts/finish-base.cjs --network base
try { require("dotenv").config(); } catch {}
const { ethers } = require("hardhat");

async function main() {
  const [signer] = await ethers.getSigners();
  const mirrorAddr = process.env.MIRROR_ADDR;
  const emitter = process.env.SOLANA_EMITTER;
  if (!mirrorAddr || !emitter) throw new Error("MIRROR_ADDR and SOLANA_EMITTER must be set in .env");

  const mirror = await ethers.getContractAt("MirrorCard", mirrorAddr, signer);
  let n = await signer.getNonce("latest");

  console.log("setSolanaEmitter ->", emitter);
  const tx1 = await mirror.setSolanaEmitter(emitter, { nonce: n++ });
  await tx1.wait();
  console.log("  ok:", tx1.hash);

  const fund = ethers.parseEther("0.005");
  console.log("funding MirrorCard with 0.005 ETH (Wormhole fees) ->", mirrorAddr);
  const tx2 = await signer.sendTransaction({ to: mirrorAddr, value: fund, nonce: n++ });
  await tx2.wait();
  console.log("  ok:", tx2.hash);

  const bal = await ethers.provider.getBalance(mirrorAddr);
  console.log("MirrorCard balance:", ethers.formatEther(bal), "ETH");
  console.log("\n✅ Base wiring complete.");
}
main().catch((e) => { console.error(e); process.exit(1); });
