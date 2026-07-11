const { expect } = require("chai");
const { ethers } = require("hardhat");

const NONE = 0n, FREE = 1n, LISTED_BASE = 2n, LISTED_CC = 3n, REDEEMING = 4n, SELLING = 5n, SYNCING = 6n;
const M = (s) => ethers.id(s); // bytes32 stand-in for a 32-byte Solana mint pubkey

// settlement ack actions (Solana vault -> Base), payload [action:u8][mint:bytes32]
const ACK_OWNER_SYNCED = 1, ACK_REDEEMED = 2, ACK_CC_SOLD = 3;
const SOLANA_CHAIN = 1;
const EMITTER = ethers.id("solana-vault-emitter"); // the vault's Wormhole emitter (bytes32)
const coder = ethers.AbiCoder.defaultAbiCoder();

/// Build a test VAA the same way MockWormhole decodes it.
function vaa(action, mint, { seq = 1n, chain = SOLANA_CHAIN, emitter = EMITTER } = {}) {
  const payload = ethers.solidityPacked(["uint8", "bytes32"], [action, mint]);
  return coder.encode(["uint16", "bytes32", "uint64", "bytes"], [chain, emitter, seq, payload]);
}

async function deploy() {
  const [owner, operator, market, alice, bob, mallory] = await ethers.getSigners();
  const MC = await ethers.getContractFactory("MirrorCard");
  const mc = await MC.deploy(owner.address, "https://meta.scalpers/");
  await mc.waitForDeployment();
  const WH = await ethers.getContractFactory("MockWormhole");
  const wh = await WH.deploy();
  await wh.waitForDeployment();
  await mc.setOperator(operator.address, true);
  await mc.setMarketplace(market.address);
  await mc.setWormhole(await wh.getAddress(), 1);
  await mc.setSolanaEmitter(EMITTER);
  return { mc, wh, owner, operator, market, alice, bob, mallory };
}

