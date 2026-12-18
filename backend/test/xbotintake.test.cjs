const { expect } = require("chai");
const { ethers } = require("hardhat");

const U = (n) => BigInt(Math.round(n * 1_000_000)); // dollars -> 6-decimal USDC
const SAGA = (s) => ethers.id(s); // bytes32 saga id stand-in

async function deploy() {
  const [owner, operator, treasury, alice, bob, stranger] = await ethers.getSigners();

  const USDC = await ethers.getContractFactory("MockUSDC");
  const usdc = await USDC.deploy();
  await usdc.waitForDeployment();

  const Intake = await ethers.getContractFactory("Intake");
  const intake = await Intake.deploy(owner.address, await usdc.getAddress());
  await intake.waitForDeployment();
  await intake.setOperator(operator.address, true);

  const Bot = await ethers.getContractFactory("XBotIntake");
  const bot = await Bot.deploy(owner.address, await usdc.getAddress(), await intake.getAddress());
  await bot.waitForDeployment();
  await bot.setOperator(operator.address, true);

  // alice linked her X account and granted the bot a $100 cap; bob granted nothing.
  await usdc.mint(alice.address, U(1_000));
  await usdc.mint(bob.address, U(1_000));
  await usdc.connect(alice).approve(await bot.getAddress(), U(100));

  return { usdc, intake, bot, owner, operator, treasury, alice, bob, stranger };
}

describe("XBotIntake — tweet-rip deposits ride the normal Intake rail", function () {
  it("pulls the pack price from the user and deposits into Intake under the sagaId", async () => {
    const d = await deploy();
    const id = SAGA("rip-1");
    await expect(d.bot.connect(d.operator).depositFor(d.alice.address, id, U(25)))
      .to.emit(d.bot, "PulledForRip")
      .withArgs(id, d.alice.address, U(25))
      .and.to.emit(d.intake, "Deposited")
      .withArgs(id, await d.bot.getAddress(), U(25));
    expect(await d.usdc.balanceOf(d.alice.address)).to.equal(U(975));
    expect(await d.intake.held(id)).to.equal(U(25));
    expect(await d.intake.payer(id)).to.equal(await d.bot.getAddress());
    // nothing parks in the bot contract — pull and deposit are one transaction
    expect(await d.usdc.balanceOf(await d.bot.getAddress())).to.equal(0n);
  });

  it("the user's allowance IS the cap: a pull beyond it reverts, raising it unblocks", async () => {
    const d = await deploy();
    await expect(d.bot.connect(d.operator).depositFor(d.alice.address, SAGA("big"), U(250))).to.be.reverted;
    await d.usdc.connect(d.alice).approve(await d.bot.getAddress(), U(500));
    await expect(d.bot.connect(d.operator).depositFor(d.alice.address, SAGA("big"), U(250))).to.not.be.reverted;
  });

  it("revoking the allowance (approve 0) turns tweet-rips off", async () => {
    const d = await deploy();
    await d.usdc.connect(d.alice).approve(await d.bot.getAddress(), 0n);
    await expect(d.bot.connect(d.operator).depositFor(d.alice.address, SAGA("off"), U(25))).to.be.reverted;
  });

  it("a user with no allowance can never be pulled from", async () => {
    const d = await deploy();
    await expect(d.bot.connect(d.operator).depositFor(d.bob.address, SAGA("nope"), U(25))).to.be.reverted;
  });

  it("only an allowlisted operator can pull — strangers and even the owner revert", async () => {
    const d = await deploy();
    await expect(d.bot.connect(d.stranger).depositFor(d.alice.address, SAGA("x"), U(25))).to.be.revertedWith("not operator");
    await expect(d.bot.connect(d.owner).depositFor(d.alice.address, SAGA("x"), U(25))).to.be.revertedWith("not operator");
  });

  it("one saga, one pull — a replayed sagaId reverts", async () => {
    const d = await deploy();
    const id = SAGA("once");
    await d.bot.connect(d.operator).depositFor(d.alice.address, id, U(25));
    await expect(d.bot.connect(d.operator).depositFor(d.alice.address, id, U(25))).to.be.revertedWith("saga used");
  });

  it("guards: zero user, zero amount", async () => {
    const d = await deploy();
    await expect(d.bot.connect(d.operator).depositFor(ethers.ZeroAddress, SAGA("z"), U(25))).to.be.revertedWith("zero user");
    await expect(d.bot.connect(d.operator).depositFor(d.alice.address, SAGA("z"), 0n)).to.be.revertedWith("zero");
  });

  it("the swept rip flows to the treasury exactly like a browser rip", async () => {
    const d = await deploy();
    const id = SAGA("sweep");
    await d.bot.connect(d.operator).depositFor(d.alice.address, id, U(25));
    await d.intake.connect(d.operator).sweep(id, d.treasury.address, 0);
    expect(await d.usdc.balanceOf(d.treasury.address)).to.equal(U(25));
    expect(await d.intake.held(id)).to.equal(0n);
  });

  it("an Intake refund lands here and forwardRefund pushes it back to the user, exactly once", async () => {
    const d = await deploy();
    const id = SAGA("refund");
    await d.bot.connect(d.operator).depositFor(d.alice.address, id, U(25));
    // pre-purchase compensation: Intake refunds its payer — the bot contract
    await d.intake.connect(d.operator).refund(id);
    expect(await d.usdc.balanceOf(await d.bot.getAddress())).to.equal(U(25));

    await expect(d.bot.connect(d.operator).forwardRefund(id))
      .to.emit(d.bot, "RefundForwarded")
      .withArgs(id, d.alice.address, U(25));
    expect(await d.usdc.balanceOf(d.alice.address)).to.equal(U(1_000)); // made whole
    expect(await d.usdc.balanceOf(await d.bot.getAddress())).to.equal(0n);

    await expect(d.bot.connect(d.operator).forwardRefund(id)).to.be.revertedWith("already forwarded");
  });

  it("forwardRefund guards: unknown saga, operator-only", async () => {
    const d = await deploy();
    await expect(d.bot.connect(d.operator).forwardRefund(SAGA("ghost"))).to.be.revertedWith("unknown saga");
    const id = SAGA("auth");
    await d.bot.connect(d.operator).depositFor(d.alice.address, id, U(25));
    await d.intake.connect(d.operator).refund(id);
    await expect(d.bot.connect(d.stranger).forwardRefund(id)).to.be.revertedWith("not operator");
  });
});
