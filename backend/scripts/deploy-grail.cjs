// FLETCHER Grail Break deploy + wiring (additive — does NOT touch the core stack).
//
//   Local dry run:      npx hardhat run scripts/deploy-grail.cjs
//   Robinhood mainnet:  MIRROR_ADDR=0x95f0... FLETCHER_TOKEN=0x5f18b02b8320ef1c5b7d7a5a8bad482a767f4716 \
//                       GRAIL_KEEPER=1 GRAIL_KEEPER_ADDR=<worker address> \
//                       npx hardhat run scripts/deploy-grail.cjs --network robinhood
//
//   ($FLETCHER is a verified AgentTokenV4 with a real burnFrom, so the burn game works as-is.
//    Robinhood Chain has no Chainlink VRF, so GRAIL_KEEPER=1 uses commit-reveal keeper randomness;
//    the grail keeper worker arms the commitment on first boot. Swap to a real VRF later via
//    game.setProvider once one is available on the chain.)
//
// Pieces (in deploy order):
//   SCALPERSToken — deployed fresh iff SCALPERS_TOKEN is not given (fixed supply to
//                   TOKEN_DISTRIBUTOR or the deployer). If the token launches elsewhere
//                   it just needs burnFrom (ERC20Burnable).
//   PrizeVault    — MirrorCard escrow; must be allowlisted as a mover.
//   GrailBreak    — the game; needs a randomness provider before a round can open.
//   Randomness    — ChainlinkVrfProvider iff VRF_* env is set, else MockRandomnessProvider
//                   (local runs only — NEVER ship the mock to mainnet).
//
// Post-deploy ops for VRF (manual, on vrf.chain.link): create a v2.5 subscription,
// fund it (native ETH), and add the ChainlinkVrfProvider address as a consumer.
//
// Round open checklist (per round):
//   1. founder: mirror.setApprovalForAll(vault, true)   (one-time)
//   2. founder: vault.deposit(prizeTokenId)             ("Prize already vaulted")
//   3. owner:   game.createGame(prizeTokenId, hitCostTokens, ppm, maxHits, perWallet)
//      hitCostTokens = $5 / TWAP($SCALPERS), frozen for the round.

const { ethers, network } = require("hardhat");

