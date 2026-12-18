const { expect } = require("chai");
const { ethers } = require("hardhat");

const USDC = (n) => BigInt(n) * 1_000_000n;

describe("Intake", function () {
  it("sweep splits the +$5 markup to the fee wallet; deposit xor refund; once each, gated", async function () {
    const [owner, operator, user, treasury, feeWallet] = await ethers.getSigners();

    const Mock = await ethers.getContractFactory("MockUSDC");
    const usdc = await Mock.deploy();
    await usdc.waitForDeployment();
    await usdc.mint(user.address, USDC(1000));

    const Intake = await ethers.getContractFactory("Intake");
    const intake = await Intake.deploy(owner.address, await usdc.getAddress());
    await intake.waitForDeployment();
    await intake.setOperator(operator.address, true);
    await intake.setFeeRecipient(feeWallet.address);

    const sweepSaga = ethers.id("rip-sweep");
    const refundSaga = ethers.id("rip-refund");

    await usdc.connect(user).approve(await intake.getAddress(), USDC(510));
    await intake.connect(user).deposit(sweepSaga, USDC(255)); // $250 pack + $5 markup
    await intake.connect(user).deposit(refundSaga, USDC(255));
    expect(await intake.held(sweepSaga)).to.equal(USDC(255));

    // a sagaId can't be reused
    await expect(intake.connect(user).deposit(sweepSaga, USDC(1))).to.be.revertedWith("saga used");

    // sweep: $5 -> fee wallet, $250 -> treasury, exactly once
    await expect(intake.connect(operator).sweep(sweepSaga, treasury.address, USDC(5)))
      .to.emit(intake, "FeeTaken")
      .withArgs(sweepSaga, feeWallet.address, USDC(5));
    expect(await usdc.balanceOf(feeWallet.address)).to.equal(USDC(5)); // the markup
    expect(await usdc.balanceOf(treasury.address)).to.equal(USDC(250)); // cost of goods
    expect(await intake.held(sweepSaga)).to.equal(0n);
    await expect(intake.connect(operator).sweep(sweepSaga, treasury.address, USDC(5))).to.be.revertedWith("nothing");

    // refund returns the FULL deposit to the original payer, exactly once
    const before = await usdc.balanceOf(user.address);
    await intake.connect(operator).refund(refundSaga);
    expect(await usdc.balanceOf(user.address)).to.equal(before + USDC(255));
    await expect(intake.connect(operator).refund(refundSaga)).to.be.revertedWith("nothing");

    // gating: non-operators can't sweep
    await expect(intake.connect(user).sweep(refundSaga, user.address, 0n)).to.be.revertedWith("not operator");
  });
});
