const { expect } = require("chai");
const { ethers } = require("hardhat");

const U = (n) => BigInt(Math.round(n * 1_000_000)); // dollars -> 6-decimal USDC
const DAY = 24 * 60 * 60;
const M = (s) => ethers.id(s); // bytes32 stand-in for a Solana mint
const SYNCING = 6n; // MirrorCard.State.Syncing

// Launch config: $10 ticket plays for a ~$150 card at 50,000 ppm (1 in 20) ≈ 75% RTP.
const TICKET = U(10);
const PRIZE_VALUE = U(150);
const WIN_PPM = 50_000;

async function deploy() {
  const [owner, operator, sponsor, alice, bob, carol] = await ethers.getSigners();

  const USDC = await ethers.getContractFactory("MockUSDC");
  const usdc = await USDC.deploy();
  await usdc.waitForDeployment();

  const MC = await ethers.getContractFactory("MirrorCard");
  const mc = await MC.deploy(owner.address, "https://meta.scalpers/");
  await mc.waitForDeployment();

  const Vault = await ethers.getContractFactory("PrizeVault");
  const vault = await Vault.deploy(owner.address, await mc.getAddress());
  await vault.waitForDeployment();

  const Game = await ethers.getContractFactory("SlabzScratch");
  const game = await Game.deploy(owner.address, await usdc.getAddress(), await vault.getAddress());
  await game.waitForDeployment();

  const Rng = await ethers.getContractFactory("MockRandomnessProvider");
  const rng = await Rng.deploy();
  await rng.waitForDeployment();

  await mc.setOperator(operator.address, true);
  await mc.setMover(await vault.getAddress(), true); // vault escrows like the marketplace
  await vault.setGame(await game.getAddress());
  await game.setProvider(await rng.getAddress());
  await game.setOperator(operator.address, true);

  // the sponsor's one-time approval — every prize card flows sponsor -> vault
  await mc.connect(sponsor).setApprovalForAll(await vault.getAddress(), true);

  for (const p of [alice, bob, carol]) {
    await usdc.mint(p.address, U(100_000));
    await usdc.connect(p).approve(await game.getAddress(), ethers.MaxUint256);
  }

  return { usdc, mc, vault, game, rng, owner, operator, sponsor, alice, bob, carol };
}

/// Deploy + mint, vault and stock `n` prize cards (token ids 1..n, rack slots 0..n-1).
async function stocked(n = 1) {
  const d = await deploy();
  for (let i = 1; i <= n; i++) {
    await d.mc.connect(d.operator).mint(d.sponsor.address, M(`Slab${i}`));
    await d.vault.connect(d.sponsor).deposit(i);
    await d.game.stockPrize(i, PRIZE_VALUE, WIN_PPM);
  }
  return d;
}