async function main() {
  const [deployer] = await ethers.getSigners();
  let _nonce = await deployer.getNonce("latest");
  const ov = () => ({ nonce: _nonce++ });
  const owner = process.env.OWNER || deployer.address;
  const treasury = process.env.TREASURY || deployer.address;

  const log = (k, v) => console.log(`  ${k.padEnd(22)} ${v}`);
  console.log(`\nDeploying SCALPERS Grail Break to "${network.name}" as ${deployer.address}\n`);

  // MirrorCard: the live address on a real network, else a fresh one for a local dry run.
  // (.env carries the mainnet MIRROR_ADDR — on the in-process hardhat network that address
  // has no code and every call against it would be a silent no-op, so ignore it there.)
  let mirrorAddr = network.name === "hardhat" ? undefined : process.env.MIRROR_ADDR;
  if (!mirrorAddr) {
    const MirrorCard = await ethers.getContractFactory("MirrorCard");
    const m = await MirrorCard.deploy(owner, "https://meta.scalpers/", ov());
    await m.waitForDeployment();
    mirrorAddr = await m.getAddress();
    log("MirrorCard (fresh)", mirrorAddr);
  } else {
    log("MirrorCard (given)", mirrorAddr);
  }

  // The burn token: an existing token that supports burnFrom (FLETCHER on Robinhood Chain — verified
  // AgentTokenV4 with real burn/burnFrom) or a fresh fixed-supply one for local runs.
  let tokenAddr = process.env.FLETCHER_TOKEN || process.env.SCALPERS_TOKEN;
  if (!tokenAddr) {
    const supply = ethers.parseEther(process.env.SCALPERS_SUPPLY || "1000000000"); // 1B default
    const distributor = process.env.TOKEN_DISTRIBUTOR || treasury;
    const Token = await ethers.getContractFactory("SCALPERSToken");
    const token = await Token.deploy(distributor, supply, ov());
    await token.waitForDeployment();
    tokenAddr = await token.getAddress();
    log("SCALPERSToken (fresh)", `${tokenAddr} (supply ${ethers.formatEther(supply)} -> ${distributor})`);
  } else {
    log("SCALPERS (given)", tokenAddr);
  }

  const Vault = await ethers.getContractFactory("PrizeVault");
  const vault = await Vault.deploy(owner, mirrorAddr, ov());
  await vault.waitForDeployment();
  const vaultAddr = await vault.getAddress();
  log("PrizeVault", vaultAddr);

  const Game = await ethers.getContractFactory("GrailBreak");
  const game = await Game.deploy(owner, tokenAddr, vaultAddr, ov());
  await game.waitForDeployment();
  const gameAddr = await game.getAddress();
  log("GrailBreak", gameAddr);

  // Randomness backend, in priority order:
  //   GRAIL_KEEPER=1  -> KeeperRandomnessProvider (commit-reveal + future block hash). Use on chains
  //                      without Chainlink VRF, e.g. Robinhood Chain. The grail keeper worker arms the
  //                      commitment on first boot, so we deploy with an empty (zero) commitment.
  //   VRF_* set       -> ChainlinkVrfProvider (production VRF where available).
  //   else            -> MockRandomnessProvider (local dry runs only).
  const isLocal = network.name === "hardhat" || network.name === "localhost";
  let providerAddr;
  if (process.env.GRAIL_KEEPER === "1") {
    const keeperAddr = process.env.GRAIL_KEEPER_ADDR || treasury; // the worker that delivers reveals
    const Keeper = await ethers.getContractFactory("KeeperRandomnessProvider");
    const kp = await Keeper.deploy(owner, keeperAddr, ethers.ZeroHash, ov());
    await kp.waitForDeployment();
    providerAddr = await kp.getAddress();
    await (await kp.setConsumer(gameAddr, ov())).wait();
    log("KeeperRandomnessProvider", providerAddr);
    log("  keeper (fulfills)", keeperAddr);
    console.log("  NOTE: the grail keeper worker arms the commitment on first boot (setCommitment).");
  } else if (process.env.VRF_COORDINATOR && process.env.VRF_KEY_HASH && process.env.VRF_SUB_ID) {
    const Vrf = await ethers.getContractFactory("ChainlinkVrfProvider");
    const vrf = await Vrf.deploy(owner, process.env.VRF_COORDINATOR, process.env.VRF_KEY_HASH, BigInt(process.env.VRF_SUB_ID), ov());
    await vrf.waitForDeployment();
    providerAddr = await vrf.getAddress();
    await (await vrf.setConsumer(gameAddr, ov())).wait();
    log("ChainlinkVrfProvider", providerAddr);
    console.log("  NOTE: add this provider as a consumer on the VRF subscription (vrf.chain.link).");
  } else {
    if (!isLocal) throw new Error(`refusing to deploy MockRandomnessProvider to ${network.name} — set GRAIL_KEEPER=1 (or VRF_* env)`);
    const Mock = await ethers.getContractFactory("MockRandomnessProvider");
    const mock = await Mock.deploy(ov());
    await mock.waitForDeployment();
    providerAddr = await mock.getAddress();
    log("MockRandomness (LOCAL)", providerAddr);
  }

  // ---- wiring ----
  await (await vault.setGame(gameAddr, ov())).wait();
  await (await game.setProvider(providerAddr, ov())).wait();
  await (await game.setOperator(treasury, true, ov())).wait(); // engine submits free entries
  console.log("  wired: vault.setGame + game.setProvider + game.setOperator(treasury)");

  // The vault must be a MirrorCard mover (escrow agent, like the marketplace) — needs the
  // MirrorCard owner key (the deployer on our mainnet setup).
  const mirror = await ethers.getContractAt("MirrorCard", mirrorAddr);
  await (await mirror.setMover(vaultAddr, true, ov())).wait();
  console.log("  wired: mirror.setMover(vault)");

  console.log("\nDeployed + wired. Addresses:");
  const out = { network: network.name, mirror: mirrorAddr, token: tokenAddr, vault: vaultAddr, game: gameAddr, randomness: providerAddr };
  console.log(JSON.stringify(out, null, 2));
  console.log("\nEnv for the worker + frontend:");
  console.log(`  GRAIL_GAME_ADDR=${gameAddr}`);
  console.log(`  GRAIL_VAULT_ADDR=${vaultAddr}`);
  console.log(`  GRAIL_PROVIDER_ADDR=${providerAddr}`);
  console.log(`  FLETCHER_TOKEN=${tokenAddr}`);
  if (process.env.GRAIL_KEEPER === "1") console.log("  GRAIL_KEEPER_ENABLED=1   (arms + runs the keeper worker)");
  console.log(`  NEXT_PUBLIC_GRAIL_ADDRESS=${gameAddr}`);
  console.log(`  NEXT_PUBLIC_FLETCHER_TOKEN=${tokenAddr}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
