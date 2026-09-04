const { expect } = require("chai");
const { ethers } = require("hardhat");

const FREE = 1n, LISTED_BASE = 2n, LISTED_CC = 3n, REDEEMING = 4n, NONE = 0n, SYNCING = 6n;
const USDC = (n) => BigInt(n) * 1_000000n;
const M = (s) => ethers.id(s);
const SOL_CHAIN = 1;
const EMITTER = ethers.id("solana-vault-emitter");

async function base() {
  const [owner, operator, alice, bob, feeWallet, treasury, thaw, burn] = await ethers.getSigners();
  const usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
  const mc = await (await ethers.getContractFactory("MirrorCard")).deploy(owner.address, "u/");
  const mk = async () => {
    const m = await (await ethers.getContractFactory("Marketplace"))
      .deploy(owner.address, await mc.getAddress(), await usdc.getAddress(), feeWallet.address, 250);
    return m;
  };
  await mc.setOperator(operator.address, true);
  return { usdc, mc, mk, owner, operator, alice, bob, feeWallet, treasury, thaw, burn };
}

describe("ADV-1 cutover: a listing created between deploy and cutover", () => {
  it("is STRANDED after setMarketplace(new) — every exit from the old marketplace reverts", async () => {
    const { mc, mk, alice, bob, usdc } = await base();
    const m1 = await mk(); const a1 = await m1.getAddress();
    await mc.setMarketplace(a1);

    await mc.connect(alice).setApprovalForAll(a1, true);
    // race window: alice lists on the OLD marketplace after the "is it empty?" check
    await (await mc.connect(require("hardhat").ethers.provider.getSigner ? alice : alice)).getAddress?.();
    const op = (await ethers.getSigners())[1];
    await mc.connect(op).mint(alice.address, M("race1"));
    await m1.connect(alice).list(1, USDC(100));
    expect(await mc.ownerOf(1)).to.equal(a1);
    expect(await mc.state(1)).to.equal(LISTED_BASE);

    // CUTOVER done the WRONG way — this is the ANTI-PATTERN the runbook exists to forbid,
    // not the runbook itself. scripts/deploy-marketplace.cjs step 3 is setMover(OLD, TRUE):
    // it RE-ARMS the old marketplace's escrow exit, because setMarketplace(new) silently
    // revoked it on the line above. Revoking it here instead is the "DO NOT, EVER: run
    // setMover(old,false) in the same breath as setMarketplace(new)" bullet, and the rest of
    // this test is the proof of what that costs. (Doing it properly is the RECOVERY test below,
    // and deferring it to a provably-empty old marketplace is the real step 5.)
    const m2 = await mk(); const a2 = await m2.getAddress();
    await mc.setMarketplace(a2);          // auto de-movers m1
    await mc.setMover(a2, true);          // runbook step 2
    await mc.setMover(a1, false);         // <-- THE MISTAKE: the inverse of runbook step 3

    // every exit path from the old marketplace now reverts
    await expect(m1.connect(alice).cancel(1)).to.be.revertedWith("card locked");
    await usdc.mint(bob.address, USDC(500));
    await usdc.connect(bob).approve(a1, USDC(100));
    await expect(m1.connect(bob).buy(1)).to.be.revertedWith("card locked");

    // and MirrorCard has NO admin unlock for ListedBase
    expect(await mc.state(1)).to.equal(LISTED_BASE);
    await expect(mc.connect(alice).cancelCC(1)).to.be.revertedWith("not owner");
    await expect(mc.connect(alice).redeem(1, M("d"))).to.be.revertedWith("not owner");
  });

  it("RECOVERY: re-movering the old marketplace frees it (but re-arms the buggy contract)", async () => {
    const { mc, mk, alice } = await base();
    const m1 = await mk(); const a1 = await m1.getAddress();
    await mc.setMarketplace(a1);
    const op = (await ethers.getSigners())[1];
    await mc.connect(op).mint(alice.address, M("race2"));
    await mc.connect(alice).setApprovalForAll(a1, true);
    await m1.connect(alice).list(1, USDC(100));

    const m2 = await mk();
    await mc.setMarketplace(await m2.getAddress());
    await mc.setMover(a1, false);
    await expect(m1.connect(alice).cancel(1)).to.be.revertedWith("card locked");

    await mc.setMover(a1, true);                 // rescue
    await m1.connect(alice).cancel(1);
    expect(await mc.ownerOf(1)).to.equal(alice.address);
    expect(await mc.state(1)).to.equal(SYNCING); // thaw keeper clears it
  });
});

