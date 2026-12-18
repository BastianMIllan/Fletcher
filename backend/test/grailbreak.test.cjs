const { expect } = require("chai");
const { ethers } = require("hardhat");

const FREE = 1n, SYNCING = 6n;
const TOK = (n) => BigInt(n) * 10n ** 18n; // $SCALPERS, 18 decimals
const M = (s) => ethers.id(s); // bytes32 stand-in for a Solana mint
const PPM_IN_500 = 2000; // 1-in-500 natural crack odds

// Launch config from the spec: $2,300 card, $5/hit at $0.005 → 1,000 tokens, cap 1,000 hits.
const HIT_COST = TOK(1000);

async function deploy() {
  const [owner, operator, founder, alice, bob, carol] = await ethers.getSigners();

  const Token = await ethers.getContractFactory("SCALPERSToken");
  const token = await Token.deploy(owner.address, TOK(1_000_000_000));
  await token.waitForDeployment();

  const MC = await ethers.getContractFactory("MirrorCard");
  const mc = await MC.deploy(owner.address, "https://meta.scalpers/");
  await mc.waitForDeployment();

  const Vault = await ethers.getContractFactory("PrizeVault");
  const vault = await Vault.deploy(owner.address, await mc.getAddress());
  await vault.waitForDeployment();

  const Game = await ethers.getContractFactory("GrailBreak");
  const game = await Game.deploy(owner.address, await token.getAddress(), await vault.getAddress());
  await game.waitForDeployment();

  const Rng = await ethers.getContractFactory("MockRandomnessProvider");
  const rng = await Rng.deploy();
  await rng.waitForDeployment();

  await mc.setOperator(operator.address, true);
  await mc.setMover(await vault.getAddress(), true); // vault escrows like the marketplace
  await vault.setGame(await game.getAddress());
  await game.setProvider(await rng.getAddress());
  await game.setOperator(operator.address, true);

  // the founder's $2,300 prize card, mirrored as token #1
  await mc.connect(operator).mint(founder.address, M("GrailSlab1"));
  await mc.connect(founder).setApprovalForAll(await vault.getAddress(), true);

  // players hold $SCALPERS and have approved the game to burn it
  for (const p of [alice, bob, carol]) {
    await token.transfer(p.address, TOK(100_000));
    await token.connect(p).approve(await game.getAddress(), ethers.MaxUint256);
  }

  return { token, mc, vault, game, rng, owner, operator, founder, alice, bob, carol };
}

async function vaultedGame(opts = {}) {
  const d = await deploy();
  await d.vault.connect(d.founder).deposit(1);
  await d.game.createGame(1, HIT_COST, opts.ppm ?? PPM_IN_500, opts.maxHits ?? 1000, opts.maxHitsPerWallet ?? 0);
  return d;
}

describe("GrailBreak — round lifecycle", function () {
  it("round cannot open unless the prize is already vaulted", async () => {
    const { game } = await deploy();
    await expect(game.createGame(1, HIT_COST, PPM_IN_500, 1000, 0)).to.be.revertedWith("not deposited");
  });

  it("deposit vaults the prize without a Solana re-sync (vault is a mover); lock freezes it", async () => {
    const { mc, vault, game, founder } = await deploy();
    await vault.connect(founder).deposit(1);
    expect(await mc.ownerOf(1)).to.equal(await vault.getAddress());
    expect(await mc.state(1)).to.equal(FREE); // escrow move — no Syncing round-trip

    await expect(game.createGame(1, HIT_COST, PPM_IN_500, 1000, 0))
      .to.emit(game, "GameCreated").withArgs(1, 1, HIT_COST, PPM_IN_500, 1000, 0);
    expect(await vault.status(1)).to.equal(2n); // Locked
  });

  it("sponsor can withdraw an unbound prize, but never a locked one", async () => {
    const { vault, game, founder, mc, operator } = await deploy();
    await vault.connect(founder).deposit(1);
    await vault.connect(founder).withdraw(1);
    expect(await mc.ownerOf(1)).to.equal(founder.address);
    expect(await mc.state(1)).to.equal(SYNCING); // leaving escrow re-points the real card

    // a second prize, bound to a round → withdraw is gone for good
    await mc.connect(operator).mint(founder.address, M("GrailSlab2"));
    await vault.connect(founder).deposit(2);
    await game.createGame(2, HIT_COST, PPM_IN_500, 1000, 0);
    await expect(vault.connect(founder).withdraw(2)).to.be.revertedWith("not withdrawable");
  });

  it("nobody but the game can release a locked prize — owner included", async () => {
    const { vault, owner, founder } = await vaultedGame();
    await expect(vault.connect(owner).release(1, owner.address)).to.be.revertedWith("not game");
    await expect(vault.connect(founder).release(1, founder.address)).to.be.revertedWith("not game");
  });

  it("cancel returns the prize to the sponsor at zero hits; impossible after the first hit", async () => {
    const d = await vaultedGame();
    await d.game.connect(d.alice).hit(1);
    await expect(d.game.cancelGame(1)).to.be.revertedWith("hits taken - cannot cancel");

    // a fresh round with no hits can cancel
    const d2 = await vaultedGame();
    await expect(d2.game.cancelGame(1)).to.emit(d2.game, "GameCancelled").withArgs(1);
    expect(await d2.mc.ownerOf(1)).to.equal(d2.founder.address);
  });

  it("creation guards: zero cost, ppm > 100%, zero maxHits", async () => {
    const { vault, game, founder } = await deploy();
    await vault.connect(founder).deposit(1);
    await expect(game.createGame(1, 0, PPM_IN_500, 1000, 0)).to.be.revertedWith("cost=0");
    await expect(game.createGame(1, HIT_COST, 1_000_001, 1000, 0)).to.be.revertedWith("ppm > 100%");
    await expect(game.createGame(1, HIT_COST, PPM_IN_500, 0, 0)).to.be.revertedWith("maxHits=0");
  });
});

