// Seed the HyperPack prize pool. Run AFTER deploy-hyperpack.cjs. Moves USDG from the caller's wallet
// into the game contract — an entry can only be taken once the pool already covers its pack
// (lock-before-roll), so an unseeded tier just shows "pool refilling". Recommended seed: at least ~2x
// the pack cost of every tier you want open, plus a buffer for variance.
//
//   HYPERPACK_ADDR=0x<game> USDC=0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168 SEED_USD=1000 \
//     npx hardhat run scripts/seed-hyperpack.cjs --network robinhood

const { ethers } = require("hardhat");

async function main() {
  const [signer] = await ethers.getSigners();
  const gameAddr = process.env.HYPERPACK_ADDR;
  const usdcAddr = process.env.USDC;
  const usd = Number(process.env.SEED_USD || "0");
  const amount = BigInt(Math.round(usd * 1_000_000)); // USDG is 6-decimal
  if (!gameAddr || !usdcAddr || amount <= 0n) throw new Error("set HYPERPACK_ADDR, USDC, and SEED_USD (>0)");

  const usdc = new ethers.Contract(
    usdcAddr,
    [
      "function approve(address,uint256) returns (bool)",
      "function allowance(address,address) view returns (uint256)",
      "function balanceOf(address) view returns (uint256)",
    ],
    signer,
  );
  const hyper = new ethers.Contract(gameAddr, ["function seed(uint256)"], signer);

  const bal = await usdc.balanceOf(signer.address);
  console.log(`Seeding ${usd} USDG into HyperPack ${gameAddr}`);
  console.log(`  from ${signer.address} (wallet holds ${Number(bal) / 1e6} USDG)`);
  if (bal < amount) throw new Error(`insufficient USDG: have ${Number(bal) / 1e6}, need ${usd}`);

  const cur = await usdc.allowance(signer.address, gameAddr);
  if (cur < amount) {
    console.log("  approving USDG...");
    await (await usdc.approve(gameAddr, amount)).wait();
  }
  console.log("  seeding...");
  await (await hyper.seed(amount)).wait();
  const pool = await usdc.balanceOf(gameAddr);
  console.log(`Done. Pool balance is now ${Number(pool) / 1e6} USDG.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
