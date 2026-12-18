const { expect } = require("chai");
const { ethers } = require("hardhat");

const U = (n) => BigInt(Math.round(n * 1_000_000)); // dollars -> 6-decimal USDC
const DAY = 24 * 60 * 60;

// Launch config: blended edge (the $5 tier is the 80%-RTP hook; 70% RTP above).
const TIERS = [
  { id: 1, entry: U(5), pack: U(25), ppm: 160_000 },
  { id: 2, entry: U(20), pack: U(50), ppm: 280_000 },
  { id: 3, entry: U(50), pack: U(100), ppm: 350_000 },
  { id: 4, entry: U(100), pack: U(250), ppm: 280_000 },
  { id: 5, entry: U(300), pack: U(1000), ppm: 210_000 },
];

async function deploy() {
  const [owner, operator, fulfiller, alice, bob, carol] = await ethers.getSigners();

  const USDC = await ethers.getContractFactory("MockUSDC");
  const usdc = await USDC.deploy();
  await usdc.waitForDeployment();

  const Game = await ethers.getContractFactory("HyperPack");
  const game = await Game.deploy(owner.address, await usdc.getAddress());
  await game.waitForDeployment();

  const Rng = await ethers.getContractFactory("MockRandomnessProvider");
  const rng = await Rng.deploy();
  await rng.waitForDeployment();

  await game.setProvider(await rng.getAddress());
  await game.setOperator(operator.address, true);
  await game.setFulfiller(fulfiller.address);
  for (const t of TIERS) await game.setTier(t.id, t.entry, t.pack, t.ppm, 0);

  for (const p of [alice, bob, carol]) {
    await usdc.mint(p.address, U(100_000));
    await usdc.connect(p).approve(await game.getAddress(), ethers.MaxUint256);
  }

  return { usdc, game, rng, owner, operator, fulfiller, alice, bob, carol };
}

/// Deploy + seed the pool so every tier is open.
async function seeded(amountUsd = 5000) {
  const d = await deploy();
  await d.usdc.mint(d.owner.address, U(amountUsd));
  await d.usdc.connect(d.owner).approve(await d.game.getAddress(), ethers.MaxUint256);
  await d.game.connect(d.owner).seed(U(amountUsd));
  return d;
}

const balanceOfGame = async (d) => d.usdc.balanceOf(await d.game.getAddress());

describe("HyperPack — tiers + admin", function () {
  it("setTier guards: zero costs, bad ppm; tierOpen reports missing tier", async () => {
    const { game } = await deploy();
    await expect(game.setTier(9, 0, U(25), 160_000, 0)).to.be.revertedWith("entry=0");
    await expect(game.setTier(9, U(5), 0, 160_000, 0)).to.be.revertedWith("pack=0");
    await expect(game.setTier(9, U(5), U(25), 0, 0)).to.be.revertedWith("bad ppm");
    await expect(game.setTier(9, U(5), U(25), 1_000_001, 0)).to.be.revertedWith("bad ppm");
    expect((await game.tierOpen(9))[1]).to.equal("no tier");
  });

  it("a tier re-tune never moves a live ticket (odds/cost frozen at entry)", async () => {
    const { game, rng, alice } = await seeded();
    await game.connect(alice).enter(1);
    await game.setTier(1, U(5), U(25), 1, 0); // house panic-nerfs odds to ~0%
    await rng.fulfill(1, 159_999); // old odds: 159999 < 160000 → still a win
    expect((await game.entries(1)).status).to.equal(3n); // Won
    expect((await game.entries(1)).winChancePpm).to.equal(160_000);
  });

  it("only owner can touch the levers", async () => {
    const { game, alice } = await deploy();
    await expect(game.connect(alice).setTier(1, U(5), U(25), 160_000, 0)).to.be.reverted;
    await expect(game.connect(alice).skim(alice.address, 1)).to.be.reverted;
    await expect(game.connect(alice).setAllPaused(true)).to.be.reverted;
    await expect(game.connect(alice).setFulfiller(alice.address)).to.be.reverted;
  });
});

