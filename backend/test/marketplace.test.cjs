const { expect } = require("chai");
const { ethers } = require("hardhat");

const FREE = 1n, LISTED_BASE = 2n, LISTED_CC = 3n, REDEEMING = 4n, SYNCING = 6n;
const USDC = (n) => BigInt(n) * 1_000000n; // 6 decimals
const M = (s) => ethers.id(s); // bytes32 stand-in for a Solana mint

async function deploy() {
  const [owner, operator, alice, bob, feeWallet] = await ethers.getSigners();

  const Usdc = await ethers.getContractFactory("MockUSDC");
  const usdc = await Usdc.deploy();
  await usdc.waitForDeployment();

  const MC = await ethers.getContractFactory("MirrorCard");
  const mc = await MC.deploy(owner.address, "https://meta.scalpers/");
  await mc.waitForDeployment();

  const Market = await ethers.getContractFactory("Marketplace");
  const market = await Market.deploy(owner.address, await mc.getAddress(), await usdc.getAddress(), feeWallet.address, 250); // 2.5%
  await market.waitForDeployment();

  await mc.setOperator(operator.address, true);
  await mc.setMarketplace(await market.getAddress());

  return { usdc, mc, market, owner, operator, alice, bob, feeWallet };
}

describe("Marketplace", function () {
  it("list escrows + locks; buy pays seller minus fee, delivers, re-syncs", async () => {
    const { usdc, mc, market, operator, alice, bob, feeWallet } = await deploy();
    const marketAddr = await market.getAddress();
    const price = USDC(1000);
    const fee = (price * 250n) / 10000n; // 25 USDC

    // mint mirror #1 to alice, she approves the marketplace + lists
    await mc.connect(operator).mint(alice.address, M("SoLMint1"));
    await mc.connect(alice).setApprovalForAll(marketAddr, true);
    await expect(market.connect(alice).list(1, price)).to.emit(market, "Listed").withArgs(1, alice.address, price);
    expect(await mc.state(1)).to.equal(LISTED_BASE);
    expect(await mc.ownerOf(1)).to.equal(marketAddr); // escrowed
    const listing = await market.listings(1);
    expect(listing.seller).to.equal(alice.address);
    expect(listing.price).to.equal(price);

    // bob funds USDC + approves, then buys
    await usdc.mint(bob.address, USDC(5000));
    await usdc.connect(bob).approve(marketAddr, price);
    await expect(market.connect(bob).buy(1)).to.emit(market, "Bought").withArgs(1, bob.address, alice.address, price, fee);

    expect(await mc.ownerOf(1)).to.equal(bob.address);
    expect(await mc.state(1)).to.equal(SYNCING); // awaiting Solana owner-sync
    expect(await usdc.balanceOf(alice.address)).to.equal(price - fee);
    expect(await usdc.balanceOf(feeWallet.address)).to.equal(fee);
    expect((await market.listings(1)).seller).to.equal(ethers.ZeroAddress); // cleared
    // token is now Syncing (awaiting the vault's owner-sync VAA); the Syncing->Free
    // settle path is covered in mirror.test.cjs.
  });

  it("cancel returns the mirror to the seller", async () => {
    const { mc, market, operator, alice } = await deploy();
    const marketAddr = await market.getAddress();
    await mc.connect(operator).mint(alice.address, M("SoLMint2"));
    await mc.connect(alice).setApprovalForAll(marketAddr, true);
    await market.connect(alice).list(1, USDC(500));
    await expect(market.connect(alice).cancel(1)).to.emit(market, "Cancelled").withArgs(1, alice.address);
    expect(await mc.ownerOf(1)).to.equal(alice.address);
    expect(await mc.state(1)).to.equal(SYNCING); // returned to seller -> awaiting vault owner-sync
  });

  it("guards: non-owner list, self-buy, unlisted buy, non-seller cancel all revert", async () => {
    const { usdc, mc, market, operator, alice, bob } = await deploy();
    const marketAddr = await market.getAddress();
    await mc.connect(operator).mint(alice.address, M("SoLMint3"));
    await mc.connect(alice).setApprovalForAll(marketAddr, true);

    await expect(market.connect(bob).list(1, USDC(100))).to.be.revertedWith("not owner");
    await expect(market.connect(bob).buy(1)).to.be.revertedWith("not listed");

    await market.connect(alice).list(1, USDC(100));
    await expect(market.connect(alice).buy(1)).to.be.revertedWith("self buy");
    await expect(market.connect(bob).cancel(1)).to.be.revertedWith("not seller");
  });

  it("fee cap enforced + configurable", async () => {
    const { market, owner, feeWallet } = await deploy();
    await expect(market.connect(owner).setFee(1001, feeWallet.address)).to.be.revertedWith("fee too high");
    await expect(market.connect(owner).setFee(500, feeWallet.address)).to.emit(market, "FeeSet").withArgs(500, feeWallet.address);
    expect(await market.feeBps()).to.equal(500);
  });
});

