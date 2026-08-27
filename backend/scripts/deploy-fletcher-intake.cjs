// Deploy the $FLETCHER Intake — a SECOND Intake.sol instance whose settlement token is the
// $FLETCHER ERC-20 (the contract's constructor is token-generic; the field is just named usdc).
// Powers the pay-with-$FLETCHER discount lane: token deposits tagged by sagaId, exactly-once
// sweep-xor-refund, in-kind refunds.
//
//   npx hardhat run scripts/deploy-fletcher-intake.cjs --network robinhood
//
// Env (NEVER repurpose the USDC env here — if a $FLETCHER address leaked into the worker's
// USDC the worker would treat 18dp tokens as 6dp USDG everywhere):
//   FLETCHER_INTAKE_TOKEN  token the intake holds (default: $FLETCHER on Robinhood Chain)
//   OWNER                  contract owner       (default: deployer)
//   TREASURY               operator to allow    (default: deployer — the worker signer)
//
// No feeRecipient is set: the lane always sweeps with fee=0 (the whole token deposit goes to
// the treasury; the margin discount is accounted off-chain from the quote).
//
// After deploy: set FLETCHER_INTAKE_ADDR on the worker (Render) — the frontend discovers the
// intake + token addresses from GET /fletcher-lane, no frontend env needed. The lane stays
// dark until FLETCHER_LANE is also set ("quote" then "1").
//
// ROLLBACK RULES (money-critical):
//   - To close the lane: unset FLETCHER_LANE ONLY. FLETCHER_INTAKE_ADDR must stay set for the
//     life of any in-flight fletcher saga, or the worker goes deaf to their deposits/refunds.
//   - NEVER redeploy a pre-lane BUILD while any payLane=fletcher saga is non-terminal: the old
//     FUND_RIP would sweep the USDG intake, swallow the "nothing" revert, and bridge treasury
//     USDG with no deposit behind it. Close the lane, wait for all fletcher sagas to settle,
//     then roll back.

const hre = require("hardhat");

const FLETCHER_TOKEN_DEFAULT = "0x5f18b02b8320ef1c5b7d7a5a8bad482a767f4716";

(async () => {
  const [deployer] = await hre.ethers.getSigners();
  const token = process.env.FLETCHER_INTAKE_TOKEN || FLETCHER_TOKEN_DEFAULT;
  const owner = process.env.OWNER || deployer.address;
  const operator = process.env.TREASURY || deployer.address;

  console.log(`network:  ${hre.network.name}`);
  console.log(`deployer: ${deployer.address}`);
  console.log(`token:    ${token} ($FLETCHER — NOT USDG, on purpose)`);
  console.log(`owner:    ${owner}`);
  console.log(`operator: ${operator}`);

  const Intake = await hre.ethers.getContractFactory("Intake");
  const intake = await Intake.deploy(owner, token);
  await intake.waitForDeployment();
  const addr = await intake.getAddress();
  console.log(`FletcherIntake deployed: ${addr}`);

  const tx = await intake.setOperator(operator, true);
  await tx.wait();
  console.log(`setOperator(${operator}, true) ✓`);
  console.log(`isOperator: ${await intake.isOperator(operator)}`);

  console.log(`\nnext steps:`);
  console.log(`  verify:   npx hardhat verify --network ${hre.network.name} ${addr} ${owner} ${token}`);
  console.log(`  worker:   FLETCHER_INTAKE_ADDR=${addr}  (+ FLETCHER_LANE=quote to open quoting)`);
  console.log(`  frontend: NEXT_PUBLIC_FLETCHER_INTAKE_ADDRESS=${addr}`);
})().catch((e) => {
  console.error("failed:", (e.message || String(e)).slice(0, 300));
  process.exit(1);
});
