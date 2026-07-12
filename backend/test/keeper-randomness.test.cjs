const { expect } = require("chai");
const { ethers, network } = require("hardhat");

// KeeperRandomnessProvider: commit-reveal hash chain + future-blockhash, with an anyone-callable
// block-hash backstop. These tests cover the security-critical mechanics in isolation.
describe("KeeperRandomnessProvider", function () {
  let owner, keeper, stranger, provider, consumer;
  // Hash chain (revealed in order s1, s2, s3): s0 = commitment.
  const s3 = ethers.keccak256(ethers.toUtf8Bytes("grail-seed-final"));
  const s2 = ethers.keccak256(s3);
  const s1 = ethers.keccak256(s2);
  const s0 = ethers.keccak256(s1); // published commitment

  const mine = async (n = 1) => {
    for (let i = 0; i < n; i++) await network.provider.send("evm_mine");
  };

  beforeEach(async function () {
    [owner, keeper, stranger] = await ethers.getSigners();
    const P = await ethers.getContractFactory("KeeperRandomnessProvider");
    provider = await P.deploy(owner.address, keeper.address, s0);
    await provider.waitForDeployment();
    const C = await ethers.getContractFactory("MockRandomnessConsumer");
    consumer = await C.deploy();
    await consumer.waitForDeployment();
    await provider.setConsumer(await consumer.getAddress());
  });

  it("only the wired consumer can request", async function () {
    await expect(provider.requestRandomness()).to.be.revertedWith("not consumer");
    await expect(consumer.request(await provider.getAddress())).to.not.be.reverted;
  });

  it("keeper fulfills in commit-reveal order, mixing the future block hash", async function () {
    await consumer.request(await provider.getAddress()); // id 1
    await mine(2); // make blockhash(reqBlock+1) available
    await expect(provider.connect(keeper).fulfill(1, s1)).to.emit(provider, "Fulfilled");
    expect(await consumer.calls()).to.equal(1n);
    expect(await consumer.lastRequestId()).to.equal(1n);
    expect(await consumer.lastWord()).to.not.equal(0n);
    // commitment advanced to s1
    expect(await provider.commitment()).to.equal(s1);
  });

  it("rejects a wrong / out-of-order reveal", async function () {
    await consumer.request(await provider.getAddress());
    await mine(2);
    await expect(provider.connect(keeper).fulfill(1, s2)).to.be.revertedWith("bad reveal"); // s2 is next-next
    await expect(provider.connect(keeper).fulfill(1, s1)).to.not.be.reverted;
  });

  it("only the keeper may fulfill", async function () {
    await consumer.request(await provider.getAddress());
    await mine(2);
    await expect(provider.connect(stranger).fulfill(1, s1)).to.be.revertedWith("not keeper");
  });

  it("cannot fulfill before the target block hash exists", async function () {
    await consumer.request(await provider.getAddress()); // request mined at block B; needs blockhash(B+1)
    // no extra mine: blockhash(B+1) is not yet available in the same/next block
    await expect(provider.connect(keeper).fulfill(1, s1)).to.be.revertedWith("blockhash unavailable");
  });

  it("cannot double-fulfill a request", async function () {
    await consumer.request(await provider.getAddress());
    await mine(2);
    await provider.connect(keeper).fulfill(1, s1);
    await expect(provider.connect(keeper).fulfill(1, s2)).to.be.revertedWith("bad id");
  });

  it("advances the chain across sequential requests", async function () {
    await consumer.request(await provider.getAddress()); // id1
    await mine(2);
    await provider.connect(keeper).fulfill(1, s1);
    await consumer.request(await provider.getAddress()); // id2
    await mine(2);
    await provider.connect(keeper).fulfill(2, s2);
    expect(await provider.commitment()).to.equal(s2);
    expect(await consumer.calls()).to.equal(2n);
  });

  it("anyone can publicResolve after the delay (griefing backstop), not before", async function () {
    await provider.setPublicResolveBlocks(5);
    await consumer.request(await provider.getAddress());
    await mine(2);
    await expect(provider.connect(stranger).publicResolve(1)).to.be.revertedWith("too soon");
    await mine(5);
    await expect(provider.connect(stranger).publicResolve(1)).to.emit(provider, "Fulfilled");
    expect(await consumer.calls()).to.equal(1n);
    expect(await consumer.lastWord()).to.not.equal(0n);
  });
});
