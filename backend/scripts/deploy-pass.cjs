// FLETCHPALS deploy — the NFT that IS the hourly-giveaway ticket (additive — touches
// nothing else in the stack).
//
//   Local dry run:       npx hardhat run scripts/deploy-pass.cjs
//   Forked rehearsal:    FORK_RH=1 npx hardhat run scripts/rehearse-pass.cjs   (real $FLETCHER)
//   Robinhood mainnet:   npx hardhat run scripts/deploy-pass.cjs --network robinhood
//
// The contract (Fletchpals.sol):
//   ERC721 "FLETCHPALS" / PALS, 2222 max supply, ids 1..2222 sequential, 1..50 per tx,
//   no per-wallet cap. TWO payment lanes, both repriceable at any time by the owner through
//   setPrices(ethPrice, fletcherPrice): ETH (default 0.004) and $FLETCHER (default 45,000).
//   A price of 0 closes that lane — that is the pause switch. Payments accumulate IN the
//   contract; the owner sweeps them with withdrawETH / withdrawERC20.
//   Marketplace-ready: tokenURI = baseURI + id, contractURI() for the collection card, and
//   ERC-2981 royalties (5% to the owner at deploy — retarget with setRoyalty before listing).
//
// Env (all optional — defaults are the real mainnet values):
//   FLETCHER        — $FLETCHER ERC-20 (default: live token). IMMUTABLE. On the in-process
//                     hardhat network a mainnet address has no code, so a fresh mock is
//                     deployed for dry runs instead (mirrors deploy-slabz.cjs).
//   ETH_PRICE       — per-Pass price in ETH (default 0.004). Repriceable later.
//   FLETCHER_PRICE  — per-Pass price in whole $FLETCHER (default 45000). Repriceable later.
//   BASE_URI        — metadata root, tokenURI = BASE_URI + id (placeholder is fine).
//   CONTRACT_URI    — collection-level metadata JSON for marketplaces.
//   OWNER           — prices, withdrawals, metadata, royalties. Default: deployer.
//                     THIS IS A TREASURY KEY — it controls the money. Not a throwaway.
//
// Post-deploy ops:
//   1. Royalties:    pass.setRoyalty(<treasury>, <bps>)   (500 = 5%)
//   2. Art lands:    pass.setBaseURI("ipfs://<cid>/")  then, once tokenURI(1) checks out on
//                    chain,  pass.freezeMetadata()  (ONE-WAY — locks baseURI AND contractURI)
//   3. worker env:   GIVEAWAY_PASS_ADDR=<pass>   (hourly holder snapshot)
//   4. frontend env: NEXT_PUBLIC_PASS_ADDRESS=<pass>
//   5. Verify (args in constructor order — see the printed command at the end)

const { ethers, network } = require("hardhat");

// Live mainnet defaults (Robinhood Chain, chainId 4663). `fletcher` is IMMUTABLE in the contract,
// so it is checksummed on purpose: a mistyped all-lowercase address would deploy cleanly and brick
// the $FLETCHER lane forever, but ethers rejects a bad mixed-case checksum at getAddress().
const FLETCHER_MAINNET = "0x5f18b02B8320Ef1C5B7d7a5A8BAd482a767f4716";
const ETH_PRICE_DEFAULT = "0.004";
const FLETCHER_PRICE_DEFAULT = "45000";
const BASE_URI_DEFAULT = "ipfs://QmdtmExJhoyQ4xzuY45AMtP1TbMNPwEKwQNKe5LvoyYYqA/"; // pinned "unrevealed" JSONs, files named 1..2222 with no extension
const CONTRACT_URI_DEFAULT = ""; // no collection.json pinned yet — empty beats advertising a dead URL; set it with set-uris-pass.cjs once it exists

