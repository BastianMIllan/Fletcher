// FLETCHER PASS deploy — the NFT that IS the hourly-giveaway ticket (additive — touches
// nothing else in the stack).
//
//   Local dry run:       npx hardhat run scripts/deploy-pass.cjs
//   Forked rehearsal:    FORK_RH=1 npx hardhat run scripts/deploy-pass.cjs
//   Robinhood mainnet:   npx hardhat run scripts/deploy-pass.cjs --network robinhood
//
// The contract (FletcherPass.sol):
//   ERC721 "Fletcher Pass" / FPASS, 2222 max supply, ids 1..2222 sequential.
//   45,000 $FLETCHER per mint, pulled via transferFrom straight to the PROCEEDS wallet
//   inside mint — the contract never custodies funds, and PROCEEDS is immutable.
//   No per-wallet cap (product decision); 1..50 per tx. Art ships later: deploy with a
//   placeholder BASE_URI, setBaseURI when the art lands, freezeMetadata to lock forever.
//
// Env (all optional — defaults are the real mainnet values):
//   FLETCHER  — $FLETCHER ERC-20 (default: live token). On the in-process hardhat
//               network a mainnet address has no code, so a fresh mock is deployed for
//               dry runs instead (mirrors deploy-slabz.cjs).
//   PROCEEDS  — where mint payments land (IMMUTABLE after deploy — check it twice).
//   BASE_URI  — initial metadata root (placeholder is fine; owner-settable until frozen).
//   OWNER     — contract owner (setBaseURI/freezeMetadata); default: deployer.
//
// Post-deploy ops:
//   1. When the art lands:  pass.setBaseURI("ipfs://<cid>/")  then, once verified,
//      pass.freezeMetadata()  (ONE-WAY — only after eyeballing tokenURI(1) on chain).
//   2. worker env:    GIVEAWAY_PASS_ADDR=<pass>   (hourly holder snapshot, 1 Pass = 1 ticket)
//   3. frontend env:  NEXT_PUBLIC_PASS_ADDRESS=<pass>
//   4. Verify: npx hardhat verify --network robinhood <pass> <owner> <fletcher> <proceeds> "<baseURI>"

const { ethers, network } = require("hardhat");

// Live mainnet defaults (Robinhood Chain, chainId 4663). Checksummed on purpose: `fletcher` and
// `proceeds` are IMMUTABLE in the contract — a mistyped all-lowercase address would deploy cleanly
// and brick the money path forever, but ethers rejects a bad mixed-case checksum at getAddress().
const FLETCHER_MAINNET = "0x5f18b02B8320Ef1C5B7d7a5A8BAd482a767f4716";
const PROCEEDS_DEFAULT = "0xa292bB9914a76C1bdA8026b3FcE595917bf21222";
const BASE_URI_DEFAULT = "https://meta.fletcher.fun/pass/"; // placeholder — setBaseURI when art lands

async function main() {
  const [deployer] = await ethers.getSigners();
  let _nonce = await deployer.getNonce("latest");
  const ov = () => ({ nonce: _nonce++ });
  // getAddress throws on a checksum-invalid address — both feed IMMUTABLE constructor args.
  const owner = ethers.getAddress(process.env.OWNER || deployer.address);
  const proceeds = ethers.getAddress(process.env.PROCEEDS || PROCEEDS_DEFAULT);
  const baseURI = process.env.BASE_URI || BASE_URI_DEFAULT;

  const log = (k, v) => console.log(`  ${k.padEnd(22)} ${v}`);
  console.log(`\nDeploying FLETCHER PASS to "${network.name}" as ${deployer.address}\n`);

  // $FLETCHER: the live address on a real network, else a fresh mock for a local dry run.
  // (On the in-process hardhat network the mainnet address has no code and every call
  // against it would be a silent no-op, so ignore it there — same rule as deploy-slabz.)
  let fletcherAddr = network.name === "hardhat" && !process.env.FORK_RH ? undefined : ethers.getAddress(process.env.FLETCHER || FLETCHER_MAINNET);
  if (!fletcherAddr) {
    const Mock = await ethers.getContractFactory("MockUSDC"); // any mintable ERC-20 works for a dry run
    const m = await Mock.deploy(ov());
    await m.waitForDeployment();
    fletcherAddr = await m.getAddress();
    log("FLETCHER (mock)", fletcherAddr);
  } else {
    // `fletcher` is immutable: a codeless address here would deploy cleanly and every mint would
    // revert forever with no on-chain fix. Refuse to deploy against an address with no contract.
    const code = await ethers.provider.getCode(fletcherAddr);
    if (code === "0x") throw new Error(`FLETCHER ${fletcherAddr} has no code on "${network.name}" — refusing to deploy`);
    log("FLETCHER (given)", fletcherAddr);
  }
  log("PROCEEDS (immutable)", proceeds);
  log("OWNER", owner);
  log("BASE_URI", baseURI);

  const Pass = await ethers.getContractFactory("FletcherPass");
  const pass = await Pass.deploy(owner, fletcherAddr, proceeds, baseURI, ov());
  await pass.waitForDeployment();
  const passAddr = await pass.getAddress();
  log("FletcherPass", passAddr);

  console.log("\nDeployed. Addresses:");
  const out = { network: network.name, fletcher: fletcherAddr, proceeds, owner, pass: passAddr, baseURI };
  console.log(JSON.stringify(out, null, 2));

  console.log("\nPost-deploy ops:");
  console.log(`  1. Art lands:    pass.setBaseURI("ipfs://<cid>/")  then verify tokenURI(1), then`);
  console.log(`                   pass.freezeMetadata()   (ONE-WAY — no unfreeze)`);
  console.log(`  2. worker env:   GIVEAWAY_PASS_ADDR=${passAddr}`);
  console.log(`  3. frontend env: NEXT_PUBLIC_PASS_ADDRESS=${passAddr}`);
  console.log(`  4. verify:       npx hardhat verify --network robinhood ${passAddr} ${owner} ${fletcherAddr} ${proceeds} "${baseURI}"`);
  console.log("\nMint UX reminder: minters must approve 45,000 $FLETCHER x qty to the Pass contract first.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