describe("SlabzScratch — the rack (stocking + withdrawal)", function () {
  it("a card must already be vaulted to stock — the rack can never be unfunded", async () => {
    const d = await deploy();
    await d.mc.connect(d.operator).mint(d.sponsor.address, M("Slab1"));
    await expect(d.game.stockPrize(1, PRIZE_VALUE, WIN_PPM)).to.be.revertedWith("not deposited");

    await d.vault.connect(d.sponsor).deposit(1);
    await expect(d.game.stockPrize(1, PRIZE_VALUE, WIN_PPM))
      .to.emit(d.game, "PrizeStocked")
      .withArgs(0, 1, PRIZE_VALUE, WIN_PPM);
    expect(await d.vault.status(1)).to.equal(2n); // Locked — the sponsor can no longer pull it
    await expect(d.vault.connect(d.sponsor).withdraw(1)).to.be.revertedWith("not withdrawable");
    expect(await d.game.availableCount()).to.equal(1n);
  });

  it("stocking guards: zero value, bad ppm", async () => {
    const d = await deploy();
    await d.mc.connect(d.operator).mint(d.sponsor.address, M("Slab1"));
    await d.vault.connect(d.sponsor).deposit(1);
    await expect(d.game.stockPrize(1, 0, WIN_PPM)).to.be.revertedWith("value=0");
    await expect(d.game.stockPrize(1, PRIZE_VALUE, 0)).to.be.revertedWith("bad ppm");
    await expect(d.game.stockPrize(1, PRIZE_VALUE, 1_000_001)).to.be.revertedWith("bad ppm");
  });

  it("withdrawPrize works ONLY while Available and returns the card to its sponsor", async () => {
    const d = await stocked(2);
    await expect(d.game.withdrawPrize(0))
      .to.emit(d.game, "PrizeWithdrawn")
      .withArgs(0, 1, d.sponsor.address);
    expect(await d.mc.ownerOf(1)).to.equal(d.sponsor.address);
    expect(await d.game.availableCount()).to.equal(1n);

    await d.game.connect(d.alice).buyTicket(); // locks slot 1 (slot 0 is Withdrawn)
    expect((await d.game.tickets(1)).prizeIndex).to.equal(1n);
    await expect(d.game.withdrawPrize(1)).to.be.revertedWith("not available"); // Held
    await d.rng.fulfill(1, 0); // win → Awarded
    await expect(d.game.withdrawPrize(1)).to.be.revertedWith("not available"); // Awarded
  });

  it("withdrawing the whole rack closes the window: buy refuses 'rack empty'", async () => {
    const d = await stocked(1);
    await d.game.withdrawPrize(0);
    expect((await d.game.playable())[1]).to.equal("rack empty");
    await expect(d.game.connect(d.alice).buyTicket()).to.be.revertedWith("rack empty");
  });

  it("only owner can touch the levers", async () => {
    const d = await deploy();
    await expect(d.game.connect(d.alice).stockPrize(1, PRIZE_VALUE, WIN_PPM)).to.be.reverted;
    await expect(d.game.connect(d.alice).withdrawPrize(0)).to.be.reverted;
    await expect(d.game.connect(d.alice).setTicketPrice(U(25))).to.be.reverted;
    await expect(d.game.connect(d.alice).setPaused(true)).to.be.reverted;
    await expect(d.game.connect(d.alice).setMaxTicketsPerWalletDay(1)).to.be.reverted;
    await expect(d.game.connect(d.alice).skim(d.alice.address, 1)).to.be.reverted;
  });
});

