// Integration: HyperPack resolved by the KeeperRandomnessProvider's block-hash publicResolve path
// (the Robinhood-Chain randomness backend, since there's no Chainlink VRF). Proves the seam the unit
// tests don't cover: publicResolve(id) -> IRandomnessConsumer(game).fulfillRandomness(id, word), with
// the word derived on-chain from blockhash(reqBlock+1) — grind-proof and operator-independent.

const { expect } = require("chai");
const { ethers, network } = require("hardhat");

const U = (n) => BigInt(Math.round(n * 1_000_000)); // dollars -> 6-decimal USDC

const mine = async (n) => {
  for (let i = 0; i < n; i++) await network.provider.send("evm_mine");
};

// Deploy HyperPack wired to a real KeeperRandomnessProvider (consumer = game), one $5 tier, seeded pool.
async function setup(publicResolveBlocks = 2) {
  const [owner, keeper, alice, bob, rando] = await ethers.getSigners();

  const USDC = await ethers.getContractFactory("MockUSDC");
  const usdc = await USDC.deploy();
  await usdc.waitForDeployment();

  const Game = await ethers.getContractFactory("HyperPack");
  const game = await Game.deploy(owner.address, await usdc.getAddress());
  await game.waitForDeployment();

  const Kp = await ethers.getContractFactory("KeeperRandomnessProvider");
  const kp = await Kp.deploy(owner.address, keeper.address, ethers.ZeroHash);
  await kp.waitForDeployment();

  await game.setProvider(await kp.getAddress());
  await kp.setConsumer(await game.getAddress());
  await kp.setPublicResolveBlocks(publicResolveBlocks);
  await game.setOperator(owner.address, true);
  await game.setFulfiller(owner.address);
  await game.setTier(1, U(5), U(25), 160_000, 0); // $5 -> $25 @ 16%

  await usdc.mint(owner.address, U(10_000));
  await usdc.connect(owner).approve(await game.getAddress(), ethers.MaxUint256);
  await game.connect(owner).seed(U(10_000));

  for (const p of [alice, bob]) {
    await usdc.mint(p.address, U(1000));
    await usdc.connect(p).approve(await game.getAddress(), ethers.MaxUint256);
  }
  return { usdc, game, kp, owner, keeper, alice, bob, rando };
}

describe("HyperPack + KeeperRandomnessProvider (block-hash publicResolve) integration", function () {
  it("an entry resolves to a terminal Win/Loss via publicResolve", async () => {
    const { game, kp, alice } = await setup(2);
    await game.connect(alice).enter(1); // entryId 1, requestId 1
    expect((await game.entries(1)).status).to.equal(1n); // Pending
    await mine(3); // blockhash(reqBlock+1) now available, past the 2-block delay
    await kp.publicResolve(1);
    expect([2n, 3n]).to.include((await game.entries(1)).status); // Lost or Won — no longer Pending
  });

  it("publicResolve is permissionless — anyone can trigger it, not just the keeper", async () => {
    const { game, kp, alice, rando } = await setup(2);
    await game.connect(alice).enter(1);
    await mine(3);
    await expect(kp.connect(rando).publicResolve(1)).to.not.be.reverted;
    expect((await game.entries(1)).status).to.not.equal(1n);
  });

  it("rejects resolution before the block delay ('too soon')", async () => {
    const { game, kp, alice } = await setup(30);
    await game.connect(alice).enter(1);
    await expect(kp.publicResolve(1)).to.be.revertedWith("too soon");
  });

  it("concurrent entries resolve independently and each exactly once (no double-fulfill)", async () => {
    const { game, kp, alice, bob } = await setup(2);
    await game.connect(alice).enter(1); // requestId 1
    await game.connect(bob).enter(1); //   requestId 2
    await mine(3);
    await kp.publicResolve(1);
    await kp.publicResolve(2);
    expect((await game.entries(1)).status).to.not.equal(1n);
    expect((await game.entries(2)).status).to.not.equal(1n);
    await expect(kp.publicResolve(1)).to.be.revertedWith("bad id"); // already done — can't re-roll
  });

  it("Won is collectable, Lost is not — the keeper outcome drives the payout gate", async () => {
    const { game, kp, alice, owner } = await setup(2);
    await game.connect(alice).enter(1);
    await mine(3);
    await kp.publicResolve(1);
    if ((await game.entries(1)).status === 3n) {
      await expect(game.connect(owner).collectWin(1)).to.not.be.reverted;
    } else {
      await expect(game.connect(owner).collectWin(1)).to.be.revertedWith("not collectable");
    }
  });
});