describe("GrailBreak — hits + burns", function () {
  it("hit burns the exact round-fixed cost (total supply decreases) and earns a shard", async () => {
    const { token, game, alice } = await vaultedGame();
    const supplyBefore = await token.totalSupply();
    const balBefore = await token.balanceOf(alice.address);

    await expect(game.connect(alice).hit(1))
      .to.emit(game, "Hit").withArgs(1, 0, alice.address, HIT_COST, 1, false)
      .and.to.emit(game, "ShardEarned").withArgs(alice.address, 1, 1);

    expect(await token.totalSupply()).to.equal(supplyBefore - HIT_COST); // real burn
    expect(await token.balanceOf(alice.address)).to.equal(balBefore - HIT_COST);
    expect(await game.shards(alice.address)).to.equal(1n);
    expect((await game.games(1)).totalTokensBurned).to.equal(HIT_COST);
  });

  it("one hit in flight at a time: second hit reverts until randomness resolves", async () => {
    const { game, rng, alice, bob } = await vaultedGame();
    await game.connect(alice).hit(1);
    await expect(game.connect(bob).hit(1)).to.be.revertedWith("hit pending");

    await rng.fulfill(1, 500_000); // 500000 % 1e6 ≥ 2000 → glass holds
    await game.connect(bob).hit(1); // queue is open again
  });

  it("no-crack resolution: glass holds, round stays active", async () => {
    const { game, rng, alice } = await vaultedGame();
    await game.connect(alice).hit(1);
    await expect(rng.fulfill(1, 500_000))
      .to.emit(game, "HitResolved").withArgs(1, 0, alice.address, 500_000, false);
    expect((await game.games(1)).state).to.equal(1n); // Active
  });

  it("per-wallet hit limit + blocklist (compliance switches)", async () => {
    const { game, rng, alice, bob, owner } = await vaultedGame({ maxHitsPerWallet: 1 });
    await game.connect(alice).hit(1);
    await rng.fulfill(1, 500_000);
    await expect(game.connect(alice).hit(1)).to.be.revertedWith("wallet hit limit");

    await game.connect(owner).setBlocked(bob.address, true);
    await expect(game.connect(bob).hit(1)).to.be.revertedWith("blocked");
  });

  it("pause blocks new hits; the in-flight hit still resolves", async () => {
    const { game, rng, alice, bob } = await vaultedGame();
    await game.connect(alice).hit(1);
    await game.setGamePaused(1, true);
    await rng.fulfill(1, 1); // pending hit resolves even while paused — and 1 < 2000 cracks
    expect((await game.games(1)).winner).to.equal(alice.address);

    const d2 = await vaultedGame();
    await d2.game.setGamePaused(1, true);
    await expect(d2.game.connect(bob).hit(1)).to.be.revertedWith("round paused");
    await d2.game.setGamePaused(1, false);
    await d2.game.connect(bob).hit(1);
  });

  it("free entry (operator-submitted) burns nothing but is a full ticket — it can win", async () => {
    const { token, game, rng, operator, carol } = await vaultedGame();
    const supplyBefore = await token.totalSupply();
    await expect(game.connect(operator).freeHit(1, carol.address))
      .to.emit(game, "Hit").withArgs(1, 0, carol.address, 0, 1, true);
    expect(await token.totalSupply()).to.equal(supplyBefore); // no burn
    expect(await game.shards(carol.address)).to.equal(1n);

    await rng.fulfill(1, 1999); // < 2000 → crack
    expect((await game.games(1)).winner).to.equal(carol.address);
  });

  it("freeHit is operator-only", async () => {
    const { game, alice } = await vaultedGame();
    await expect(game.connect(alice).freeHit(1, alice.address)).to.be.revertedWith("not operator");
  });
});