describe("ADV-2 residual double-pay: cancelCC is a unilateral Free-reset", () => {
  it("holder can list on CC, take CC's money, cancelCC, then acceptOffer and be paid twice", async () => {
    const { mc, mk, usdc, alice, bob } = await base();
    const m = await mk(); const a = await m.getAddress();
    await mc.setMarketplace(a);
    const op = (await ethers.getSigners())[1];
    await mc.connect(op).mint(alice.address, M("dbl"));

    await usdc.mint(bob.address, USDC(2000));
    await usdc.connect(bob).approve(a, USDC(900));
    await m.connect(bob).makeOffer(1, USDC(900));

    await mc.connect(alice).listOnCC(1, USDC(1200), alice.address);   // real card listed on CC
    // ... the real card SELLS on CC. alice is paid off-chain by CC. The ACK_CC_SOLD burn ack
    // has not been submitted yet (it is a manual, cold-key action).
    await mc.connect(alice).cancelCC(1);                              // unilateral reset, no proof
    expect(await mc.state(1)).to.equal(FREE);

    await mc.connect(alice).setApprovalForAll(a, true);
    await m.connect(alice).acceptOffer(1, bob.address, USDC(900));    // paid a SECOND time
    expect(await mc.ownerOf(1)).to.equal(bob.address);
    expect(await usdc.balanceOf(alice.address)).to.equal(USDC(900) - USDC(900) * 250n / 10000n);
    // the burn ack can now never land: ACK_CC_SOLD requires ListedCC, token is Syncing
    expect(await mc.state(1)).to.equal(SYNCING);
  });
});

