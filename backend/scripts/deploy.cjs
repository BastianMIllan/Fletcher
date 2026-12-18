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
  // meta.fletcher.cards died with the fletcher.cards domain (2026-08-30) and this default
  // quietly outlived it — the LIVE MirrorCard was still pointing at it until 2026-09-04, so
  // every external indexer (OpenSea included) saw broken metadata. The worker serves the real
  // thing at /meta/:tokenId; keep the fallback pointed somewhere that actually answers.
  const baseURI = process.env.BASE_URI || "https://fletcher-worker.onrender.com/meta/";

  const log = (k, v) => console.log(`  ${k.padEnd(18)} ${v}`);
  console.log(`\nDeploying FLETCHER contracts to "${network.name}" as ${deployer.address}\n`);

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

  // SettlementDesk — the verified contract users grant setApprovalForAll to, so the orchestrator
  // can escrow their mirror for a sell without users approving the raw treasury EOA.
  const SettlementDesk = await ethers.getContractFactory("SettlementDesk");
  const desk = await SettlementDesk.deploy(mirrorAddr, ov());
  await desk.waitForDeployment();
  const deskAddr = await desk.getAddress();
  log("SettlementDesk", deskAddr);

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
  await (await mirror.setMover(deskAddr, true, ov())).wait(); // SettlementDesk moves on the user's approval
  await (await desk.setOperator(treasury, true, ov())).wait(); // orchestrator drives the desk
  await (await intake.setOperator(treasury, true, ov())).wait(); // orchestrator sweeps/refunds
  await (await intake.setFeeRecipient(feeWallet, ov())).wait();

  // PROGRAMLESS FLETCHER: no Solana vault program => no Wormhole VAA settlement layer, so we
  // NEVER wire Wormhole. MirrorCard._publish() early-returns when wormhole==address(0), so
  // mint/escrow/transfer all work; only the on-chain settle/redeem publish stays inert (custody
  // is a treasury wallet reconciled off-chain). Only wire Wormhole if explicitly opted in.
  if (process.env.WIRE_WORMHOLE === "1" && process.env.WORMHOLE) {
    await (await mirror.setWormhole(process.env.WORMHOLE, Number(process.env.CONSISTENCY || "1"), ov())).wait();
    log("Wormhole (wired)", process.env.WORMHOLE);
    if (process.env.SOLANA_EMITTER) {
      await (await mirror.setSolanaEmitter(process.env.SOLANA_EMITTER, ov())).wait();
      log("SolanaEmitter set", process.env.SOLANA_EMITTER);
    }
  } else {
    console.log("\n  Wormhole: NOT wired (programless model — on-chain settle/redeem is inert, by design).");
  }

  console.log("\nDeployed + wired. Addresses:");
  const out = { network: network.name, usdc, mirror: mirrorAddr, marketplace: marketAddr, buyback: buybackAddr, intake: intakeAddr, settlementDesk: deskAddr };
  console.log(JSON.stringify(out, null, 2));
  console.log("\nPut these in .env:");
  console.log(`  USDC=${usdc}\n  MIRROR_ADDR=${mirrorAddr}\n  INTAKE_ADDR=${intakeAddr}\n  DESK_ADDR=${deskAddr}\n  MARKET_ADDR=${marketAddr}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
