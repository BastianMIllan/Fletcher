const { expect } = require("chai");
const { ethers } = require("hardhat");

const F = (n) => ethers.parseEther(String(n)); // whole tokens -> 18-decimal $FLETCHER
const DAY = 24 * 60 * 60;
const LOCK = 7 * DAY;

const tsOf = async (tx) => {
  const rc = await tx.wait();
  return (await ethers.provider.getBlock(rc.blockNumber)).timestamp;
};

async function deploy() {
  const [deployer, alice, bob, carol] = await ethers.getSigners();

  // $FLETCHER stand-in: the repo's fixed-supply token, distributed from the deployer.
  const Token = await ethers.getContractFactory("SCALPERSToken");
  const token = await Token.deploy(deployer.address, F(1_000_000));
  await token.waitForDeployment();

  const Stake = await ethers.getContractFactory("FletcherStake");
  const stake = await Stake.deploy(await token.getAddress());
  await stake.waitForDeployment();

  for (const u of [alice, bob, carol]) {
    await token.transfer(u.address, F(10_000));
    await token.connect(u).approve(await stake.getAddress(), F(10_000));
  }

  return { token, stake, deployer, alice, bob, carol };
}

describe("FletcherStake — stake $FLETCHER, enter the daily slab raffle", function () {
  it("deploys with zero admin surface: the token is the only constructor arg, no owner", async () => {
    const d = await deploy();
    expect(await d.stake.stakeToken()).to.equal(await d.token.getAddress());
    expect(await d.stake.totalStaked()).to.equal(0n);
    // no owner() — the contract exposes no admin interface at all
    expect(d.stake.interface.getFunction("owner")).to.equal(null);
    expect(d.stake.interface.getFunction("pause")).to.equal(null);
  });

  it("stake pulls tokens in, credits the position, and emits Staked with exact args", async () => {
    const d = await deploy();
    const tx = await d.stake.connect(d.alice).stake(F(500));
    const ts = await tsOf(tx);
    await expect(tx).to.emit(d.stake, "Staked").withArgs(d.alice.address, F(500), ts);
    expect(await d.stake.stakedOf(d.alice.address)).to.equal(F(500));
    expect(await d.stake.totalStaked()).to.equal(F(500));
    expect(await d.token.balanceOf(d.alice.address)).to.equal(F(9_500));
    expect(await d.token.balanceOf(await d.stake.getAddress())).to.equal(F(500));
    expect(await d.stake.lockedUntil(d.alice.address)).to.equal(BigInt(ts + LOCK));
  });

  it("the lock holds: unstake before 7 days reverts, after 7 days succeeds", async () => {
    const d = await deploy();
    await d.stake.connect(d.alice).stake(F(500));

    await expect(d.stake.connect(d.alice).unstake(F(500))).to.be.revertedWith("locked");
    await ethers.provider.send("evm_increaseTime", [LOCK - 60]); // 1 minute short
    await expect(d.stake.connect(d.alice).unstake(F(500))).to.be.revertedWith("locked");

    await ethers.provider.send("evm_increaseTime", [61]);
    const tx = await d.stake.connect(d.alice).unstake(F(500));
    const ts = await tsOf(tx);
    await expect(tx).to.emit(d.stake, "Unstaked").withArgs(d.alice.address, F(500), ts);
    expect(await d.token.balanceOf(d.alice.address)).to.equal(F(10_000)); // made whole
    expect(await d.stake.stakedOf(d.alice.address)).to.equal(0n);
    expect(await d.stake.totalStaked()).to.equal(0n);
  });

  it("a top-up re-locks the ENTIRE position for 7 days from the top-up", async () => {
    const d = await deploy();
    await d.stake.connect(d.alice).stake(F(100));
    await ethers.provider.send("evm_increaseTime", [6 * DAY]);
    const tx = await d.stake.connect(d.alice).stake(F(50)); // day 6 top-up
    const ts = await tsOf(tx);
    expect(await d.stake.lockedUntil(d.alice.address)).to.equal(BigInt(ts + LOCK));

    // day 8 overall — the original 7d has passed, but the top-up re-locked everything
    await ethers.provider.send("evm_increaseTime", [2 * DAY]);
    await expect(d.stake.connect(d.alice).unstake(F(1))).to.be.revertedWith("locked");

    // 7 days after the top-up the whole position is free
    await ethers.provider.send("evm_increaseTime", [5 * DAY + 1]);
    await expect(d.stake.connect(d.alice).unstake(F(150))).to.not.be.reverted;
  });

  it("partial unstake leaves the remainder staked without resetting the lock", async () => {
    const d = await deploy();
    await d.stake.connect(d.alice).stake(F(300));
    const locked = await d.stake.lockedUntil(d.alice.address);
    await ethers.provider.send("evm_increaseTime", [LOCK + 1]);

    await d.stake.connect(d.alice).unstake(F(100));
    expect(await d.stake.stakedOf(d.alice.address)).to.equal(F(200));
    expect(await d.stake.lockedUntil(d.alice.address)).to.equal(locked); // unchanged
    await expect(d.stake.connect(d.alice).unstake(F(200))).to.not.be.reverted;
  });

  it("multi-user accounting: positions and locks are independent, totalStaked is the sum", async () => {
    const d = await deploy();
    await d.stake.connect(d.alice).stake(F(100));
    await ethers.provider.send("evm_increaseTime", [3 * DAY]);
    await d.stake.connect(d.bob).stake(F(250));
    await d.stake.connect(d.carol).stake(F(75));
    expect(await d.stake.totalStaked()).to.equal(F(425));
    expect(await d.stake.stakedOf(d.alice.address)).to.equal(F(100));
    expect(await d.stake.stakedOf(d.bob.address)).to.equal(F(250));
    expect(await d.stake.stakedOf(d.carol.address)).to.equal(F(75));

    // day 3 + 4 = alice's lock is over; bob and carol (staked day 3) are still locked
    await ethers.provider.send("evm_increaseTime", [4 * DAY + 1]);
    await d.stake.connect(d.alice).unstake(F(100));
    await expect(d.stake.connect(d.bob).unstake(F(250))).to.be.revertedWith("locked");
    await expect(d.stake.connect(d.carol).unstake(F(75))).to.be.revertedWith("locked");
    expect(await d.stake.totalStaked()).to.equal(F(325));

    await ethers.provider.send("evm_increaseTime", [3 * DAY]);
    await d.stake.connect(d.bob).unstake(F(250));
    await d.stake.connect(d.carol).unstake(F(75));
    expect(await d.stake.totalStaked()).to.equal(0n);
  });

  it("guards: stake(0), unstake(0), and overdraw all revert", async () => {
    const d = await deploy();
    await expect(d.stake.connect(d.alice).stake(0n)).to.be.revertedWith("zero");
    await expect(d.stake.connect(d.alice).unstake(0n)).to.be.revertedWith("zero");
    await d.stake.connect(d.alice).stake(F(100));
    await ethers.provider.send("evm_increaseTime", [LOCK + 1]);
    await expect(d.stake.connect(d.alice).unstake(F(101))).to.be.revertedWith("exceeds stake");
    // bob never staked — any unstake is an overdraw
    await expect(d.stake.connect(d.bob).unstake(F(1))).to.be.revertedWith("exceeds stake");
  });

  it("staking without an allowance or balance reverts (SafeERC20)", async () => {
    const d = await deploy();
    const [, , , , stranger] = await ethers.getSigners();
    await expect(d.stake.connect(stranger).stake(F(1))).to.be.reverted;
  });

  it("fee-on-transfer tokens: credits the balance delta actually received, not the ask", async () => {
    const [, alice] = await ethers.getSigners();
    const Fee = await ethers.getContractFactory("MockFeeToken");
    const fee = await Fee.deploy();
    await fee.waitForDeployment();
    const Stake = await ethers.getContractFactory("FletcherStake");
    const stake = await Stake.deploy(await fee.getAddress());
    await stake.waitForDeployment();

    await fee.mint(alice.address, F(1_000));
    await fee.connect(alice).approve(await stake.getAddress(), F(1_000));

    const tx = await stake.connect(alice).stake(F(100)); // 1% burns in transit
    const ts = await tsOf(tx);
    const received = F(99);
    await expect(tx).to.emit(stake, "Staked").withArgs(alice.address, received, ts);
    expect(await stake.stakedOf(alice.address)).to.equal(received);
    expect(await stake.totalStaked()).to.equal(received);
    expect(await fee.balanceOf(await stake.getAddress())).to.equal(received);

    // the whole credited position is withdrawable — the contract is never short
    await ethers.provider.send("evm_increaseTime", [LOCK + 1]);
    await expect(stake.connect(alice).unstake(received)).to.not.be.reverted;
    expect(await fee.balanceOf(await stake.getAddress())).to.equal(0n);
  });

  it("constructor rejects the zero address token", async () => {
    const Stake = await ethers.getContractFactory("FletcherStake");
    await expect(Stake.deploy(ethers.ZeroAddress)).to.be.revertedWith("token=0");
  });
});
