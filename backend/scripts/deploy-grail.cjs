// SCALPERS Grail Break deploy + wiring (additive — does NOT touch the core stack).
//
//   Local dry run:   npx hardhat run scripts/deploy-grail.cjs
//   Base mainnet:    MIRROR_ADDR=0x... [SCALPERS_TOKEN=0x...] \
//                    VRF_COORDINATOR=0xd5D517aBE5cF79B7e95eC98dB0f0277788aFF634 \
//                    VRF_KEY_HASH=0x... VRF_SUB_ID=... \
//                    npx hardhat run scripts/deploy-grail.cjs --network base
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

  // $SCALPERS: an existing token (must support burnFrom) or a fresh fixed-supply one.
  let tokenAddr = process.env.SCALPERS_TOKEN;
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

  // Randomness: real Chainlink VRF v2.5 when configured, mock otherwise (local only).
  let providerAddr;
  if (process.env.VRF_COORDINATOR && process.env.VRF_KEY_HASH && process.env.VRF_SUB_ID) {
    const Vrf = await ethers.getContractFactory("ChainlinkVrfProvider");
    const vrf = await Vrf.deploy(owner, process.env.VRF_COORDINATOR, process.env.VRF_KEY_HASH, BigInt(process.env.VRF_SUB_ID), ov());
    await vrf.waitForDeployment();
    providerAddr = await vrf.getAddress();
    await (await vrf.setConsumer(gameAddr, ov())).wait();
    log("ChainlinkVrfProvider", providerAddr);
    console.log("  NOTE: add this provider as a consumer on the VRF subscription (vrf.chain.link).");
  } else {
    if (network.name === "base") throw new Error("refusing to deploy MockRandomnessProvider to Base mainnet — set VRF_* env");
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
  console.log(`  SCALPERS_TOKEN=${tokenAddr}`);
  console.log(`  NEXT_PUBLIC_GRAIL_ADDRESS=${gameAddr}`);
  console.log(`  NEXT_PUBLIC_SCALPERS_TOKEN=${tokenAddr}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