describe("SlabzScratch — tickets", function () {
  it("buyTicket pulls the exact price, locks the FRONT card, and emits the frozen terms", async () => {
    const d = await stocked(2);
    const before = await d.usdc.balanceOf(d.alice.address);
    await expect(d.game.connect(d.alice).buyTicket())
      .to.emit(d.game, "TicketBought")
      .withArgs(1, d.alice.address, 0, 1, TICKET, PRIZE_VALUE, WIN_PPM, 1, false);
    expect(await d.usdc.balanceOf(d.alice.address)).to.equal(before - TICKET);
    expect((await d.game.prizes(0)).state).to.equal(2n); // Held
    expect(await d.game.availableCount()).to.equal(1n);
    expect((await d.game.currentPrize()).prizeIndex).to.equal(1n); // the next ticket plays for the next card
  });

  it("an empty rack refuses tickets — never the other way around", async () => {
    const d = await deploy(); // nothing stocked
    await expect(d.game.connect(d.alice).buyTicket()).to.be.revertedWith("rack empty");
    await expect(d.game.connect(d.operator).freeTicket(d.alice.address)).to.be.revertedWith("rack empty");
  });

  it("concurrent tickets lock successive cards; one more than the rack holds refuses", async () => {
    const d = await stocked(3);
    await d.game.connect(d.alice).buyTicket();
    await d.game.connect(d.bob).buyTicket();
    await d.game.connect(d.carol).buyTicket();
    expect((await d.game.tickets(1)).prizeIndex).to.equal(0n);
    expect((await d.game.tickets(2)).prizeIndex).to.equal(1n);
    expect((await d.game.tickets(3)).prizeIndex).to.equal(2n);
    expect(await d.game.availableCount()).to.equal(0n);
    expect((await d.game.currentPrize()).exists).to.equal(false);
    await expect(d.game.connect(d.alice).buyTicket()).to.be.revertedWith("rack empty");
  });

  it("a re-price never moves a live ticket (price/value/odds frozen at purchase)", async () => {
    const d = await stocked(2);
    await d.game.connect(d.alice).buyTicket(); // frozen: $10 / $150 / 5%
    await d.game.setTicketPrice(U(25)); // house re-prices mid-flight
    await d.rng.fulfill(1, WIN_PPM - 1); // old odds: 49999 < 50000 → still a win
    const t = await d.game.tickets(1);
    expect(t.status).to.equal(3n); // Won
    expect(t.priceUsdc).to.equal(TICKET);
    expect(t.prizeValueUsdc).to.equal(PRIZE_VALUE);
    expect(t.winChancePpm).to.equal(WIN_PPM);

    const before = await d.usdc.balanceOf(d.bob.address);
    await d.game.connect(d.bob).buyTicket(); // the NEXT ticket pays the new price
    expect(await d.usdc.balanceOf(d.bob.address)).to.equal(before - U(25));
    expect((await d.game.tickets(2)).priceUsdc).to.equal(U(25));
  });

  it("setTicketPrice guards zero; default launch price is $10", async () => {
    const d = await deploy();
    expect(await d.game.ticketPriceUsdc()).to.equal(TICKET);
    await expect(d.game.setTicketPrice(0)).to.be.revertedWith("price=0");
  });

  it("daily cap: blocks at the limit, resets next UTC day", async () => {
    const d = await stocked(3);
    await d.game.setMaxTicketsPerWalletDay(2);
    await d.game.connect(d.alice).buyTicket();
    await d.game.connect(d.alice).buyTicket();
    await expect(d.game.connect(d.alice).buyTicket()).to.be.revertedWith("daily limit");
    await ethers.provider.send("evm_increaseTime", [DAY]);
    await ethers.provider.send("evm_mine", []);
    await d.game.connect(d.alice).buyTicket();
  });

  it("free tickets count toward the same daily cap (no cap bypass)", async () => {
    const d = await stocked(2);
    await d.game.setMaxTicketsPerWalletDay(1);
    await d.game.connect(d.operator).freeTicket(d.alice.address);
    await expect(d.game.connect(d.alice).buyTicket()).to.be.revertedWith("daily limit");
  });

  it("blocklist and pause gate new tickets (paid and free)", async () => {
    const d = await stocked(3);
    await d.game.setBlocked(d.bob.address, true);
    await expect(d.game.connect(d.bob).buyTicket()).to.be.revertedWith("blocked");
    await expect(d.game.connect(d.operator).freeTicket(d.bob.address)).to.be.revertedWith("blocked");

    await d.game.setPaused(true);
    await expect(d.game.connect(d.alice).buyTicket()).to.be.revertedWith("paused");
    await expect(d.game.connect(d.operator).freeTicket(d.alice.address)).to.be.revertedWith("paused");
    await d.game.setPaused(false);
    await d.game.connect(d.alice).buyTicket();
  });

  it("a pending ticket resolves even while paused (its randomness is already bought)", async () => {
    const d = await stocked(1);
    await d.game.connect(d.alice).buyTicket();
    await d.game.setPaused(true);
    await d.rng.fulfill(1, 0);
    expect((await d.game.tickets(1)).status).to.equal(3n); // Won
  });

  it("free ticket pays nothing, rides the same rack + odds, and can win", async () => {
    const d = await stocked(1);
    await expect(d.game.connect(d.operator).freeTicket(d.carol.address))
      .to.emit(d.game, "TicketBought")
      .withArgs(1, d.carol.address, 0, 1, 0, PRIZE_VALUE, WIN_PPM, 1, true);
    expect(await d.usdc.balanceOf(await d.game.getAddress())).to.equal(0n); // nothing pulled
    await d.rng.fulfill(1, WIN_PPM - 1); // same posted odds
    await d.game.connect(d.carol).claimPrize(1);
    expect(await d.mc.ownerOf(1)).to.equal(d.carol.address);
  });

  it("freeTicket is operator-only", async () => {
    const d = await stocked(1);
    await expect(d.game.connect(d.alice).freeTicket(d.alice.address)).to.be.revertedWith("not operator");
  });

  it("ticket history is recorded and pageable", async () => {
    const d = await stocked(2);
    await d.game.connect(d.alice).buyTicket();
    await d.rng.fulfill(1, 999_999);
    await d.game.connect(d.alice).buyTicket();
    expect(await d.game.ticketCountOf(d.alice.address)).to.equal(2n);
    expect(await d.game.ticketsOfSlice(d.alice.address, 0, 10)).to.deep.equal([1n, 2n]);
    expect(await d.game.ticketsOfSlice(d.alice.address, 1, 10)).to.deep.equal([2n]);
  });
});