describe("Marketplace — offers", function () {
  it("makeOffer escrows; seller accepts a listed offer -> bidder paid-for + mirror delivered", async () => {
    const { usdc, mc, market, operator, alice, bob, feeWallet } = await deploy();
    const marketAddr = await market.getAddress();
    await mc.connect(operator).mint(alice.address, M("of1"));
    await mc.connect(alice).setApprovalForAll(marketAddr, true);
    await market.connect(alice).list(1, USDC(1000));

    await usdc.mint(bob.address, USDC(5000));
    await usdc.connect(bob).approve(marketAddr, USDC(900));
    await expect(market.connect(bob).makeOffer(1, USDC(900)))
      .to.emit(market, "OfferMade").withArgs(1, bob.address, USDC(900));
    expect(await usdc.balanceOf(marketAddr)).to.equal(USDC(900)); // escrowed

    const fee = (USDC(900) * 250n) / 10000n;
    await expect(market.connect(alice).acceptOffer(1, bob.address, USDC(900)))
      .to.emit(market, "OfferAccepted").withArgs(1, alice.address, bob.address, USDC(900), fee);
    expect(await mc.ownerOf(1)).to.equal(bob.address);
    expect(await mc.state(1)).to.equal(SYNCING);
    expect(await usdc.balanceOf(alice.address)).to.equal(USDC(900) - fee);
    expect(await usdc.balanceOf(feeWallet.address)).to.equal(fee);
    expect((await market.listings(1)).seller).to.equal(ethers.ZeroAddress);
    expect(await market.offers(1, bob.address)).to.equal(0);
  });

  it("accepts an offer on an UNLISTED mirror held by the owner", async () => {
    const { usdc, mc, market, operator, alice, bob } = await deploy();
    const marketAddr = await market.getAddress();
    await mc.connect(operator).mint(alice.address, M("of2"));
    await usdc.mint(bob.address, USDC(2000));
    await usdc.connect(bob).approve(marketAddr, USDC(700));
    await market.connect(bob).makeOffer(1, USDC(700));
    await mc.connect(alice).setApprovalForAll(marketAddr, true);
    await market.connect(alice).acceptOffer(1, bob.address, USDC(700));
    expect(await mc.ownerOf(1)).to.equal(bob.address);
    expect(await usdc.balanceOf(alice.address)).to.equal(USDC(700) - (USDC(700) * 250n) / 10000n);
  });

  it("cancelOffer refunds; re-pricing adjusts the escrow up + down", async () => {
    const { usdc, mc, market, operator, alice, bob } = await deploy();
    const marketAddr = await market.getAddress();
    await mc.connect(operator).mint(alice.address, M("of3"));
    await usdc.mint(bob.address, USDC(2000));
    await usdc.connect(bob).approve(marketAddr, USDC(2000));
    await market.connect(bob).makeOffer(1, USDC(500));
    expect(await usdc.balanceOf(marketAddr)).to.equal(USDC(500));
    await market.connect(bob).makeOffer(1, USDC(800)); // +300
    expect(await usdc.balanceOf(marketAddr)).to.equal(USDC(800));
    await market.connect(bob).makeOffer(1, USDC(600)); // -200 refund
    expect(await usdc.balanceOf(marketAddr)).to.equal(USDC(600));
    const before = await usdc.balanceOf(bob.address);
    await expect(market.connect(bob).cancelOffer(1)).to.emit(market, "OfferCancelled").withArgs(1, bob.address, USDC(600));
    expect(await usdc.balanceOf(bob.address)).to.equal(before + USDC(600));
    expect(await usdc.balanceOf(marketAddr)).to.equal(0);
  });

  it("offer guards: own token, slippage, non-owner accept, no offer", async () => {
    const { usdc, mc, market, operator, alice, bob } = await deploy();
    const marketAddr = await market.getAddress();
    await mc.connect(operator).mint(alice.address, M("of4"));
    await usdc.mint(alice.address, USDC(1000));
    await usdc.connect(alice).approve(marketAddr, USDC(1000));
    await expect(market.connect(alice).makeOffer(1, USDC(100))).to.be.revertedWith("own token");

    await usdc.mint(bob.address, USDC(1000));
    await usdc.connect(bob).approve(marketAddr, USDC(900));
    await market.connect(bob).makeOffer(1, USDC(900));
    await expect(market.connect(bob).acceptOffer(1, bob.address, 0)).to.be.revertedWith("not owner");
    await mc.connect(alice).setApprovalForAll(marketAddr, true);
    await expect(market.connect(alice).acceptOffer(1, bob.address, USDC(950))).to.be.revertedWith("amount < min");
    await expect(market.connect(alice).acceptOffer(1, alice.address, 0)).to.be.revertedWith("no offer");
  });
});

