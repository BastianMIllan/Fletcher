// SCALPERS X bot deposit rail deploy + wiring (additive — does NOT touch the core stack).
//
//   Local dry run:   npx hardhat run scripts/deploy-xbot.cjs
//   Base mainnet:    INTAKE_ADDR=0x... USDC=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 \
//                    TREASURY=0x... npx hardhat run scripts/deploy-xbot.cjs --network base
//
// One piece:
//   XBotIntake — the bot's pull-and-deposit rail. A linked user grants it a USDC allowance
//   (their cap, changeable any time); on a tweet-rip the bot operator pulls the pack price
//   and deposits it into the EXISTING Intake under the sagaId, so tweet-rips ride the same
//   saga rail (sweep/refund invariants included) as browser rips.
//
// Post-deploy ops:
//   1. worker env: XBOT_INTAKE_ADDR=<address> (turns the X bot's money path on).
//   2. frontend env: NEXT_PUBLIC_XBOT_INTAKE_ADDR=<address> (the /link page approval target).
//   3. The operator is the worker's treasury signer — set automatically below.

const { ethers, network } = require("hardhat");

async function main() {
  const [deployer] = await ethers.getSigners();
  let _nonce = await deployer.getNonce("latest");
  const ov = () => ({ nonce: _nonce++ });
  const owner = process.env.OWNER || deployer.address;
  const treasury = process.env.TREASURY || deployer.address;

  const log = (k, v) => console.log(`  ${k.padEnd(22)} ${v}`);
  console.log(`\nDeploying SCALPERS XBotIntake to "${network.name}" as ${deployer.address}\n`);

  // USDC: the live address on a real network, else a fresh mock for a local dry run.
  let usdcAddr = network.name === "hardhat" ? undefined : process.env.USDC;
  if (!usdcAddr) {
    const USDC = await ethers.getContractFactory("MockUSDC");
    const u = await USDC.deploy(ov());
    await u.waitForDeployment();
    usdcAddr = await u.getAddress();
    log("MockUSDC (fresh)", usdcAddr);
  } else {
    log("USDC (given)", usdcAddr);
  }

  // Intake: the live address on a real network, else a fresh one for a local dry run.
  let intakeAddr = network.name === "hardhat" ? undefined : process.env.INTAKE_ADDR;
  if (!intakeAddr) {
    const Intake = await ethers.getContractFactory("Intake");
    const i = await Intake.deploy(owner, usdcAddr, ov());
    await i.waitForDeployment();
    intakeAddr = await i.getAddress();
    log("Intake (fresh)", intakeAddr);
  } else {
    log("Intake (given)", intakeAddr);
  }

  const Bot = await ethers.getContractFactory("XBotIntake");
  const bot = await Bot.deploy(owner, usdcAddr, intakeAddr, ov());
  await bot.waitForDeployment();
  const botAddr = await bot.getAddress();
  log("XBotIntake", botAddr);

  // The worker's treasury signer is the bot operator — it pulls + deposits on tweet-rips.
  await (await bot.setOperator(treasury, true, ov())).wait();
  console.log(`  wired: bot.setOperator(${treasury})`);

  console.log("\nDeployed + wired. Addresses:");
  const out = { network: network.name, usdc: usdcAddr, intake: intakeAddr, xbotIntake: botAddr };
  console.log(JSON.stringify(out, null, 2));
  console.log("\nEnv for the worker + frontend:");
  console.log(`  XBOT_INTAKE_ADDR=${botAddr}`);
  console.log(`  NEXT_PUBLIC_XBOT_INTAKE_ADDR=${botAddr}`);
  console.log("\nUsers opt in from the /link page: link X account + approve USDC to the");
  console.log("XBotIntake (the allowance is their cap — raise/lower/revoke any time).");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
