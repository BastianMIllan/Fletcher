// SCALPERS HYPER PACK deploy + wiring (additive — does NOT touch the core stack).
//
//   Local dry run:      npx hardhat run scripts/deploy-hyperpack.cjs
//   Robinhood mainnet:  USDC=0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168 \
//                       HYPER_KEEPER=1 HYPER_KEEPER_ADDR=<worker address> \
//                       npx hardhat run scripts/deploy-hyperpack.cjs --network robinhood
//   Base mainnet (VRF): USDC=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 \
//                       VRF_COORDINATOR=0xd5D517aBE5cF79B7e95eC98dB0f0277788aFF634 \
//                       VRF_KEY_HASH=0x... VRF_SUB_ID=... \
//                       npx hardhat run scripts/deploy-hyperpack.cjs --network base
//
//   (Robinhood Chain has no Chainlink VRF, so HYPER_KEEPER=1 uses the KeeperRandomnessProvider's
//    block-hash publicResolve path — grind-proof for Hyper's concurrent entries. USDC = the USDG
//    stablecoin on Robinhood Chain. Swap to a real VRF later via hyper.setProvider once one lands.)
//
// Pieces (in deploy order):
//   HyperPack   — the game (USDC prize pool, lock-before-roll solvency).
//   Randomness  — ChainlinkVrfProvider iff VRF_* env is set, else MockRandomnessProvider
//                 (local runs only — NEVER ship the mock to mainnet). A FRESH provider
//                 instance per game: the provider allows exactly one consumer.
//
// Launch tiers (blended edge: $5 tier is the 80%-RTP hook, 70% RTP above):
//   1: $5   -> $25 pack   @ 16%   (pokemon_25)
//   2: $20  -> $50 pack   @ 28%   (pokemon_50)
//   3: $50  -> $100 pack  @ 35%   (firegrass_100)
//   4: $100 -> $250 pack  @ 28%   (pokemon_250)
//   5: $300 -> $1000 pack @ 21%   (pokemon_1000)
//
// Post-deploy ops:
//   1. vrf.chain.link: add the new ChainlinkVrfProvider as a consumer on the subscription.
//   2. owner: hyper.seed(...) — recommended ~2x pack cost per tier you open (the contract
//      refuses entries a tier can't pay; an unseeded tier just shows "pool refilling").
//   3. tiers 4/5 can launch paused (setTierPaused) until the pool grows into them.
//   4. worker env: HYPERPACK_ADDR=<game> (+ VAULT_ADDRESS already set) to start fulfillment.

const { ethers, network } = require("hardhat");

const U = (n) => BigInt(Math.round(n * 1_000_000)); // dollars -> 6-decimal USDC

const TIERS = [
  { id: 1, entry: U(5), pack: U(25), ppm: 160_000, perDay: 0 },
  { id: 2, entry: U(20), pack: U(50), ppm: 280_000, perDay: 0 },
  { id: 3, entry: U(50), pack: U(100), ppm: 350_000, perDay: 0 },
  { id: 4, entry: U(100), pack: U(250), ppm: 280_000, perDay: 0 },
  { id: 5, entry: U(300), pack: U(1000), ppm: 210_000, perDay: 0 },
];