describe("HyperPack — solvency (the no-float guarantee)", function () {
  it("an entry is rejected unless the pool already covers its pack: 'pool refilling'", async () => {
    const { game, alice } = await deploy(); // unseeded: pool = $0
    // tier 1: alice's own $5 counts, but $5 < $25 pack → reject
    await expect(game.connect(alice).enter(1)).to.be.revertedWith("pool refilling");
    expect((await game.tierOpen(1))[1]).to.equal("pool refilling");
  });

  it("the player's own entry cost counts toward covering their prize", async () => {
    const { game, usdc, owner, alice } = await deploy();
    await usdc.mint(owner.address, U(20));
    await usdc.connect(owner).approve(await game.getAddress(), ethers.MaxUint256);
    await game.connect(owner).seed(U(20)); // pool $20; +$5 entry = exactly the $25 pack
    await game.connect(alice).enter(1);
    expect(await game.lockedUsdc()).to.equal(U(25));
  });

  it("concurrent pending entries each lock their full pack — overcommit is impossible", async () => {
    const d = await seeded(45); // pool $45
    await d.game.connect(d.alice).enter(1); // +$5 → $50, lock $25 → free $25
    await d.game.connect(d.bob).enter(1); //   +$5 → $55, lock $50 → free $5
    await expect(d.game.connect(d.carol).enter(1)).to.be.revertedWith("pool refilling");
    expect(await balanceOfGame(d)).to.be.gte(await d.game.lockedUsdc()); // invariant
  });

  it("loss releases the lock; win keeps it held until paid exactly once", async () => {
    const d = await seeded(100);
    await d.game.connect(d.alice).enter(1);
    await d.rng.fulfill(1, 999_999); // ≥ 160000 → loss
    expect(await d.game.lockedUsdc()).to.equal(0n);

    await d.game.connect(d.bob).enter(1);
    await d.rng.fulfill(2, 0); // win
    expect(await d.game.lockedUsdc()).to.equal(U(25)); // still committed
    await d.game.connect(d.operator).collectWin(2);
    expect(await d.game.lockedUsdc()).to.equal(0n);
  });

  it("a cold streak pauses the tier instead of bankrupting it, and edge re-opens it", async () => {
    const d = await seeded(19); // $19 + the player's $5 = $24, just under one $25 pack
    await expect(d.game.connect(d.alice).enter(1)).to.be.revertedWith("pool refilling");
    // edge from entries elsewhere rebuilds the pool — simulate $1 of it
    await d.usdc.mint(d.owner.address, U(1));
    await d.game.connect(d.owner).seed(U(1));
    await d.game.connect(d.alice).enter(1); // open again
  });

  it("skim can take neither locked funds nor the reserve floor", async () => {
    const d = await seeded(100);
    await d.game.setReserveFloor(U(50));
    await d.game.connect(d.alice).enter(1); // balance $105, locked $25, free $80
    await expect(d.game.skim(d.owner.address, U(31))).to.be.revertedWith("below floor"); // 80-31 < 50
    await d.game.skim(d.owner.address, U(30)); // exactly to the floor
    expect(await d.usdc.balanceOf(d.owner.address)).to.equal(U(30));
    expect(await balanceOfGame(d)).to.be.gte(await d.game.lockedUsdc());
  });
});

describe("HyperPack — entries", function () {
  it("enter pulls the exact entry cost and emits the frozen terms", async () => {
    const d = await seeded();
    const before = await d.usdc.balanceOf(d.alice.address);
    await expect(d.game.connect(d.alice).enter(2))
      .to.emit(d.game, "EntryPlaced")
      .withArgs(1, 2, d.alice.address, U(20), U(50), 280_000, 1, false);
    expect(await d.usdc.balanceOf(d.alice.address)).to.equal(before - U(20));
    expect(await d.game.entryCountOf(d.alice.address)).to.equal(1n);
  });

  it("daily cap: blocks at the limit, resets next UTC day", async () => {
    const d = await seeded();
    await d.game.setTier(1, U(5), U(25), 160_000, 2);
    await d.game.connect(d.alice).enter(1);
    await d.game.connect(d.alice).enter(1);
    await expect(d.game.connect(d.alice).enter(1)).to.be.revertedWith("daily limit");
    await ethers.provider.send("evm_increaseTime", [DAY]);
    await ethers.provider.send("evm_mine", []);
    await d.game.connect(d.alice).enter(1);
  });

  it("blocklist and pauses (tier + master) gate new entries", async () => {
    const d = await seeded();
    await d.game.setBlocked(d.bob.address, true);
    await expect(d.game.connect(d.bob).enter(1)).to.be.revertedWith("blocked");

    await d.game.setTierPaused(1, true);
    await expect(d.game.connect(d.alice).enter(1)).to.be.revertedWith("paused");
    await d.game.setTierPaused(1, false);

    await d.game.setAllPaused(true);
    await expect(d.game.connect(d.alice).enter(1)).to.be.revertedWith("paused");
    await d.game.setAllPaused(false);
    await d.game.connect(d.alice).enter(1);
  });

  it("a pending entry resolves even while paused (its randomness is already bought)", async () => {
    const d = await seeded();
    await d.game.connect(d.alice).enter(1);
    await d.game.setAllPaused(true);
    await d.rng.fulfill(1, 0);
    expect((await d.game.entries(1)).status).to.equal(3n); // Won
  });

  it("free entry pays nothing but locks the pack and can win (no second-class tickets)", async () => {
    const d = await seeded();
    await expect(d.game.connect(d.operator).freeEntry(1, d.carol.address))
      .to.emit(d.game, "EntryPlaced")
      .withArgs(1, 1, d.carol.address, 0, U(25), 160_000, 1, true);
    expect(await d.game.lockedUsdc()).to.equal(U(25));
    await d.rng.fulfill(1, 0);
    expect((await d.game.entries(1)).player).to.equal(d.carol.address);
    expect((await d.game.entries(1)).status).to.equal(3n); // Won
  });

  it("freeEntry is operator-only", async () => {
    const d = await seeded();
    await expect(d.game.connect(d.alice).freeEntry(1, d.alice.address)).to.be.revertedWith("not operator");
  });

  it("ticket history is recorded and pageable", async () => {
    const d = await seeded();
    await d.game.connect(d.alice).enter(1);
    await d.rng.fulfill(1, 999_999);
    await d.game.connect(d.alice).enter(2);
    expect(await d.game.entriesOfSlice(d.alice.address, 0, 10)).to.deep.equal([1n, 2n]);
  });
});

