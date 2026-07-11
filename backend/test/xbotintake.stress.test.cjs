const { expect } = require("chai");
const { ethers } = require("hardhat");

// STRESS / INVARIANT SUITE for XBotIntake — hammers the contract the way a busy launch day
// would: many users, hundreds of interleaved sagas, mixed sweep/refund outcomes, allowance
// races, and exact-boundary pulls. The closing assertion of every scenario is CONSERVATION:
// every cent pulled from users is accounted for in treasury + fees + refunds, with nothing
// stranded in XBotIntake or Intake.

const U = (n) => BigInt(Math.round(n * 1_000_000));
const SAGA = (s) => ethers.id(s);

async function deploy() {
  const signers = await ethers.getSigners();
  const [owner, operator, treasury, feeRecipient] = signers;
  const users = signers.slice(4, 16); // 12 distinct linked users

  const USDC = await ethers.getContractFactory("MockUSDC");
  const usdc = await USDC.deploy();
  await usdc.waitForDeployment();

  const Intake = await ethers.getContractFactory("Intake");
  const intake = await Intake.deploy(owner.address, await usdc.getAddress());
  await intake.waitForDeployment();
  await intake.setOperator(operator.address, true);
  await intake.setFeeRecipient(feeRecipient.address);

  const Bot = await ethers.getContractFactory("XBotIntake");
  const bot = await Bot.deploy(owner.address, await usdc.getAddress(), await intake.getAddress());
  await bot.waitForDeployment();
  await bot.setOperator(operator.address, true);

  for (const u of users) {
    await usdc.mint(u.address, U(50_000));
    await usdc.connect(u).approve(await bot.getAddress(), U(50_000));
  }
  return { usdc, intake, bot, owner, operator, treasury, feeRecipient, users };
}