describe("MirrorCard (gold standard)", function () {
  it("operator-gated mint -> Free, 1:1 solanaMint", async () => {
    const { mc, operator, alice, mallory } = await deploy();
    const mint = M("AAA");
    await expect(mc.connect(mallory).mint(alice.address, mint)).to.be.revertedWith("not operator");
    await expect(mc.connect(operator).mint(alice.address, mint)).to.emit(mc, "Minted");
    expect(await mc.ownerOf(1)).to.equal(alice.address);
    expect(await mc.solanaMint(1)).to.equal(mint);
    expect(await mc.state(1)).to.equal(FREE);
  });

  it("gift: owner transfers when Free -> Syncing + OwnerUpdate; locked until operator confirms", async () => {
    const { mc, operator, alice, bob } = await deploy();
    const mint = M("g1");
    await mc.connect(operator).mint(alice.address, mint);
    await expect(mc.connect(alice).transferFrom(alice.address, bob.address, 1))
      .to.emit(mc, "OwnerUpdate").withArgs(1, bob.address, mint);
    expect(await mc.ownerOf(1)).to.equal(bob.address);
    expect(await mc.state(1)).to.equal(SYNCING);
    await expect(mc.connect(bob).transferFrom(bob.address, alice.address, 1)).to.be.revertedWith("card locked");
    await expect(mc.settle(vaa(ACK_OWNER_SYNCED, mint))).to.emit(mc, "Settled");
    expect(await mc.state(1)).to.equal(FREE);
  });

  it("external markets blocked: non-marketplace approvals + third-party transfers revert", async () => {
    const { mc, operator, alice, bob, mallory } = await deploy();
    await mc.connect(operator).mint(alice.address, M("x"));
    await expect(mc.connect(alice).setApprovalForAll(mallory.address, true)).to.be.revertedWith("external operators disabled");
    await expect(mc.connect(mallory).transferFrom(alice.address, bob.address, 1)).to.be.reverted;
  });

  it("listOnCC locks; gift blocked while locked; cancelCC frees it", async () => {
    const { mc, operator, alice, bob } = await deploy();
    await mc.connect(operator).mint(alice.address, M("l1"));
    await expect(mc.connect(bob).listOnCC(1, 1000, bob.address)).to.be.revertedWith("not owner");
    await expect(mc.connect(alice).listOnCC(1, 1000, alice.address)).to.emit(mc, "ListCCRequested");
    expect(await mc.state(1)).to.equal(LISTED_CC);
    await expect(mc.connect(alice).transferFrom(alice.address, bob.address, 1)).to.be.revertedWith("card locked");
    await expect(mc.connect(alice).cancelCC(1)).to.emit(mc, "CancelCCRequested");
    expect(await mc.state(1)).to.equal(FREE);
  });

  it("redeem requests (no burn yet) -> settle(Redeemed VAA) burns 1:1", async () => {
    const { mc, operator, alice } = await deploy();
    const mint = M("r1");
    await mc.connect(operator).mint(alice.address, mint);
    const dest = M("dest");
    await expect(mc.connect(alice).redeem(1, dest))
      .to.emit(mc, "RedeemRequested").withArgs(1, alice.address, dest, mint);
    expect(await mc.state(1)).to.equal(REDEEMING);
    expect(await mc.ownerOf(1)).to.equal(alice.address);
    await expect(mc.settle(vaa(ACK_REDEEMED, mint))).to.emit(mc, "Burned");
    await expect(mc.ownerOf(1)).to.be.reverted;
    expect(await mc.state(1)).to.equal(NONE);
  });

  it("marketplace escrow flow: lock -> escrow-in (no re-sync) -> buy -> buyer + Syncing", async () => {
    const { mc, operator, market, alice, bob } = await deploy();
    const mint = M("m1");
    await mc.connect(operator).mint(alice.address, mint);
    await mc.connect(alice).setApprovalForAll(market.address, true);
    await mc.connect(market).lockForListing(1);
    expect(await mc.state(1)).to.equal(LISTED_BASE);
    await mc.connect(market).transferFrom(alice.address, market.address, 1);
    expect(await mc.state(1)).to.equal(LISTED_BASE);
    await expect(mc.connect(market).transferFrom(market.address, bob.address, 1))
      .to.emit(mc, "OwnerUpdate").withArgs(1, bob.address, mint);
    expect(await mc.ownerOf(1)).to.equal(bob.address);
    expect(await mc.state(1)).to.equal(SYNCING);
  });

  // ---------- Solana -> Base settlement (VAA-verified, gold standard) ----------
  it("settle(CcSold VAA) burns a CC-listed mirror + emits Settled", async () => {
    const { mc, operator, alice } = await deploy();
    const mint = M("cc-sold");
    await mc.connect(operator).mint(alice.address, mint);
    await mc.connect(alice).listOnCC(1, 1500_000000n, alice.address);
    expect(await mc.state(1)).to.equal(LISTED_CC);
    await expect(mc.settle(vaa(ACK_CC_SOLD, mint)))
      .to.emit(mc, "Burned").and.to.emit(mc, "Settled");
    expect(await mc.state(1)).to.equal(NONE);
    await expect(mc.ownerOf(1)).to.be.reverted;
  });

  it("settle is permissionless but rejects a wrong emitter / wrong chain", async () => {
    const { mc, operator, alice, mallory } = await deploy();
    const mint = M("bad-emitter");
    await mc.connect(operator).mint(alice.address, mint);
    await mc.connect(alice).redeem(1, M("d"));
    // anyone may submit, but the emitter must be the canonical vault
    await expect(mc.connect(mallory).settle(vaa(ACK_REDEEMED, mint, { emitter: ethers.id("not-the-vault") })))
      .to.be.revertedWith("bad emitter");
    await expect(mc.settle(vaa(ACK_REDEEMED, mint, { chain: 5 })))
      .to.be.revertedWith("bad emitter chain");
    // the real one works
    await expect(mc.connect(mallory).settle(vaa(ACK_REDEEMED, mint))).to.emit(mc, "Burned");
  });

  it("settle is replay-guarded by VAA hash", async () => {
    const { mc, operator, alice } = await deploy();
    const mint = M("replay");
    await mc.connect(operator).mint(alice.address, mint);
    await mc.connect(alice).redeem(1, M("d"));
    const v = vaa(ACK_REDEEMED, mint, { seq: 9n });
    await expect(mc.settle(v)).to.emit(mc, "Burned");
    await expect(mc.settle(v)).to.be.revertedWith("vaa replayed");
  });

  it("settle rejects wrong state, unknown mint, and a guardian-invalid VAA", async () => {
    const { mc, wh, operator, alice } = await deploy();
    const mint = M("state");
    await mc.connect(operator).mint(alice.address, mint);
    // token is Free, not Redeeming -> action/state mismatch reverts
    await expect(mc.settle(vaa(ACK_REDEEMED, mint))).to.be.revertedWith("not redeeming");
    // a mint with no mirror
    await expect(mc.settle(vaa(ACK_CC_SOLD, M("never-minted")))).to.be.revertedWith("unknown mint");
    // guardians reject the VAA -> reason bubbles up
    await wh.setVmValid(false, "guardian set expired");
    await expect(mc.settle(vaa(ACK_OWNER_SYNCED, mint))).to.be.revertedWith("guardian set expired");
  });

  it("settle requires the emitter to be configured", async () => {
    const [owner, operator, , alice] = await ethers.getSigners();
    const MC = await ethers.getContractFactory("MirrorCard");
    const mc = await MC.deploy(owner.address, "u");
    await mc.waitForDeployment();
    const WH = await ethers.getContractFactory("MockWormhole");
    const wh = await WH.deploy();
    await wh.waitForDeployment();
    await mc.setOperator(operator.address, true);
    await mc.setWormhole(await wh.getAddress(), 1);
    // emitter intentionally NOT set
    await mc.connect(operator).mint(alice.address, M("noemit"));
    await expect(mc.settle(vaa(ACK_OWNER_SYNCED, M("noemit")))).to.be.revertedWith("emitter unset");
  });

  it("double-mirroring the same Solana mint is blocked", async () => {
    const { mc, operator, alice } = await deploy();
    const mint = M("dup");
    await mc.connect(operator).mint(alice.address, mint);
    await expect(mc.connect(operator).mint(alice.address, mint)).to.be.revertedWith("already mirrored");
  });

  // ---------- Wormhole publishMessage (the real gold-standard messaging) ----------
  it("gift publishes a Wormhole SetOwner message with the exact vault payload", async () => {
    const { mc, wh, operator, alice, bob } = await deploy({ wormhole: true });
    const mint = M("wh-gift");
    await mc.connect(operator).mint(alice.address, mint);
    const payload = ethers.solidityPacked(["uint8", "bytes32", "address"], [1, mint, bob.address]);
    await expect(mc.connect(alice).transferFrom(alice.address, bob.address, 1))
      .to.emit(wh, "LogMessagePublished")
      .withArgs(await mc.getAddress(), 1, 0, payload, 1);
  });

  it("redeem publishes Redeem(2) payload", async () => {
    const { mc, wh, operator, alice } = await deploy({ wormhole: true });
    const mint = M("wh-rd");
    await mc.connect(operator).mint(alice.address, mint);
    const dest = M("solDest");
    const payload = ethers.solidityPacked(["uint8", "bytes32", "bytes32"], [2, mint, dest]);
    await expect(mc.connect(alice).redeem(1, dest))
      .to.emit(wh, "LogMessagePublished").withArgs(await mc.getAddress(), 1, 0, payload, 1);
  });

  it("listOnCC publishes ListCc(3) with big-endian uint64 price", async () => {
    const { mc, wh, operator, alice } = await deploy({ wormhole: true });
    const mint = M("wh-lc");
    await mc.connect(operator).mint(alice.address, mint);
    const price = 1234567n, payout = alice.address;
    const payload = ethers.solidityPacked(["uint8", "bytes32", "uint64", "address"], [3, mint, price, payout]);
    await expect(mc.connect(alice).listOnCC(1, price, payout))
      .to.emit(wh, "LogMessagePublished").withArgs(await mc.getAddress(), 1, 0, payload, 1);
  });

  it("non-zero message fee is paid from the contract balance (reverts if underfunded)", async () => {
    const { mc, wh, operator, owner, alice, bob } = await deploy({ wormhole: true });
    await wh.setFee(1000);
    await mc.connect(operator).mint(alice.address, M("fee"));
    // underfunded contract -> the publish (and thus the gift) reverts
    await expect(mc.connect(alice).transferFrom(alice.address, bob.address, 1)).to.be.reverted;
    // fund the contract, then it succeeds
    await owner.sendTransaction({ to: await mc.getAddress(), value: 1000 });
    await expect(mc.connect(alice).transferFrom(alice.address, bob.address, 1)).to.emit(wh, "LogMessagePublished");
  });
});