describe("SlabzScratch — resolution", function () {
  it("roll boundary: ppm-1 wins, ppm loses (posted odds are exact)", async () => {
    const d = await stocked(2);
    await d.game.connect(d.alice).buyTicket();
    await expect(d.rng.fulfill(1, WIN_PPM - 1))
      .to.emit(d.game, "TicketResolved")
      .withArgs(1, d.alice.address, 0, WIN_PPM - 1, true);

    await d.game.connect(d.bob).buyTicket(); // slot 0 is Awarded → plays for slot 1
    await expect(d.rng.fulfill(2, WIN_PPM))
      .to.emit(d.game, "TicketResolved")
      .withArgs(2, d.bob.address, 1, WIN_PPM, false);
  });

  it("only the provider can fulfill; unknown and replayed ids revert", async () => {
    const d = await stocked(1);
    await d.game.connect(d.alice).buyTicket();
    await expect(d.game.connect(d.alice).fulfillRandomness(1, 0)).to.be.revertedWith("not provider");
    await d.rng.fulfill(1, 0);
    await expect(d.rng.fulfill(1, 0)).to.be.revertedWith("unknown request"); // replay is dead
  });

  it("loss returns the card to the FRONT of the rack — the next ticket plays for it again", async () => {
    const d = await stocked(2);
    await d.game.connect(d.alice).buyTicket(); // locks slot 0
    await d.game.connect(d.bob).buyTicket(); //   locks slot 1 — rack now empty
    await expect(d.game.connect(d.carol).buyTicket()).to.be.revertedWith("rack empty");

    await d.rng.fulfill(1, 999_999); // alice loses → slot 0 back at the front
    expect((await d.game.prizes(0)).state).to.equal(1n); // Available again, same index
    expect((await d.game.currentPrize()).prizeIndex).to.equal(0n);
    await expect(d.game.connect(d.carol).buyTicket())
      .to.emit(d.game, "TicketBought")
      .withArgs(3, d.carol.address, 0, 1, TICKET, PRIZE_VALUE, WIN_PPM, 3, false);
  });

  it("cursor pull-back: a loss behind a terminal front slot re-opens its index for sale", async () => {
    const d = await stocked(3);
    await d.game.connect(d.alice).buyTicket(); // slot 0
    await d.game.connect(d.bob).buyTicket(); //   slot 1
    await d.rng.fulfill(1, 0); // alice wins slot 0
    await d.game.connect(d.alice).claimPrize(1); // slot 0 terminal (Claimed)

    await d.game.connect(d.carol).buyTicket(); // skips Claimed 0 + Held 1 → locks slot 2
    expect((await d.game.tickets(3)).prizeIndex).to.equal(2n);
    expect(await d.game.prizeCursor()).to.equal(1n); // persisted past the terminal slot only

    await d.rng.fulfill(2, 999_999); // bob loses → slot 1 Available at its OLD index
    expect((await d.game.currentPrize()).prizeIndex).to.equal(1n);
    await expect(d.game.connect(d.alice).buyTicket())
      .to.emit(d.game, "TicketBought")
      .withArgs(4, d.alice.address, 1, 2, TICKET, PRIZE_VALUE, WIN_PPM, 4, false);
  });

  it("retry: blocked before timeout, re-requests after; the stale id can no longer resolve", async () => {
    const d = await stocked(1);
    await d.game.connect(d.alice).buyTicket();
    await expect(d.game.retryRandomness(1)).to.be.revertedWith("not timed out");

    await ethers.provider.send("evm_increaseTime", [3601]);
    await ethers.provider.send("evm_mine", []);
    await expect(d.game.connect(d.bob).retryRandomness(1)) // anyone may retry…
      .to.emit(d.game, "RandomnessRetried")
      .withArgs(1, 1, 2);

    await expect(d.rng.fulfill(1, 0)).to.be.revertedWith("unknown request"); // stale id is dead
    await d.rng.fulfill(2, 0);
    expect((await d.game.tickets(1)).player).to.equal(d.alice.address); // …but the ticket is alice's
    expect((await d.game.tickets(1)).status).to.equal(3n); // Won
  });

  it("retry refuses resolved tickets", async () => {
    const d = await stocked(1);
    await d.game.connect(d.alice).buyTicket();
    await d.rng.fulfill(1, 999_999);
    await ethers.provider.send("evm_increaseTime", [3601]);
    await ethers.provider.send("evm_mine", []);
    await expect(d.game.retryRandomness(1)).to.be.revertedWith("nothing pending");
  });

  it("randomnessTimeout floor: cannot be set under 10 minutes", async () => {
    const d = await deploy();
    await expect(d.game.setRandomnessTimeout(599)).to.be.revertedWith("timeout too short");
    await d.game.setRandomnessTimeout(600);
  });
});