describe("HyperPack — resolution", function () {
  it("roll boundary: ppm-1 wins, ppm loses (posted odds are exact)", async () => {
    const d = await seeded();
    await d.game.connect(d.alice).enter(1);
    await expect(d.rng.fulfill(1, 159_999))
      .to.emit(d.game, "EntryResolved")
      .withArgs(1, 1, d.alice.address, 159_999, true);

    await d.game.connect(d.bob).enter(1);
    await expect(d.rng.fulfill(2, 160_000))
      .to.emit(d.game, "EntryResolved")
      .withArgs(2, 1, d.bob.address, 160_000, false);
  });

  it("only the provider can fulfill; unknown and replayed ids revert", async () => {
    const d = await seeded();
    await d.game.connect(d.alice).enter(1);
    await expect(d.game.connect(d.alice).fulfillRandomness(1, 0)).to.be.revertedWith("not provider");
    await d.rng.fulfill(1, 0);
    await expect(d.rng.fulfill(1, 0)).to.be.revertedWith("unknown request"); // replay is dead
  });

  it("many entries resolve independently and out of order", async () => {
    const d = await seeded(5000);
    await d.game.connect(d.alice).enter(1); // request 1
    await d.game.connect(d.bob).enter(3); //   request 2
    await d.game.connect(d.carol).enter(5); // request 3
    expect(await d.game.lockedUsdc()).to.equal(U(25) + U(100) + U(1000));

    await d.rng.fulfill(3, 999_999); // carol loses first
    await d.rng.fulfill(1, 0); //       alice wins
    await d.rng.fulfill(2, 999_999); // bob loses
    expect(await d.game.lockedUsdc()).to.equal(U(25));
    expect((await d.game.entries(1)).status).to.equal(3n); // Won
    expect((await d.game.entries(2)).status).to.equal(2n); // Lost
    expect((await d.game.entries(3)).status).to.equal(2n); // Lost
  });

  it("retry: blocked before timeout, re-requests after; stale id can no longer resolve", async () => {
    const d = await seeded();
    await d.game.connect(d.alice).enter(1);
    await expect(d.game.retryRandomness(1)).to.be.revertedWith("not timed out");

    await ethers.provider.send("evm_increaseTime", [3601]);
    await ethers.provider.send("evm_mine", []);
    await expect(d.game.connect(d.bob).retryRandomness(1)) // anyone may retry…
      .to.emit(d.game, "RandomnessRetried")
      .withArgs(1, 1, 2);

    await expect(d.rng.fulfill(1, 0)).to.be.revertedWith("unknown request");
    await d.rng.fulfill(2, 0);
    expect((await d.game.entries(1)).player).to.equal(d.alice.address); // …but the ticket is alice's
    expect((await d.game.entries(1)).status).to.equal(3n);
  });
});