describe("XBotIntake — stress / invariants", function () {
  // Mocha default timeout is too tight for hundreds of txs.
  this.timeout(180_000);

  it("200 interleaved rips across 12 users: every pull lands in Intake under its saga, then sweeps clean", async () => {
    const d = await deploy();
    const N = 200;
    const startBal = new Map();
    for (const u of d.users) startBal.set(u.address, await d.usdc.balanceOf(u.address));

    // deterministic pseudo-random amounts ($1 .. $1000, cents included) and user picks
    let seed = 42;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed / 2 ** 31);
    const rips = [];
    for (let i = 0; i < N; i++) {
      const user = d.users[Math.floor(rnd() * d.users.length)];
      const amount = U(Math.max(1, Math.round(rnd() * 100000) / 100)); // $1.00 .. $1000.00
      const sagaId = SAGA(`stress-${i}`);
      rips.push({ user, amount, sagaId });
      await d.bot.connect(d.operator).depositFor(user.address, sagaId, amount);
      expect(await d.intake.held(sagaId)).to.equal(amount);
      expect(await d.bot.ripUser(sagaId)).to.equal(user.address);
    }

    // nothing ever parks in the bot contract — atomic pull->deposit
    expect(await d.usdc.balanceOf(await d.bot.getAddress())).to.equal(0n);

    // sweep all of them (the happy rip path), then check conservation to the cent
    let sweptTotal = 0n;
    for (const r of rips) {
      await d.intake.connect(d.operator).sweep(r.sagaId, d.treasury.address, 0);
      sweptTotal += r.amount;
      expect(await d.intake.held(r.sagaId)).to.equal(0n);
    }
    expect(await d.usdc.balanceOf(d.treasury.address)).to.equal(sweptTotal);
    expect(await d.usdc.balanceOf(await d.intake.getAddress())).to.equal(0n);

    // per-user: exactly the sum of THEIR rips left their wallet
    const spentBy = new Map();
    for (const r of rips) spentBy.set(r.user.address, (spentBy.get(r.user.address) ?? 0n) + r.amount);
    for (const u of d.users) {
      const expected = startBal.get(u.address) - (spentBy.get(u.address) ?? 0n);
      expect(await d.usdc.balanceOf(u.address)).to.equal(expected);
    }
  });

  it("mixed outcomes under load: sweeps, refunds and refund-forwarding interleaved — full conservation", async () => {
    const d = await deploy();
    const N = 150;
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed / 2 ** 31);

    const startBal = new Map();
    for (const u of d.users) startBal.set(u.address, await d.usdc.balanceOf(u.address));

    let sweptNet = 0n; // to treasury
    let fees = 0n; //     to feeRecipient
    const spent = new Map(); // user -> net USDC that should be GONE from their wallet at the end

    for (let i = 0; i < N; i++) {
      const user = d.users[Math.floor(rnd() * d.users.length)];
      const amount = U(Math.max(1, Math.round(rnd() * 50000) / 100));
      const sagaId = SAGA(`mix-${i}`);
      await d.bot.connect(d.operator).depositFor(user.address, sagaId, amount);

      const roll = rnd();
      if (roll < 0.6) {
        // happy path: sweep with a small fee (like the +$ markup model supports)
        const fee = amount / 100n; // 1%
        await d.intake.connect(d.operator).sweep(sagaId, d.treasury.address, fee);
        sweptNet += amount - fee;
        fees += fee;
        spent.set(user.address, (spent.get(user.address) ?? 0n) + amount);
      } else if (roll < 0.9) {
        // machine emptied pre-purchase: refund -> lands on XBotIntake -> forward to the user
        await d.intake.connect(d.operator).refund(sagaId);
        await d.bot.connect(d.operator).forwardRefund(sagaId);
        // user made whole — net spend 0 for this rip
        await expect(d.bot.connect(d.operator).forwardRefund(sagaId)).to.be.revertedWith("already forwarded");
      } else {
        // refund landed but forwarding is delayed a tick (bot retries next tick) — do it later
        await d.intake.connect(d.operator).refund(sagaId);
        spent.set(user.address, (spent.get(user.address) ?? 0n) + amount); // temporarily out
        // queue for late forwarding
        (d.late ??= []).push({ sagaId, user, amount });
      }
    }

    // late forwards (the retry path) — users get made whole afterwards
    for (const l of d.late ?? []) {
      await d.bot.connect(d.operator).forwardRefund(l.sagaId);
      spent.set(l.user.address, spent.get(l.user.address) - l.amount);
    }

    // CONSERVATION: nothing stranded anywhere
    expect(await d.usdc.balanceOf(await d.bot.getAddress())).to.equal(0n);
    expect(await d.usdc.balanceOf(await d.intake.getAddress())).to.equal(0n);
    expect(await d.usdc.balanceOf(d.treasury.address)).to.equal(sweptNet);
    expect(await d.usdc.balanceOf(d.feeRecipient.address)).to.equal(fees);
    for (const u of d.users) {
      const expected = startBal.get(u.address) - (spent.get(u.address) ?? 0n);
      expect(await d.usdc.balanceOf(u.address)).to.equal(expected);
    }
  });

  it("allowance races: a pull beyond the remaining allowance reverts CLEANLY (no state, retry works)", async () => {
    const d = await deploy();
    const [alice] = d.users;
    // alice tightens her cap to $30 — two $20 rips: first passes, second reverts
    await d.usdc.connect(alice).approve(await d.bot.getAddress(), U(30));
    await d.bot.connect(d.operator).depositFor(alice.address, SAGA("race-1"), U(20));
    await expect(d.bot.connect(d.operator).depositFor(alice.address, SAGA("race-2"), U(20))).to.be.reverted;

    // the reverted saga left ZERO state behind — after she raises the cap, the SAME saga id works
    expect(await d.bot.ripUser(SAGA("race-2"))).to.equal(ethers.ZeroAddress);
    await d.usdc.connect(alice).approve(await d.bot.getAddress(), U(100));
    await expect(d.bot.connect(d.operator).depositFor(alice.address, SAGA("race-2"), U(20))).to.not.be.reverted;
  });

  it("exact boundaries: pull == allowance passes; pull == balance passes; one cent over either reverts", async () => {
    const d = await deploy();
    const [, bob] = d.users;
    await d.usdc.connect(bob).approve(await d.bot.getAddress(), U(25));
    await expect(d.bot.connect(d.operator).depositFor(bob.address, SAGA("b-over"), U(25) + 1n)).to.be.reverted;
    await expect(d.bot.connect(d.operator).depositFor(bob.address, SAGA("b-exact"), U(25))).to.not.be.reverted;

    // drain bob to exactly $10, allowance unlimited: balance becomes the binding cap
    const bal = await d.usdc.balanceOf(bob.address);
    await d.usdc.connect(bob).transfer(d.users[2].address, bal - U(10));
    await d.usdc.connect(bob).approve(await d.bot.getAddress(), ethers.MaxUint256);
    await expect(d.bot.connect(d.operator).depositFor(bob.address, SAGA("b-bal-over"), U(10) + 1n)).to.be.reverted;
    await expect(d.bot.connect(d.operator).depositFor(bob.address, SAGA("b-bal"), U(10))).to.not.be.reverted;
    expect(await d.usdc.balanceOf(bob.address)).to.equal(0n);
  });

  it("the bot contract can never be a refund sink: forwardRefund pays the recorded user, even under shuffled order", async () => {
    const d = await deploy();
    const picks = [0, 3, 1, 4, 2].map((i) => d.users[i]);
    const amounts = [U(11), U(222), U(3.5), U(40), U(500)];
    const before = await Promise.all(picks.map((u) => d.usdc.balanceOf(u.address)));
    for (let i = 0; i < picks.length; i++) {
      await d.bot.connect(d.operator).depositFor(picks[i].address, SAGA(`sink-${i}`), amounts[i]);
      await d.intake.connect(d.operator).refund(SAGA(`sink-${i}`));
    }
    // all five refunds now sit on the bot contract — forward them in a DIFFERENT order
    for (const i of [4, 0, 2, 1, 3]) await d.bot.connect(d.operator).forwardRefund(SAGA(`sink-${i}`));
    for (let i = 0; i < picks.length; i++) {
      expect(await d.usdc.balanceOf(picks[i].address)).to.equal(before[i]); // every user exactly whole
    }
    expect(await d.usdc.balanceOf(await d.bot.getAddress())).to.equal(0n); // and the sink is empty
  });

  it("gas sanity: depositFor stays comfortably inside a cheap Base tx", async () => {
    const d = await deploy();
    const [alice] = d.users;
    const tx = await d.bot.connect(d.operator).depositFor(alice.address, SAGA("gas-1"), U(25));
    const rc = await tx.wait();
    // pull + approve + nested Intake.deposit — should be well under 200k gas
    expect(rc.gasUsed).to.be.lessThan(200_000n);
  });
});
