// SCALPERS SLABZ scratch deploy + wiring (additive — does NOT touch the core stack).
//
//   Local dry run:   npx hardhat run scripts/deploy-slabz.cjs
//   Base mainnet:    MIRROR_ADDR=0x... USDC=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 \
//                    VRF_COORDINATOR=0xd5D517aBE5cF79B7e95eC98dB0f0277788aFF634 \
//                    VRF_KEY_HASH=0x... VRF_SUB_ID=... \
//                    npx hardhat run scripts/deploy-slabz.cjs --network base
//
// Pieces (in deploy order):
//   PrizeVault   — MirrorCard escrow for the prize rack. Slabz gets its OWN vault instance:
//                  PrizeVault binds to exactly ONE game via setGame, so the Grail vault
//                  cannot be shared. Must be allowlisted as a MirrorCard mover.
//   SlabzScratch — the game ($10 tickets, lock-before-roll against the front rack card).
//   Randomness   — ChainlinkVrfProvider iff VRF_* env is set, else MockRandomnessProvider
//                  (local runs only — NEVER ship the mock to mainnet). A FRESH provider
//                  instance per game: the provider allows exactly one consumer.
//
// Launch economics: $10 ticket vs ~$150 prize cards at 50,000 ppm (1 in 20) ≈ 75% RTP.
//
// Post-deploy ops:
//   1. vrf.chain.link: add the new ChainlinkVrfProvider as a consumer on the subscription.
//   2. Stock the rack (per prize card, sponsor = whoever holds the mirror):
//        sponsor: mirror.setApprovalForAll(<vault>, true)        (one-time)
//        sponsor: vault.deposit(<tokenId>)                       (card must be Free)
//        owner:   game.stockPrize(<tokenId>, 150_000_000, 50_000) (~$150 @ 1-in-20)
//      The rack refuses tickets while empty ("rack empty") — stock before announcing.
//   3. worker env: SLABZ_ADDRESS=<game> to serve GET /slabz + start the randomness keeper.

const { ethers, network } = require("hardhat");

const U = (n) => BigInt(Math.round(n * 1_000_000)); // dollars -> 6-decimal USDC

const TICKET_PRICE = U(10); // flat $10 launch price

async function main() {
  const [deployer] = await ethers.getSigners();
  let _nonce = await deployer.getNonce("latest");
  const ov = () => ({ nonce: _nonce++ });
  const owner = process.env.OWNER || deployer.address;
  const treasury = process.env.TREASURY || deployer.address;

  const log = (k, v) => console.log(`  ${k.padEnd(22)} ${v}`);
  console.log(`\nDeploying SCALPERS SLABZ scratch to "${network.name}" as ${deployer.address}\n`);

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

  // A FRESH vault for slabz — PrizeVault binds to one game, the Grail vault is taken.
  const Vault = await ethers.getContractFactory("PrizeVault");
  const vault = await Vault.deploy(owner, mirrorAddr, ov());
  await vault.waitForDeployment();
  const vaultAddr = await vault.getAddress();
  log("PrizeVault (slabz)", vaultAddr);

  const Game = await ethers.getContractFactory("SlabzScratch");
  const game = await Game.deploy(owner, usdcAddr, vaultAddr, ov());
  await game.waitForDeployment();
  const gameAddr = await game.getAddress();
  log("SlabzScratch", gameAddr);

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
  await (await game.setOperator(treasury, true, ov())).wait(); // engine submits free tickets
  await (await game.setTicketPrice(TICKET_PRICE, ov())).wait(); // $10 flat (explicit, even though it's the default)
  console.log("  wired: vault.setGame + game.setProvider + game.setOperator(treasury) + $10 ticket");

  // The vault must be a MirrorCard mover (escrow agent, like the marketplace) — needs the
  // MirrorCard owner key (the deployer on our mainnet setup).
  const mirror = await ethers.getContractAt("MirrorCard", mirrorAddr);
  await (await mirror.setMover(vaultAddr, true, ov())).wait();
  console.log("  wired: mirror.setMover(vault)");

  console.log("\nDeployed + wired. Addresses:");
  const out = { network: network.name, mirror: mirrorAddr, usdc: usdcAddr, vault: vaultAddr, game: gameAddr, randomness: providerAddr };
  console.log(JSON.stringify(out, null, 2));
  console.log("\nEnv for the worker + frontend:");
  console.log(`  SLABZ_ADDRESS=${gameAddr}`);
  console.log(`  SLABZ_VAULT_ADDR=${vaultAddr}`);
  console.log(`  NEXT_PUBLIC_SLABZ_ADDRESS=${gameAddr}`);
  console.log("\nStock the rack before announcing (per ~$150 prize card @ 1-in-20 ≈ 75% RTP):");
  console.log(`  sponsor: mirror.setApprovalForAll(${vaultAddr}, true)   (one-time)`);
  console.log(`  sponsor: vault.deposit(<tokenId>)`);
  console.log(`  owner:   game.stockPrize(<tokenId>, 150_000_000, 50_000)`);
  console.log("Remember: an empty rack refuses tickets ('rack empty') — never the other way around.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