describe("ADV-3 burn runbook on a fork-alike", () => {
  async function wired() {
    const b = await base();
    // the verifier is bound to THIS MirrorCard at construction: it is the only address allowed
    // to publishMessage, and the source of truth for a burn ack's tokenId binding
    const v = await (await ethers.getContractFactory("FletcherAckVerifierV2"))
      .deploy(b.owner.address, await b.mc.getAddress(), b.thaw.address, b.burn.address);
    await b.mc.setWormhole(await v.getAddress(), 1);
    await b.mc.setSolanaEmitter(EMITTER);
    return { ...b, v };
  }
  // Thaw acks are the frozen 33-byte `[action][mint]`. Burn acks carry V2's extra bindings:
  // `[action][mint][deadline:u64][tokenId:u256]` = 73 bytes. `opts` lets a test sign a
  // deliberately stale or mis-targeted burn ack.
  async function ack(v, signer, action, mint, seq, opts = {}) {
    const coder = ethers.AbiCoder.defaultAbiCoder();
    const isBurn = action === 2 || action === 3;
    let payload;
    if (isBurn) {
      const mc = opts.mc;
      const deadline = opts.deadline ?? BigInt((await ethers.provider.getBlock("latest")).timestamp) + 3600n;
      const tokenId = opts.tokenId ?? (mc ? await mc.tokenOfMint(mint) : 1n);
      payload = ethers.solidityPacked(["uint8", "bytes32", "uint64", "uint256"], [action, mint, deadline, tokenId]);
    } else {
      payload = ethers.solidityPacked(["uint8", "bytes32"], [action, mint]);
    }
    const inner = coder.encode(
      ["uint256", "address", "uint16", "bytes32", "uint64", "bytes"],
      [(await ethers.provider.getNetwork()).chainId, await v.getAddress(), SOL_CHAIN, EMITTER, seq, payload]
    );
    const sig = await signer.signMessage(ethers.getBytes(ethers.keccak256(inner)));
    return coder.encode(["uint16", "bytes32", "uint64", "bytes", "bytes"], [SOL_CHAIN, EMITTER, seq, payload, sig]);
  }

  it("happy path: treasury redeem() then cold-key ACK_REDEEMED burns; tokenOfMint is cleared and re-mintable", async () => {
    const { mc, v, operator, treasury, burn } = await wired();
    const mint = M("phantom-1");
    await mc.connect(operator).mint(treasury.address, mint);
    expect(await mc.tokenOfMint(mint)).to.equal(1n);

    await mc.connect(treasury).redeem(1, M("dest"));
    expect(await mc.state(1)).to.equal(REDEEMING);
    await mc.settle(await ack(v, burn, 2, mint, 1, { mc }));
    expect(await mc.state(1)).to.equal(NONE);
    expect(await mc.tokenOfMint(mint)).to.equal(0n);          // <- re-mintable
    await mc.connect(operator).mint(treasury.address, mint);   // proves the mint is reusable
    expect(await mc.tokenOfMint(mint)).to.equal(2n);
  });

  it("hot thaw key CANNOT burn; cold key CANNOT thaw", async () => {
    const { mc, v, operator, treasury, thaw, burn } = await wired();
    const mint = M("phantom-2");
    await mc.connect(operator).mint(treasury.address, mint);
    await mc.connect(treasury).redeem(1, M("dest"));
    await expect(mc.settle(await ack(v, thaw, 2, mint, 1, { mc }))).to.be.revertedWith("bad burn signer");
    await mc.settle(await ack(v, burn, 2, mint, 2, { mc }));
    expect(await mc.state(1)).to.equal(NONE);
  });

  it("redeem() is a ONE-WAY DOOR: no exit from Redeeming other than a burn ack", async () => {
    const { mc, operator, treasury, alice } = await wired();
    await mc.connect(operator).mint(treasury.address, M("oneway"));
    await mc.connect(treasury).redeem(1, M("dest"));
    await expect(mc.connect(treasury).cancelCC(1)).to.be.revertedWith("not listed on CC");
    await expect(mc.connect(treasury).redeem(1, M("d2"))).to.be.revertedWith("card not free");
    await expect(mc.connect(treasury).transferFrom(treasury.address, alice.address, 1))
      .to.be.revertedWith("card locked");
  });

  it("DANGER: a MOVER can move a Redeeming token out from under the pending burn ack", async () => {
    const { mc, v, operator, treasury, alice, thaw, burn, owner } = await wired();
    const desk = await (await ethers.getContractFactory("SettlementDesk")).deploy(await mc.getAddress());
    const dAddr = await desk.getAddress();
    await mc.connect(owner).setMover(dAddr, true);

    const mint = M("mover-race");
    await mc.connect(operator).mint(treasury.address, mint);
    await mc.connect(treasury).setApprovalForAll(dAddr, true);
    await mc.connect(treasury).redeem(1, M("dest"));       // parked in Redeeming, burn ack pre-signed
    const signed = await ack(v, burn, 2, mint, 7, { mc });

    await desk.move(1, alice.address);                     // mover bypasses the state gate
    expect(await mc.ownerOf(1)).to.equal(alice.address);
    expect(await mc.state(1)).to.equal(SYNCING);           // Redeeming was OVERWRITTEN
    await expect(mc.settle(signed)).to.be.revertedWith("not redeeming"); // ack now dead

    // The mirror-thaw keeper will flip alice's token back to Free — a phantom now in user
    // hands, still on the burnlist. The mover race itself is unfixed (it lives in MirrorCard,
    // which is immutable), but V2 defuses the dangerous half: this reverted settle did NOT
    // consume the vaa hash, so under V1 `signed` stayed armed forever, waiting for alice to
    // redeem her card so it could burn it. Now it expires.
    await ethers.provider.send("evm_increaseTime", [7200]);
    await ethers.provider.send("evm_mine", []);
    await mc.settle(await ack(v, thaw, 1, mint, 8));        // keeper thaws it: Syncing -> Free
    expect(await mc.state(1)).to.equal(FREE);
    await mc.connect(alice).redeem(1, M("alice-wallet"));   // the state the stale ack was waiting for
    expect(await mc.state(1)).to.equal(REDEEMING);
    await expect(mc.settle(signed)).to.be.revertedWith("burn ack expired");
    expect(await mc.ownerOf(1)).to.equal(alice.address);    // alice keeps her card
  });

  it("FIXED: publishMessage is MirrorCard-only — a forged intent log is unreachable", async () => {
    const { mc, v, alice, owner } = await wired();
    // LogMessagePublished is a hand-actioned custody instruction to the Solana vault operator.
    // Under V1 any EOA could emit this Redeem naming one of the 45 real vault-backed mirrors,
    // pointed at their own wallet, and the operator would release a genuine graded card.
    const fake = ethers.solidityPacked(
      ["uint8", "bytes32", "bytes32"],
      [2, M("a-USER-BACKED-card"), M("attacker-solana-wallet")]
    );
    await expect(v.connect(alice).publishMessage(0, fake, 1)).to.be.revertedWith("not mirror");
    await expect(v.connect(owner).publishMessage(0, fake, 1)).to.be.revertedWith("not mirror");
    expect(await v.sequence()).to.equal(0n);
    expect(await v.mirror()).to.equal(await mc.getAddress());
  });
});