// Regression suite for the acceptOffer double-pay bug: the marketplace is an allowlisted
// MirrorCard mover, so MirrorCard._update does NOT state-check our transfers. acceptOffer's
// live-owner branch therefore has to check the lifecycle itself, or a holder can sell the same
// card twice (once to a bidder here, once to Collector Crypt).
describe("Marketplace — offers: lifecycle gating (double-pay fix)", function () {
  it("(a) listOnCC then acceptOffer REVERTS — the CC double-pay path", async () => {
    const { usdc, mc, market, operator, alice, bob } = await deploy();
    const marketAddr = await market.getAddress();
    await mc.connect(operator).mint(alice.address, M("dp1"));

    // bob bids while the card is still Free
    await usdc.mint(bob.address, USDC(2000));
    await usdc.connect(bob).approve(marketAddr, USDC(900));
    await market.connect(bob).makeOffer(1, USDC(900));

    // alice lists the REAL card on Collector Crypt: state -> ListedCC, mirror stays in her wallet
    await mc.connect(alice).listOnCC(1, USDC(1200), alice.address);
    expect(await mc.state(1)).to.equal(LISTED_CC);
    expect(await mc.ownerOf(1)).to.equal(alice.address); // still hers — this is what made it exploitable

    await mc.connect(alice).setApprovalForAll(marketAddr, true);
    await expect(market.connect(alice).acceptOffer(1, bob.address, USDC(900))).to.be.revertedWith("card not free");

    // nothing moved: bob's escrow intact, alice unpaid, mirror still hers and still ListedCC
    expect(await market.offers(1, bob.address)).to.equal(USDC(900));
    expect(await usdc.balanceOf(marketAddr)).to.equal(USDC(900));
    expect(await usdc.balanceOf(alice.address)).to.equal(0);
    expect(await mc.ownerOf(1)).to.equal(alice.address);
    expect(await mc.state(1)).to.equal(LISTED_CC);

    // and once she pulls the CC listing the offer is fillable again
    await mc.connect(alice).cancelCC(1);
    expect(await mc.state(1)).to.equal(FREE);
    await market.connect(alice).acceptOffer(1, bob.address, USDC(900));
    expect(await mc.ownerOf(1)).to.equal(bob.address);
  });

  it("(b) a Syncing card cannot be sold via acceptOffer", async () => {
    const { usdc, mc, market, operator, alice, bob } = await deploy();
    const marketAddr = await market.getAddress();
    await mc.connect(operator).mint(alice.address, M("dp2"));

    // alice gifts it to bob -> lands with a real user, so MirrorCard locks it Syncing
    await mc.connect(alice).transferFrom(alice.address, bob.address, 1);
    expect(await mc.ownerOf(1)).to.equal(bob.address);
    expect(await mc.state(1)).to.equal(SYNCING);

    // alice (no longer the owner) bids; bob tries to flip it mid-sync
    await usdc.mint(alice.address, USDC(2000));
    await usdc.connect(alice).approve(marketAddr, USDC(400));
    await market.connect(alice).makeOffer(1, USDC(400));
    await mc.connect(bob).setApprovalForAll(marketAddr, true);
    await expect(market.connect(bob).acceptOffer(1, alice.address, USDC(400))).to.be.revertedWith("card not free");

    expect(await mc.ownerOf(1)).to.equal(bob.address);
    expect(await market.offers(1, alice.address)).to.equal(USDC(400));
    expect(await usdc.balanceOf(bob.address)).to.equal(0);
  });

  it("(b2) a Redeeming card cannot be sold via acceptOffer either", async () => {
    const { usdc, mc, market, operator, alice, bob } = await deploy();
    const marketAddr = await market.getAddress();
    await mc.connect(operator).mint(alice.address, M("dp3"));

    await usdc.mint(bob.address, USDC(2000));
    await usdc.connect(bob).approve(marketAddr, USDC(600));
    await market.connect(bob).makeOffer(1, USDC(600));

    await mc.connect(alice).redeem(1, ethers.id("solDest")); // burn-to-release in flight
    expect(await mc.state(1)).to.equal(REDEEMING);

    await mc.connect(alice).setApprovalForAll(marketAddr, true);
    await expect(market.connect(alice).acceptOffer(1, bob.address, USDC(600))).to.be.revertedWith("card not free");
    expect(await mc.ownerOf(1)).to.equal(alice.address);
    expect(await usdc.balanceOf(alice.address)).to.equal(0);
  });

  it("(c) the normal Free-card acceptOffer still works and pays seller + fee", async () => {
    const { usdc, mc, market, operator, alice, bob, feeWallet } = await deploy();
    const marketAddr = await market.getAddress();
    await mc.connect(operator).mint(alice.address, M("dp4"));
    expect(await mc.state(1)).to.equal(FREE);

    await usdc.mint(bob.address, USDC(3000));
    await usdc.connect(bob).approve(marketAddr, USDC(1500));
    await market.connect(bob).makeOffer(1, USDC(1500));

    const amount = USDC(1500);
    const fee = (amount * 250n) / 10000n;
    await mc.connect(alice).setApprovalForAll(marketAddr, true);
    await expect(market.connect(alice).acceptOffer(1, bob.address, amount))
      .to.emit(market, "OfferAccepted").withArgs(1, alice.address, bob.address, amount, fee);

    expect(await mc.ownerOf(1)).to.equal(bob.address);
    expect(await mc.state(1)).to.equal(SYNCING);
    expect(await usdc.balanceOf(alice.address)).to.equal(amount - fee);
    expect(await usdc.balanceOf(feeWallet.address)).to.equal(fee);
    expect(await usdc.balanceOf(marketAddr)).to.equal(0); // escrow fully paid out
    expect(await market.offers(1, bob.address)).to.equal(0);
  });

  it("(d) accepting an offer on an already-listed (escrowed) token still works", async () => {
    const { usdc, mc, market, operator, alice, bob, feeWallet } = await deploy();
    const marketAddr = await market.getAddress();
    await mc.connect(operator).mint(alice.address, M("dp5"));
    await mc.connect(alice).setApprovalForAll(marketAddr, true);
    await market.connect(alice).list(1, USDC(1000));
    expect(await mc.state(1)).to.equal(LISTED_BASE);
    expect(await mc.ownerOf(1)).to.equal(marketAddr);

    await usdc.mint(bob.address, USDC(3000));
    await usdc.connect(bob).approve(marketAddr, USDC(800));
    await market.connect(bob).makeOffer(1, USDC(800));

    const amount = USDC(800);
    const fee = (amount * 250n) / 10000n;
    await expect(market.connect(alice).acceptOffer(1, bob.address, amount))
      .to.emit(market, "OfferAccepted").withArgs(1, alice.address, bob.address, amount, fee);

    expect(await mc.ownerOf(1)).to.equal(bob.address);
    expect(await mc.state(1)).to.equal(SYNCING);
    expect(await usdc.balanceOf(alice.address)).to.equal(amount - fee);
    expect(await usdc.balanceOf(feeWallet.address)).to.equal(fee);
    expect((await market.listings(1)).seller).to.equal(ethers.ZeroAddress);
    expect(await usdc.balanceOf(marketAddr)).to.equal(0);
  });
});

