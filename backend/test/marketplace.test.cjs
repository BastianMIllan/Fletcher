const { expect } = require("chai");
const { ethers } = require("hardhat");

const FREE = 1n, LISTED_BASE = 2n, SYNCING = 6n;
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