async function main() {
  const [deployer] = await ethers.getSigners();
  let _nonce = await deployer.getNonce("latest");
  const ov = () => ({ nonce: _nonce++ });
  const owner = ethers.getAddress(process.env.OWNER || deployer.address);
  const ethPrice = ethers.parseEther(process.env.ETH_PRICE || ETH_PRICE_DEFAULT);
  const fletcherPrice = ethers.parseEther(process.env.FLETCHER_PRICE || FLETCHER_PRICE_DEFAULT);
  const baseURI = process.env.BASE_URI || BASE_URI_DEFAULT;
  const contractURI = process.env.CONTRACT_URI || CONTRACT_URI_DEFAULT;

  const log = (k, v) => console.log(`  ${k.padEnd(22)} ${v}`);
  console.log(`\nDeploying FLETCHPALS to "${network.name}" as ${deployer.address}\n`);

  // $FLETCHER: the live address on a real network, else a fresh mock for a local dry run.
  // (On the in-process hardhat network the mainnet address has no code and every call against it
  // would be a silent no-op, so ignore it there — same rule as deploy-slabz.)
  let fletcherAddr = network.name === "hardhat" && !process.env.FORK_RH ? undefined : ethers.getAddress(process.env.FLETCHER || FLETCHER_MAINNET);
  if (!fletcherAddr) {
    const Mock = await ethers.getContractFactory("MockUSDC"); // any mintable ERC-20 works for a dry run
    const m = await Mock.deploy(ov());
    await m.waitForDeployment();
    fletcherAddr = await m.getAddress();
    log("FLETCHER (mock)", fletcherAddr);
  } else {
    // `fletcher` is immutable: a codeless address here would deploy cleanly and every $FLETCHER
    // mint would revert forever with no on-chain fix. Refuse to deploy against one.
    const code = await ethers.provider.getCode(fletcherAddr);
    if (code === "0x") throw new Error(`FLETCHER ${fletcherAddr} has no code on "${network.name}" — refusing to deploy`);
    log("FLETCHER (given)", fletcherAddr);
  }
  log("OWNER (treasury key)", owner);
  log("ETH_PRICE", `${ethers.formatEther(ethPrice)} ETH`);
  log("FLETCHER_PRICE", `${ethers.formatEther(fletcherPrice)} $FLETCHER`);
  log("BASE_URI", baseURI);
  log("CONTRACT_URI", contractURI);

  const Pass = await ethers.getContractFactory("Fletchpals");
  const pass = await Pass.deploy(owner, fletcherAddr, ethPrice, fletcherPrice, baseURI, contractURI, ov());
  await pass.waitForDeployment();
  const passAddr = await pass.getAddress();
  log("Fletchpals", passAddr);

  console.log("\nDeployed. Addresses:");
  const out = {
    network: network.name,
    fletcher: fletcherAddr,
    owner,
    pass: passAddr,
    ethPrice: ethers.formatEther(ethPrice),
    fletcherPrice: ethers.formatEther(fletcherPrice),
    baseURI,
    contractURI,
  };
  console.log(JSON.stringify(out, null, 2));

  console.log("\nPost-deploy ops:");
  console.log(`  1. Royalties:    pass.setRoyalty(<treasury>, 500)   (500 = 5%; deploy set 5% -> owner)`);
  console.log(`  2. Art lands:    pass.setBaseURI("ipfs://<cid>/")  then verify tokenURI(1), then`);
  console.log(`                   pass.freezeMetadata()   (ONE-WAY — no unfreeze)`);
  console.log(`  3. worker env:   GIVEAWAY_PASS_ADDR=${passAddr}`);
  console.log(`  4. frontend env: NEXT_PUBLIC_PASS_ADDRESS=${passAddr}`);
  console.log(
    `  5. verify:       npx hardhat verify --network robinhood ${passAddr} ${owner} ${fletcherAddr} ${ethPrice} ${fletcherPrice} "${baseURI}" "${contractURI}"`,
  );
  console.log("\nReprice any time:  pass.setPrices(<wei>, <fletcher base units>)   — 0 closes that lane.");
  console.log("Sweep the money:   pass.withdrawETH(<to>) / pass.withdrawERC20(<token>, <to>)");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
