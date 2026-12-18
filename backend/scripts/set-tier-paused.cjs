// Open or pause a Hyper tier (owner-only). No funds move — just flips the tier's entry gate.
//   HYPERPACK_ADDR=0x<game> TIER=2 PAUSED=false npx hardhat run scripts/set-tier-paused.cjs --network robinhood
const { ethers } = require("hardhat");

async function main() {
  const gAddr = process.env.HYPERPACK_ADDR;
  const tier = Number(process.env.TIER);
  const paused = String(process.env.PAUSED).toLowerCase() === "true";
  if (!gAddr || !Number.isInteger(tier) || tier < 1) throw new Error("set HYPERPACK_ADDR and TIER (>=1), PAUSED=true|false");

  const g = await ethers.getContractAt("HyperPack", gAddr);
  console.log(`Setting tier ${tier} paused=${paused} on ${gAddr} ...`);
  await (await g.setTierPaused(tier, paused)).wait();

  const t = await g.tiers(tier);
  const open = await g.tierOpen(tier);
  const free = Number(await g.freeBalance()) / 1e6;
  console.log(`tier ${tier}: exists=${t.exists} paused=${t.paused} play=$${Number(t.entryCostUsdc) / 1e6} pack=$${Number(t.packCostUsdc) / 1e6}`);
  console.log(`tierOpen(${tier}): ${open[0]} "${open[1]}" | pool free balance: $${free}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