describe("HyperPack — wins: collect XOR cash-out", function () {
  async function wonEntry() {
    const d = await seeded();
    await d.game.connect(d.alice).enter(1);
    await d.rng.fulfill(1, 0);
    return d;
  }

  it("operator collects the win to the fulfiller (funds the winner's rip)", async () => {
    const d = await wonEntry();
    await expect(d.game.connect(d.operator).collectWin(1))
      .to.emit(d.game, "WinCollected")
      .withArgs(1, d.fulfiller.address, U(25));
    expect(await d.usdc.balanceOf(d.fulfiller.address)).to.equal(U(25));
    await expect(d.game.connect(d.operator).collectWin(1)).to.be.revertedWith("not collectable");
  });

  it("collectWin is operator-only; losses and pendings are not collectable", async () => {
    const d = await seeded();
    await d.game.connect(d.alice).enter(1);
    await expect(d.game.connect(d.operator).collectWin(1)).to.be.revertedWith("not collectable"); // pending
    await d.rng.fulfill(1, 999_999);
    await expect(d.game.connect(d.operator).collectWin(1)).to.be.revertedWith("not collectable"); // lost
    await expect(d.game.connect(d.alice).collectWin(1)).to.be.revertedWith("not operator");
  });

  it("winner can cash out the pack cost after the fulfillment window — and only then", async () => {
    const d = await wonEntry();
    await expect(d.game.connect(d.alice).cashOutWin(1)).to.be.revertedWith("fulfillment window open");
    await ethers.provider.send("evm_increaseTime", [DAY + 1]);
    await ethers.provider.send("evm_mine", []);
    await expect(d.game.connect(d.bob).cashOutWin(1)).to.be.revertedWith("not winner");

    const before = await d.usdc.balanceOf(d.alice.address);
    await expect(d.game.connect(d.alice).cashOutWin(1))
      .to.emit(d.game, "WinCashedOut")
      .withArgs(1, d.alice.address, U(25));
    expect(await d.usdc.balanceOf(d.alice.address)).to.equal(before + U(25));
  });

  it("collect and cash-out are mutually exclusive, in both orders", async () => {
    const d = await wonEntry();
    await d.game.connect(d.operator).collectWin(1);
    await ethers.provider.send("evm_increaseTime", [DAY + 1]);
    await ethers.provider.send("evm_mine", []);
    await expect(d.game.connect(d.alice).cashOutWin(1)).to.be.revertedWith("not cashable");

    const d2 = await wonEntry();
    await ethers.provider.send("evm_increaseTime", [DAY + 1]);
    await ethers.provider.send("evm_mine", []);
    await d2.game.connect(d2.alice).cashOutWin(1);
    await expect(d2.game.connect(d2.operator).collectWin(1)).to.be.revertedWith("not collectable");
  });

  it("a blocked winner can still cash out — it's their money", async () => {
    const d = await wonEntry();
    await d.game.setBlocked(d.alice.address, true);
    await ethers.provider.send("evm_increaseTime", [DAY + 1]);
    await ethers.provider.send("evm_mine", []);
    await d.game.connect(d.alice).cashOutWin(1);
  });
});

describe("HyperPack — sweepFree (owner escape hatch to close / move capital)", function () {
  it("owner sweeps the entire free balance, but never the locked (owed) funds", async () => {
    const d = await seeded(1000);
    const { game, usdc, owner, alice } = d;
    await game.connect(alice).enter(1); // +5 entry, locks the 25 pack -> free 980, locked 25
    expect(await game.lockedUsdc()).to.equal(U(25));
    const free = await game.freeBalance();
    expect(free).to.equal(U(980));
    const before = await usdc.balanceOf(owner.address);
    await game.connect(owner).sweepFree(owner.address);
    expect(await usdc.balanceOf(owner.address)).to.equal(before + free);
    expect(await balanceOfGame(d)).to.equal(U(25)); // exactly the pending prize remains — player not rugged
    expect(await game.freeBalance()).to.equal(0n);
  });

  it("ignores the reserve floor (unlike skim) — takes ALL free funds in one call", async () => {
    const d = await seeded(1000);
    await d.game.connect(d.owner).setReserveFloor(U(500));
    await expect(d.game.connect(d.owner).skim(d.owner.address, U(600))).to.be.revertedWith("below floor");
    await d.game.connect(d.owner).sweepFree(d.owner.address); // floor does not apply
    expect(await d.game.freeBalance()).to.equal(0n);
  });

  it("only owner can sweep; reverts on the zero address and an empty pool", async () => {
    const d = await seeded(1000);
    await expect(d.game.connect(d.alice).sweepFree(d.alice.address)).to.be.reverted;
    await expect(d.game.connect(d.owner).sweepFree(ethers.ZeroAddress)).to.be.revertedWith("to=0");
    await d.game.connect(d.owner).sweepFree(d.owner.address);
    await expect(d.game.connect(d.owner).sweepFree(d.owner.address)).to.be.revertedWith("nothing free");
  });
});