async function main() {
  const [deployer] = await ethers.getSigners();
  let _nonce = await deployer.getNonce("latest");
  const ov = () => ({ nonce: _nonce++ });
  const owner = process.env.OWNER || deployer.address;
  const treasury = process.env.TREASURY || deployer.address;

  const log = (k, v) => console.log(`  ${k.padEnd(22)} ${v}`);
  console.log(`\nDeploying SCALPERS HYPER PACK to "${network.name}" as ${deployer.address}\n`);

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

  const Game = await ethers.getContractFactory("HyperPack");
  const game = await Game.deploy(owner, usdcAddr, ov());
  await game.waitForDeployment();
  const gameAddr = await game.getAddress();
  log("HyperPack", gameAddr);

  // Randomness backend, in priority order:
  //   HYPER_KEEPER=1  -> KeeperRandomnessProvider on the block-hash publicResolve path. Use on chains
  //                      without Chainlink VRF (e.g. Robinhood Chain). Hyper's many concurrent entries
  //                      make an ordered commit-reveal keeper grindable, so the hyper keeper resolves
  //                      each roll from the FUTURE BLOCK HASH alone (no operator reveal) — grind-proof.
  //   VRF_* set       -> ChainlinkVrfProvider (production VRF where available).
  //   else            -> MockRandomnessProvider (local dry runs only).
  const isLocal = network.name === "hardhat" || network.name === "localhost";
  let providerAddr;
  if (process.env.HYPER_KEEPER === "1") {
    const keeperAddr = process.env.HYPER_KEEPER_ADDR || treasury; // the worker that triggers publicResolve
    const prb = Number(process.env.HYPER_PUBLIC_RESOLVE_BLOCKS || 4); // blocks to wait before resolving
    const Keeper = await ethers.getContractFactory("KeeperRandomnessProvider");
    const kp = await Keeper.deploy(owner, keeperAddr, ethers.ZeroHash, ov());
    await kp.waitForDeployment();
    providerAddr = await kp.getAddress();
    await (await kp.setConsumer(gameAddr, ov())).wait();
    await (await kp.setPublicResolveBlocks(prb, ov())).wait();
    log("KeeperRandomnessProvider", providerAddr);
    log("  keeper (resolves)", keeperAddr);
    log("  publicResolveBlocks", prb);
    console.log("  NOTE: Hyper resolves via the block-hash publicResolve path — grind-proof for concurrent entries.");
  } else if (process.env.VRF_COORDINATOR && process.env.VRF_KEY_HASH && process.env.VRF_SUB_ID) {
    const Vrf = await ethers.getContractFactory("ChainlinkVrfProvider");
    const vrf = await Vrf.deploy(owner, process.env.VRF_COORDINATOR, process.env.VRF_KEY_HASH, BigInt(process.env.VRF_SUB_ID), ov());
    await vrf.waitForDeployment();
    providerAddr = await vrf.getAddress();
    await (await vrf.setConsumer(gameAddr, ov())).wait();
    log("ChainlinkVrfProvider", providerAddr);
    console.log("  NOTE: add this provider as a consumer on the VRF subscription (vrf.chain.link).");
  } else {
    if (!isLocal) throw new Error(`refusing to deploy MockRandomnessProvider to ${network.name} — set HYPER_KEEPER=1 (or VRF_* env)`);
    const Mock = await ethers.getContractFactory("MockRandomnessProvider");
    const mock = await Mock.deploy(ov());
    await mock.waitForDeployment();
    providerAddr = await mock.getAddress();
    log("MockRandomness (LOCAL)", providerAddr);
  }

  // ---- wiring ----
  await (await game.setProvider(providerAddr, ov())).wait();
  await (await game.setOperator(treasury, true, ov())).wait(); // engine: collectWin + free entries
  await (await game.setFulfiller(treasury, ov())).wait(); //      collected wins fund rips from here
  for (const t of TIERS) {
    await (await game.setTier(t.id, t.entry, t.pack, t.ppm, t.perDay, ov())).wait();
  }
  // Launch gate: only the tiers in HYPER_OPEN_TIERS accept entries; the rest are DEFINED but paused,
  // so nobody can enter them directly (draining a thin pool) — open them later with
  // setTierPaused(id, false), no redeploy. Default: only tier 1. Keep in sync with the frontend's
  // NEXT_PUBLIC_HYPER_LIVE_TIERS.
  const openTiers = new Set((process.env.HYPER_OPEN_TIERS || "1").split(",").map((s) => Number(s.trim())).filter(Boolean));
  for (const t of TIERS) {
    if (!openTiers.has(t.id)) await (await game.setTierPaused(t.id, true, ov())).wait();
  }
  console.log(`  wired: provider + operator/fulfiller(treasury) + 5 tiers (open: ${[...openTiers].join(", ")}, rest paused)`);

  console.log("\nDeployed + wired. Addresses:");
  const out = { network: network.name, usdc: usdcAddr, game: gameAddr, randomness: providerAddr };
  console.log(JSON.stringify(out, null, 2));
  console.log("\nEnv for the worker + frontend:");
  console.log(`  HYPERPACK_ADDR=${gameAddr}`);
  console.log(`  HYPER_PROVIDER_ADDR=${providerAddr}`);
  if (process.env.HYPER_KEEPER === "1") console.log("  HYPER_KEEPER_ENABLED=1   (runs the block-hash resolver worker)");
  console.log(`  NEXT_PUBLIC_HYPERPACK_ADDRESS=${gameAddr}`);
  console.log("\nRemember: seed the pool before opening tiers — entries revert 'pool refilling' until it can pay.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
