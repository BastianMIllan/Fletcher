// SCALPERS Base-side deploy + wiring. Dry-runnable on a local network; the same
// script targets a real chain when run against a configured network.
//
//   Local dry run:   npx hardhat run scripts/deploy.cjs
//   Base mainnet:    USDC=0x8335... WORMHOLE=0x... TREASURY=0x... QUOTE_SIGNER=0x... \
//                    npx hardhat run scripts/deploy.cjs --network base
//
// On a network WITHOUT a USDC env it deploys MockUSDC (+ MockWormhole) so the whole
// wiring runs locally with no external dependencies. On mainnet, pass the real USDC +
// Wormhole core-bridge addresses via env and they are used as-is.
//
// Order: MirrorCard -> Marketplace -> Buyback -> Intake, then wire operators/movers/fee/
// wormhole. setSolanaEmitter is applied iff SOLANA_EMITTER (bytes32) is provided — derive
// it with scripts/derive-emitters.cjs after the vault program id is known.

const { ethers, network } = require("hardhat");

async function main() {
  const [deployer] = await ethers.getSigners();
  // Explicit nonce management: some RPCs (Alchemy under load) lag on the "pending" view and
  // hand the same nonce to two back-to-back txs -> "replacement transaction underpriced".
  // A manual counter from the confirmed nonce avoids that entirely.
  let _nonce = await deployer.getNonce("latest");
  const ov = () => ({ nonce: _nonce++ });
  const owner = process.env.OWNER || deployer.address;
  const treasury = process.env.TREASURY || deployer.address;
  const feeWallet = process.env.FEE_WALLET || treasury;
  const quoteSigner = process.env.QUOTE_SIGNER || treasury;
  const feeBps = Number(process.env.FEE_BPS || "0"); // no SCALPERS take rate on P2P sales
  const baseURI = process.env.BASE_URI || "https://meta.scalpers/";

  const log = (k, v) => console.log(`  ${k.padEnd(18)} ${v}`);
  console.log(`\nDeploying SCALPERS Base contracts to "${network.name}" as ${deployer.address}\n`);

  // USDC: real address on mainnet, else a fresh MockUSDC.
  let usdc = process.env.USDC;
  if (!usdc) {
    const MockUSDC = await ethers.getContractFactory("MockUSDC");
    const m = await MockUSDC.deploy();
    await m.waitForDeployment();
    usdc = await m.getAddress();
    log("MockUSDC", usdc);
  } else {
    log("USDC (given)", usdc);
  }

  const MirrorCard = await ethers.getContractFactory("MirrorCard");
  const mirror = await MirrorCard.deploy(owner, baseURI, ov());
  await mirror.waitForDeployment();
  const mirrorAddr = await mirror.getAddress();
  log("MirrorCard", mirrorAddr);

  const Marketplace = await ethers.getContractFactory("Marketplace");
  const market = await Marketplace.deploy(owner, mirrorAddr, usdc, feeWallet, feeBps, ov());
  await market.waitForDeployment();
  const marketAddr = await market.getAddress();
  log("Marketplace", marketAddr);

  const Buyback = await ethers.getContractFactory("Buyback");
  const buyback = await Buyback.deploy(owner, usdc, mirrorAddr, quoteSigner, treasury, ov());
  await buyback.waitForDeployment();
  const buybackAddr = await buyback.getAddress();
  log("Buyback", buybackAddr);

  const Intake = await ethers.getContractFactory("Intake");
  const intake = await Intake.deploy(owner, usdc, ov());
  await intake.waitForDeployment();
  const intakeAddr = await intake.getAddress();
  log("Intake", intakeAddr);

  // ---- wiring ----
  await (await mirror.setMarketplace(marketAddr, ov())).wait(); // marketplace becomes a mover
  // NOTE (capital model A, 2026-06-04): the on-chain Buyback "float desk" is NOT
  // allowlisted as a mover. Instant-sell is the CC-buyback-funded SELL saga (sell the real
  // card back to CC → bridge proceeds → pay the user — no house float). Buyback.sol is kept
  // for reference/optional future use but stays INERT unless explicitly re-enabled:
  //   // await (await mirror.setMover(buybackAddr, true)).wait();
  await (await mirror.setOperator(treasury, true, ov())).wait(); // orchestrator mints
  // The treasury is the instant-sell ESCROW agent: the SELL saga's first step is
  // transferFrom(user -> treasury), which MirrorCard only allows for movers (and, per
  // OZ v5 _checkAuthorized, additionally needs the user's one-time setApprovalForAll —
  // the frontend prompts that before the first sell). Missing this line is why the first
  // real third-party sell ever attempted reverted on mainnet (2026-06-10).
  await (await mirror.setMover(treasury, true, ov())).wait(); // orchestrator escrows for sells
  await (await intake.setOperator(treasury, true, ov())).wait(); // orchestrator sweeps/refunds
  await (await intake.setFeeRecipient(feeWallet, ov())).wait();

  // Wormhole core bridge: real address on mainnet, else a MockWormhole for local runs.
  let wormhole = process.env.WORMHOLE;
  if (!wormhole) {
    const MockWormhole = await ethers.getContractFactory("MockWormhole");
    const w = await MockWormhole.deploy();
    await w.waitForDeployment();
    wormhole = await w.getAddress();
    log("MockWormhole", wormhole);
  } else {
    log("Wormhole (given)", wormhole);
  }
  await (await mirror.setWormhole(wormhole, Number(process.env.CONSISTENCY || "1"), ov())).wait();

  // The canonical Solana vault emitter — only set once the vault program id is known.
  if (process.env.SOLANA_EMITTER) {
    await (await mirror.setSolanaEmitter(process.env.SOLANA_EMITTER, ov())).wait();
    log("SolanaEmitter set", process.env.SOLANA_EMITTER);
  } else {
    console.log("\n  NOTE: SOLANA_EMITTER not set — run scripts/derive-emitters.cjs after the");
    console.log("        vault is deployed, then call mirror.setSolanaEmitter(<bytes32>).");
  }

  console.log("\nDeployed + wired. Addresses:");
  const out = { network: network.name, usdc, mirror: mirrorAddr, marketplace: marketAddr, buyback: buybackAddr, intake: intakeAddr, wormhole };
  console.log(JSON.stringify(out, null, 2));
  console.log("\nBase emitter for the vault's initialize(base_emitter):");
  console.log("  " + ethers.zeroPadValue(mirrorAddr, 32));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