describe("GrailBreak — winning + claiming", function () {
  it("natural crack: hitter wins, claims the mirror, ownership re-syncs to Solana", async () => {
    const { mc, game, rng, alice } = await vaultedGame();
    await game.connect(alice).hit(1);
    await expect(rng.fulfill(1, 1500)) // 1500 < 2000 → crack
      .to.emit(game, "SlabBroken").withArgs(1, alice.address, true, 0);

    await expect(game.connect(alice).claimPrize(1))
      .to.emit(game, "PrizeClaimed").withArgs(1, alice.address, 1);
    expect(await mc.ownerOf(1)).to.equal(alice.address);
    expect(await mc.state(1)).to.equal(SYNCING); // real card re-points to the winner

    await expect(game.connect(alice).claimPrize(1)).to.be.revertedWith("claimed");
  });

  it("only the winner can claim; nobody can hit a broken slab", async () => {
    const { game, rng, alice, bob } = await vaultedGame();
    await game.connect(alice).hit(1);
    await rng.fulfill(1, 0);
    await expect(game.connect(bob).claimPrize(1)).to.be.revertedWith("not winner");
    await expect(game.connect(bob).hit(1)).to.be.revertedWith("not active");
  });

  it("fallback at maxHits: no natural crack → randomness picks one previous hit", async () => {
    const { game, rng, alice, bob, carol } = await vaultedGame({ maxHits: 3 });
    const hitters = [alice, bob, carol];
    for (let i = 0; i < 3; i++) {
      await game.connect(hitters[i]).hit(1);
      if (i < 2) await rng.fulfill(i + 1, 999_999); // glass holds
    }
    // final hit also misses naturally → fallback raffle over all 3 hits
    const word = 999_999n;
    const expectIdx = BigInt(ethers.solidityPackedKeccak256(["uint256", "uint256", "string"], [word, 1, "grail-fallback"])) % 3n;
    const expectedWinner = hitters[Number(expectIdx)].address;

    await expect(rng.fulfill(3, word))
      .to.emit(game, "SlabBroken").withArgs(1, expectedWinner, false, expectIdx);
    expect((await game.games(1)).winner).to.equal(expectedWinner);
    await game.connect(hitters[Number(expectIdx)]).claimPrize(1);
  });

  it("hit history is recorded and pageable", async () => {
    const { game, rng, alice, bob } = await vaultedGame();
    await game.connect(alice).hit(1);
    await rng.fulfill(1, 500_000);
    await game.connect(bob).hit(1);
    await rng.fulfill(2, 500_000);
    expect(await game.hitterAt(1, 0)).to.equal(alice.address);
    expect(await game.hittersSlice(1, 0, 10)).to.deep.equal([alice.address, bob.address]);
    expect(await game.hitsByWallet(1, alice.address)).to.equal(1n);
  });
});

describe("GrailBreak — randomness safety", function () {
  it("only the provider can fulfill; unknown request ids revert", async () => {
    const { game, alice } = await vaultedGame();
    await game.connect(alice).hit(1);
    await expect(game.connect(alice).fulfillRandomness(1, 0)).to.be.revertedWith("not provider");
  });

  it("retry: blocked before timeout, re-requests after; the stale request can no longer win", async () => {
    const { game, rng, alice } = await vaultedGame();
    await game.connect(alice).hit(1);
    await expect(game.retryRandomness(1)).to.be.revertedWith("not timed out");

    await ethers.provider.send("evm_increaseTime", [3601]);
    await ethers.provider.send("evm_mine", []);
    await expect(game.retryRandomness(1)).to.emit(game, "RandomnessRetried").withArgs(1, 1, 2);

    await expect(rng.fulfill(1, 0)).to.be.revertedWith("unknown request"); // stale id is dead
    await rng.fulfill(2, 0); // the retried request resolves — same hitter wins
    expect((await game.games(1)).winner).to.equal(alice.address);
  });

  it("retry never changes whose hit it is", async () => {
    const { game, rng, alice, bob } = await vaultedGame();
    await game.connect(alice).hit(1);
    await ethers.provider.send("evm_increaseTime", [3601]);
    await ethers.provider.send("evm_mine", []);
    await game.connect(bob).retryRandomness(1); // anyone may retry…
    await rng.fulfill(2, 0);
    expect((await game.games(1)).winner).to.equal(alice.address); // …but the ticket is alice's
  });
});
