const { expect } = require("chai");
const { ethers } = require("hardhat");

const FREE = 1n, SYNCING = 6n;
const USDC = (n) => BigInt(n) * 1_000000n; // 6 decimals
const M = (s) => ethers.id(s); // bytes32 stand-in for a Solana mint

async function deploy() {
  const [owner, operator, signer, treasury, alice, bob] = await ethers.getSigners();

  const Usdc = await ethers.getContractFactory("MockUSDC");
  const usdc = await Usdc.deploy();
  await usdc.waitForDeployment();

  const MC = await ethers.getContractFactory("MirrorCard");
  const mc = await MC.deploy(owner.address, "https://meta.scalpers/");
  await mc.waitForDeployment();

  const BB = await ethers.getContractFactory("Buyback");
  const bb = await BB.deploy(
    owner.address,
    await usdc.getAddress(),
    await mc.getAddress(),
    signer.address,
    treasury.address
  );
  await bb.waitForDeployment();

  await mc.setOperator(operator.address, true);
  await mc.setMover(await bb.getAddress(), true); // allow the desk to pull approved mirrors

  // fund the float
  await usdc.mint(owner.address, USDC(100000));
  await usdc.connect(owner).approve(await bb.getAddress(), USDC(100000));
  await bb.connect(owner).fundFloat(USDC(100000));

  return { usdc, mc, bb, owner, operator, signer, treasury, alice, bob };
}

async function signQuote(who, bb, { tokenId, payout, deadline, nonce }) {
  const net = await ethers.provider.getNetwork();
  const domain = {
    // Must match Buyback.sol's EIP712("FLETCHER Buyback", "1") domain — this string was left
    // on the pre-rebrand name and every signature verified as 'bad quote sig'.
    name: "FLETCHER Buyback",
    version: "1",
    chainId: net.chainId,
    verifyingContract: await bb.getAddress(),
  };
  const types = {
    Quote: [
      { name: "tokenId", type: "uint256" },
      { name: "payout", type: "uint256" },
      { name: "deadline", type: "uint256" },
      { name: "nonce", type: "uint256" },
    ],
  };
  return who.signTypedData(domain, types, { tokenId, payout, deadline, nonce });
}

const future = async (secs = 3600) => (await ethers.provider.getBlock("latest")).timestamp + secs;

describe("Buyback (instant-sell desk)", function () {
  it("holder redeems a house-signed quote: paid from float + mirror to treasury", async () => {
    const { usdc, mc, bb, operator, signer, treasury, alice } = await deploy();
    const mint = M("bb1");
    await mc.connect(operator).mint(alice.address, mint);
    await mc.connect(alice).setApprovalForAll(await bb.getAddress(), true);

    const payout = USDC(850);
    const deadline = await future();
    const sig = await signQuote(signer, bb, { tokenId: 1, payout, deadline, nonce: 1 });

    await expect(bb.connect(alice).acceptBuyback(1, payout, deadline, 1, sig))
      .to.emit(bb, "BoughtBack").withArgs(1, alice.address, payout, mint);

    expect(await usdc.balanceOf(alice.address)).to.equal(payout);
    expect(await mc.ownerOf(1)).to.equal(treasury.address); // -> house inventory
    expect(await mc.state(1)).to.equal(SYNCING);             // owner re-points to house
    expect(await bb.floatBalance()).to.equal(USDC(100000) - payout);
  });

  it("rejects a forged signature (not the quote signer)", async () => {
    const { mc, bb, operator, alice, bob } = await deploy();
    await mc.connect(operator).mint(alice.address, M("bb2"));
    await mc.connect(alice).setApprovalForAll(await bb.getAddress(), true);
    const deadline = await future();
    const sig = await signQuote(bob, bb, { tokenId: 1, payout: USDC(850), deadline, nonce: 1 }); // wrong signer
    await expect(bb.connect(alice).acceptBuyback(1, USDC(850), deadline, 1, sig)).to.be.revertedWith("bad quote sig");
  });

  it("rejects expired quotes + records the quote as used (replay guard)", async () => {
    const { mc, bb, operator, signer, alice } = await deploy();
    await mc.connect(operator).mint(alice.address, M("bb3"));
    await mc.connect(alice).setApprovalForAll(await bb.getAddress(), true);

    const past = (await ethers.provider.getBlock("latest")).timestamp - 1;
    const expSig = await signQuote(signer, bb, { tokenId: 1, payout: USDC(100), deadline: past, nonce: 1 });
    await expect(bb.connect(alice).acceptBuyback(1, USDC(100), past, 1, expSig)).to.be.revertedWith("quote expired");

    // a successful redemption consumes the digest, so the same quote can never pay out twice
    // (even if the mirror later returns to the holder — the owner-check blocks same-cycle reuse)
    const deadline = await future();
    const digest = await bb.quoteDigest(1, USDC(100), deadline, 2);
    expect(await bb.usedQuote(digest)).to.equal(false);
    const sig = await signQuote(signer, bb, { tokenId: 1, payout: USDC(100), deadline, nonce: 2 });
    await bb.connect(alice).acceptBuyback(1, USDC(100), deadline, 2, sig);
    expect(await bb.usedQuote(digest)).to.equal(true);
  });

  it("rejects non-owner and non-Free mirrors", async () => {
    const { mc, bb, operator, signer, alice, bob } = await deploy();
    await mc.connect(operator).mint(alice.address, M("bb4"));
    await mc.connect(alice).setApprovalForAll(await bb.getAddress(), true);
    const deadline = await future();
    const sig = await signQuote(signer, bb, { tokenId: 1, payout: USDC(100), deadline, nonce: 1 });

    await expect(bb.connect(bob).acceptBuyback(1, USDC(100), deadline, 1, sig)).to.be.revertedWith("not owner");

    await mc.connect(alice).listOnCC(1, 100, alice.address); // lock the mirror
    await expect(bb.connect(alice).acceptBuyback(1, USDC(100), deadline, 1, sig)).to.be.revertedWith("mirror not free");
  });

  it("admin gating: only owner withdraws/sets; non-movers can't be approved on the mirror", async () => {
    const { mc, bb, owner, alice } = await deploy();
    await expect(bb.connect(alice).withdrawFloat(alice.address, USDC(1))).to.be.reverted; // onlyOwner
    await expect(bb.connect(owner).setTreasury(ethers.ZeroAddress)).to.be.revertedWith("treasury=0");
    await expect(mc.connect(alice).setApprovalForAll(alice.address, true)).to.be.revertedWith("external operators disabled");
    await expect(bb.connect(owner).withdrawFloat(owner.address, USDC(1000))).to.emit(bb, "FloatWithdrawn");
  });
});