// =====================================================================================
// STRAY-MIRROR RESCUE — a card sent straight to the marketplace instead of via list().
// Before rescueMirror this was a permanent loss: the marketplace is the only address that
// can move a token it owns (it is a MirrorCard `mover`), every other exit here needs a
// `listings` entry a direct transfer never creates, and MirrorCard has no admin unlock.
// =====================================================================================
describe("Marketplace.rescueMirror", function () {
  it("rescues a stray mirror that was transferred in with no listing behind it", async () => {
    const { mc, market, owner, operator, alice, bob } = await deploy();
    const marketAddr = await market.getAddress();
    await mc.connect(operator).mint(alice.address, M("stray1"));

    // The accident: a plain transferFrom straight into the marketplace. MirrorCard._update
    // takes the `auth == from` branch and allows it because the card is Free; landing on a
    // mover does NOT set Syncing, so it parks here in state Free with no listing entry.
    await mc.connect(alice).transferFrom(alice.address, marketAddr, 1);
    expect(await mc.ownerOf(1)).to.equal(marketAddr);
    expect(await mc.state(1)).to.equal(FREE);
    expect((await market.listings(1)).seller).to.equal(ethers.ZeroAddress);

    // ...and it is unreachable by every ordinary exit.
    await expect(market.connect(alice).cancel(1)).to.be.revertedWith("not seller");
    await expect(market.connect(bob).buy(1)).to.be.revertedWith("not listed");

    await expect(market.connect(owner).rescueMirror(1, alice.address))
      .to.emit(market, "MirrorRescued").withArgs(1, alice.address);

    expect(await mc.ownerOf(1)).to.equal(alice.address);
    expect(await mc.state(1)).to.equal(SYNCING); // handed to a non-mover -> owner re-sync, like cancel()
  });

  it("REVERTS for an actively listed token — a seller's escrow can never be rescued away", async () => {
    const { mc, market, owner, operator, alice } = await deploy();
    const marketAddr = await market.getAddress();
    await mc.connect(operator).mint(alice.address, M("stray2"));
    await mc.connect(alice).setApprovalForAll(marketAddr, true);
    await market.connect(alice).list(1, USDC(1000));
    expect(await mc.ownerOf(1)).to.equal(marketAddr);
    expect(await mc.state(1)).to.equal(LISTED_BASE);

    await expect(market.connect(owner).rescueMirror(1, owner.address)).to.be.revertedWith("listed");
    // untouched: still escrowed, still locked, still alice's to cancel
    expect(await mc.ownerOf(1)).to.equal(marketAddr);
    expect(await mc.state(1)).to.equal(LISTED_BASE);
    await market.connect(alice).cancel(1);
    expect(await mc.ownerOf(1)).to.equal(alice.address);
  });

  it("REVERTS for a non-owner caller", async () => {
    const { mc, market, operator, alice, bob } = await deploy();
    const marketAddr = await market.getAddress();
    await mc.connect(operator).mint(alice.address, M("stray3"));
    await mc.connect(alice).transferFrom(alice.address, marketAddr, 1);

    await expect(market.connect(bob).rescueMirror(1, bob.address))
      .to.be.revertedWithCustomError(market, "OwnableUnauthorizedAccount");
    await expect(market.connect(alice).rescueMirror(1, alice.address))
      .to.be.revertedWithCustomError(market, "OwnableUnauthorizedAccount");
    expect(await mc.ownerOf(1)).to.equal(marketAddr); // still stranded, correctly
  });

  it("REVERTS on to=0 and on a token this marketplace does not hold", async () => {
    const { mc, market, owner, operator, alice } = await deploy();
    const marketAddr = await market.getAddress();
    await mc.connect(operator).mint(alice.address, M("stray4"));
    await mc.connect(alice).transferFrom(alice.address, marketAddr, 1);

    await expect(market.connect(owner).rescueMirror(1, ethers.ZeroAddress)).to.be.revertedWith("to=0");

    // a card that never came here at all
    await mc.connect(operator).mint(alice.address, M("stray5"));
    await expect(market.connect(owner).rescueMirror(2, owner.address)).to.be.revertedWith("not held");
  });

  it("second rescue of the same token reverts — it is gone, not re-rescuable", async () => {
    const { mc, market, owner, operator, alice } = await deploy();
    const marketAddr = await market.getAddress();
    await mc.connect(operator).mint(alice.address, M("stray6"));
    await mc.connect(alice).transferFrom(alice.address, marketAddr, 1);
    await market.connect(owner).rescueMirror(1, owner.address);
    await expect(market.connect(owner).rescueMirror(1, owner.address)).to.be.revertedWith("not held");
  });
});
