// $SCALPERS token-only deploy. No tax, no max wallet, no blacklist, no owner —
// full supply minted once to the distributor and issuance is over.
//
//   Local dry run:   npx hardhat run scripts/deploy-token.cjs
//   Base mainnet:    npx hardhat run scripts/deploy-token.cjs --network base
//
// Env (all optional):
//   SCALPERS_SUPPLY     whole tokens, default 1000000000 (1B, 18 decimals)
//   TOKEN_DISTRIBUTOR   receives the full supply, default the deployer
//   KEEP_OWNER=1        skip the automatic renounceOwnership() so you can do it
//                       later as a public tx (the owner controls nothing either way)
//
// After deploy: verify on Basescan, seed the Uniswap pool from the distributor
// wallet, then lock the LP tokens (UNCX / Team Finance).

const { ethers, network } = require("hardhat");

async function main() {
  const [deployer] = await ethers.getSigners();

  const supply = ethers.parseEther(process.env.SCALPERS_SUPPLY || "1000000000");
  const distributor = process.env.TOKEN_DISTRIBUTOR || deployer.address;

  console.log(`\nDeploying Scalpers (SCALPERS) to "${network.name}" as ${deployer.address}`);
  console.log(`  supply       ${ethers.formatEther(supply)}`);
  console.log(`  distributor  ${distributor}\n`);

  const Token = await ethers.getContractFactory("SCALPERSToken");
  const token = await Token.deploy(distributor, supply);
  await token.waitForDeployment();
  const addr = await token.getAddress();

  console.log(`  SCALPERSToken  ${addr}`);

  if (process.env.KEEP_OWNER) {
    console.log(`  owner          ${deployer.address} (KEEP_OWNER set — renounce later with token.renounceOwnership())`);
  } else {
    await (await token.renounceOwnership()).wait();
    console.log(`  owner          ${await token.owner()} (renounced)`);
  }

  console.log(`\nVerify:  npx hardhat verify --network ${network.name} ${addr} ${distributor} ${supply}`);
  console.log(`Env:     SCALPERS_TOKEN=${addr}`);
  console.log(`         NEXT_PUBLIC_SCALPERS_TOKEN=${addr}`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