describe("SlabzScratch — claims", function () {
  it("win holds the card Awarded; only the winner claims; the vault releases the mirror", async () => {
    const d = await stocked(1);
    await d.game.connect(d.alice).buyTicket();
    await d.rng.fulfill(1, 0);
    const p = await d.game.prizes(0);
    expect(p.state).to.equal(3n); // Awarded — held for the winner, off the rack
    expect(p.wonByTicket).to.equal(1n);
    await expect(d.game.connect(d.bob).buyTicket()).to.be.revertedWith("rack empty"); // not resellable

    await expect(d.game.connect(d.bob).claimPrize(1)).to.be.revertedWith("not winner");
    await expect(d.game.connect(d.alice).claimPrize(1))
      .to.emit(d.game, "PrizeClaimed")
      .withArgs(1, 0, 1, d.alice.address);
    expect(await d.mc.ownerOf(1)).to.equal(d.alice.address);
    expect(await d.mc.state(1)).to.equal(SYNCING); // leaving escrow re-points the real card

    await expect(d.game.connect(d.alice).claimPrize(1)).to.be.revertedWith("not claimable"); // once
  });

  it("pending and lost tickets are not claimable", async () => {
    const d = await stocked(1);
    await d.game.connect(d.alice).buyTicket();
    await expect(d.game.connect(d.alice).claimPrize(1)).to.be.revertedWith("not claimable"); // pending
    await d.rng.fulfill(1, 999_999);
    await expect(d.game.connect(d.alice).claimPrize(1)).to.be.revertedWith("not claimable"); // lost
  });

  it("a blocked winner can still claim — it's their card", async () => {
    const d = await stocked(1);
    await d.game.connect(d.alice).buyTicket();
    await d.rng.fulfill(1, 0);
    await d.game.setBlocked(d.alice.address, true);
    await d.game.connect(d.alice).claimPrize(1);
    expect(await d.mc.ownerOf(1)).to.equal(d.alice.address);
  });
});

describe("SlabzScratch — skim + playable", function () {
  it("skim withdraws ticket revenue (prizes are cards — every dollar here is revenue)", async () => {
    const d = await stocked(2);
    await d.game.connect(d.alice).buyTicket();
    await d.game.connect(d.bob).buyTicket();
    await expect(d.game.skim(ethers.ZeroAddress, 1)).to.be.revertedWith("to=0");
    await expect(d.game.skim(d.owner.address, 0)).to.be.revertedWith("zero");
    await expect(d.game.skim(d.owner.address, U(20)))
      .to.emit(d.game, "Skimmed")
      .withArgs(d.owner.address, U(20));
    expect(await d.usdc.balanceOf(d.owner.address)).to.equal(U(20));
    expect(await d.usdc.balanceOf(await d.game.getAddress())).to.equal(0n);
  });

  it("playable() reasons: paused, provider unset, rack empty, open", async () => {
    const d = await stocked(1);
    expect((await d.game.playable())[0]).to.equal(true);

    await d.game.setPaused(true);
    expect((await d.game.playable())[1]).to.equal("paused");
    await d.game.setPaused(false);

    const dEmpty = await deploy(); // provider wired, nothing stocked
    expect((await dEmpty.game.playable())[1]).to.equal("rack empty");

    const Game = await ethers.getContractFactory("SlabzScratch");
    const bare = await Game.deploy(d.owner.address, await d.usdc.getAddress(), await d.vault.getAddress());
    await bare.waitForDeployment(); // no provider wired yet
    expect((await bare.playable())[1]).to.equal("provider unset");
  });
});
