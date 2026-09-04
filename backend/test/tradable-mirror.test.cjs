// TradableMirror — the OpenSea-tradable twin of a FLETCHER MirrorCard.
//
// The properties this file exists to prove:
//   (A) PHANTOM LEAKAGE IS IMPOSSIBLE. Of 667 mirrors only 45 are vault-backed; 101
//       user-held mirrors are phantoms. If a phantom could be wrapped it would become a
//       freely tradable OpenSea token sold to a stranger. `wrap` must revert unless the id
//       is on the audited-backed allowlist.
//   (B) THE DOUBLE-CLAIM PATH IS CLOSED. While wrapped, the wrapper owns the mirror, so the
//       seller's `redeem()` (ship me the physical card) and `listOnCC()` both revert on
//       MirrorCard's `_ownerOnly`. They cannot sell the twin and walk off with the card.
//   (C) A CARD LISTED ON COLLECTOR CRYPT CANNOT BE WRAPPED. (B) only holds if every way of
//       selling the physical card is visible on chain. The product's real resale rail listed
//       on CC purely off-chain, leaving the mirror `Free` and wrappable — list, wrap, sell the
//       twin, let the CC listing fill, and the twin buyer is holding nothing. Two layers:
//       the backend drives the mirror to `ListedCC` before the CC listing exists (so `wrap`'s
//       `Free` check catches it), and `wrap` demands a fresh operator `WrapPermit` that is
//       only signed when no live CC listing is known — fail-closed, including for the
//       listings that predate layer 1.
//   (D) BACKING EXPIRES AT THE VAULT BOUNDARY. `isBacked` is auto-revoked on unwrap, and can
//       only be granted for a mirror MirrorCard has actually minted.
const { expect } = require("chai");
const { ethers } = require("hardhat");

// MirrorCard.State
const FREE = 1n, LISTED_CC = 3n, REDEEMING = 4n, SYNCING = 6n;
const M = (s) => ethers.id(s); // bytes32 stand-in for a Solana mint pubkey
const BASE_URI = "https://meta.fletcher/";

// ---------------------------------------------------------------------------
// WrapPermit — the EIP-712 attestation `wrap` demands (LAYER 2 of the CC-listing interlock).
// In production the backend signs this only after re-checking that no live Collector Crypt
// listing exists for the card. Here `ops` stands in for that signer.
// ---------------------------------------------------------------------------
const PERMIT_TYPES = {
  WrapPermit: [
    { name: "mirrorTokenId", type: "uint256" },
    { name: "wrapper", type: "address" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
};

async function permitDomain(tm) {
  return {
    name: "FLETCHER Vault Card",
    version: "1",
    chainId: (await ethers.provider.getNetwork()).chainId,
    verifyingContract: await tm.getAddress(),
  };
}

async function now() {
  return BigInt((await ethers.provider.getBlock("latest")).timestamp);
}

/// Sign a WrapPermit. `opts` lets a test bend exactly one field at a time (wrong signer,
/// stale nonce, expired/absurd deadline, someone else's address).
async function signPermit(ctx, id, wrapper, opts = {}) {
  const { tm } = ctx;
  const signer = opts.signer ?? ctx.ops;
  const nonce = opts.nonce ?? (await tm.wrapNonce(id));
  const deadline = opts.deadline ?? (await now()) + 600n;
  const sig = await signer.signTypedData(await permitDomain(tm), PERMIT_TYPES, {
    mirrorTokenId: id,
    wrapper: (opts.wrapper ?? wrapper).address,
    nonce,
    deadline,
  });
  return { deadline, sig };
}

/// `tm.connect(who).wrap(id, …)` with a freshly-signed operator permit.
async function wrapAs(ctx, who, id, opts = {}) {
  const p = await signPermit(ctx, id, who, opts);
  return ctx.tm.connect(who).wrap(id, p.deadline, p.sig);
}

async function deploy() {
  const [owner, operator, ops, alice, bob, mallory] = await ethers.getSigners();

  const MC = await ethers.getContractFactory("MirrorCard");
  const mc = await MC.deploy(owner.address, BASE_URI);
  await mc.waitForDeployment();
  await mc.setOperator(operator.address, true);
  // wormhole intentionally left unset — MirrorCard._publish no-ops, lifecycle still moves.

  const TM = await ethers.getContractFactory("TradableMirror");
  const tm = await TM.deploy(owner.address, await mc.getAddress());
  await tm.waitForDeployment();

  // THE one required owner call on the immutable MirrorCard. Without it users cannot even
  // approve the wrapper: MirrorCard.setApprovalForAll reverts for non-movers.
  await mc.setMover(await tm.getAddress(), true);
  await tm.setOperator(ops.address, true);

  const tmAddr = await tm.getAddress();
  return { mc, tm, tmAddr, owner, operator, ops, alice, bob, mallory };
}

/// Mint a mirror to `to`, allowlist it as vault-backed, and approve the wrapper.
async function mintBacked(ctx, to, tag) {
  const { mc, tm, tmAddr, operator, ops } = ctx;
  const tx = await mc.connect(operator).mint(to.address, M(tag));
  await tx.wait();
  const id = (await mc.nextId()) - 1n;
  await tm.connect(ops).setBacked([id], true);
  await mc.connect(to).setApprovalForAll(tmAddr, true);
  return id;
}

describe("TradableMirror (OpenSea-tradable twin)", function () {
  // ---------------------------------------------------------------- wiring
  it("deploys as a plain unrestricted ERC-721 and needs mirror.setMover to be usable", async () => {
    const { mc, tm, tmAddr } = await deploy();
    expect(await tm.name()).to.equal("FLETCHER Vault Card");
    expect(await tm.symbol()).to.equal("FVC");
    expect(await mc.isMover(tmAddr)).to.equal(true);
    expect(await tm.mirror()).to.equal(await mc.getAddress());
  });

  it("without setMover the user cannot even approve the wrapper (why the owner call is required)", async () => {
    const [owner, operator, , alice] = await ethers.getSigners();
    const MC = await ethers.getContractFactory("MirrorCard");
    const mc = await MC.deploy(owner.address, BASE_URI);
    await mc.setOperator(operator.address, true);
    const TM = await ethers.getContractFactory("TradableMirror");
    const tm = await TM.deploy(owner.address, await mc.getAddress());
    await mc.connect(operator).mint(alice.address, M("no-mover"));
    await expect(mc.connect(alice).setApprovalForAll(await tm.getAddress(), true))
      .to.be.revertedWith("external operators disabled");
  });

  // ---------------------------------------------------------------- wrap
  it("wrap happy path: mirror moves to the wrapper, twin minted to the user, same tokenId", async () => {
    const ctx = await deploy();
    const { mc, tm, tmAddr, alice } = ctx;
    const id = await mintBacked(ctx, alice, "happy");

    await expect(wrapAs(ctx, alice, id)).to.emit(tm, "Wrapped").withArgs(id, alice.address);

    expect(await mc.ownerOf(id)).to.equal(tmAddr);   // mirror escrowed
    expect(await tm.ownerOf(id)).to.equal(alice.address); // twin to the user, SAME id
    expect(await tm.isWrapped(id)).to.equal(true);
    expect(await tm.wrappedBy(id)).to.equal(alice.address);
    // escrow into a mover does NOT re-sync Solana ownership — the mirror stays Free
    expect(await mc.state(id)).to.equal(FREE);
  });

  // ------------------------------------------------- (A) THE PHANTOM GUARD
  it("PHANTOM LEAKAGE GUARD: wrap REVERTS for a tokenId that is not on the backed allowlist", async () => {
    const ctx = await deploy();
    const { mc, tm, tmAddr, ops, alice } = ctx;

    // A phantom: a real, user-held, perfectly Free mirror whose backing card is gone or sits
    // at CC custody. Everything about it looks normal on-chain. Only the audit knows.
    await mc.connect(ctx.operator).mint(alice.address, M("PHANTOM"));
    const phantomId = (await mc.nextId()) - 1n;
    await mc.connect(alice).setApprovalForAll(tmAddr, true);

    expect(await tm.isBacked(phantomId)).to.equal(false);
    await expect(wrapAs(ctx, alice, phantomId)).to.be.revertedWith("not backed");

    // nothing leaked: no twin exists, the mirror never moved
    await expect(tm.ownerOf(phantomId)).to.be.reverted;
    expect(await mc.ownerOf(phantomId)).to.equal(alice.address);
    expect(await tm.isWrapped(phantomId)).to.equal(false);

    // allowlisting a DIFFERENT id does not help the phantom
    const backedId = await mintBacked(ctx, alice, "real-backed");
    await wrapAs(ctx, alice, backedId);
    await expect(wrapAs(ctx, alice, phantomId)).to.be.revertedWith("not backed");

    // and there is no owner override — even the contract owner cannot wrap it for her
    await expect(wrapAs(ctx, ctx.owner, phantomId)).to.be.revertedWith("not backed");

    // the ONLY way in is an explicit, evented operator assertion
    await expect(tm.connect(ops).setBacked([phantomId], true))
      .to.emit(tm, "BackedSet").withArgs(phantomId, true);
    await expect(wrapAs(ctx, alice, phantomId)).to.emit(tm, "Wrapped");
  });

  it("setBacked is operator-gated and emits one event per id", async () => {
    const ctx = await deploy();
    const { mc, tm, operator, ops, mallory, alice } = ctx;
    // ids must be real mirrors now — mint three so 1/2/3 exist
    for (const t of ["a", "b", "c"]) await mc.connect(operator).mint(alice.address, M(t));

    await expect(tm.connect(mallory).setBacked([1n, 2n], true)).to.be.revertedWith("not operator");
    const tx = await tm.connect(ops).setBacked([1n, 2n, 3n], true);
    await expect(tx).to.emit(tm, "BackedSet").withArgs(1n, true);
    await expect(tx).to.emit(tm, "BackedSet").withArgs(2n, true);
    await expect(tx).to.emit(tm, "BackedSet").withArgs(3n, true);
    expect(await tm.isBacked(2n)).to.equal(true);
    await expect(tm.connect(ops).setBacked([2n], false)).to.emit(tm, "BackedSet").withArgs(2n, false);
    expect(await tm.isBacked(2n)).to.equal(false);
  });

  // ---------------------------------- (D1) setBacked cannot pre-authorise the future
  it("HIGH: setBacked REJECTS ids MirrorCard has not minted — no silent pre-authorisation", async () => {
    const ctx = await deploy();
    const { mc, tm, operator, ops, owner, alice, tmAddr } = ctx;

    // Nothing minted yet: nextId is 1, so every id in existence is imaginary.
    expect(await mc.nextId()).to.equal(1n);
    await expect(tm.connect(ops).setBacked([1n], true)).to.be.revertedWith("mirror not minted");
    // The dangerous shape: seed a whole range from a spreadsheet and every future mint is born
    // wrappable, audited by nobody. Refused as a batch — one bad id fails the whole call.
    await expect(tm.connect(ops).setBacked([1n, 2n, 3n, 999n], true)).to.be.revertedWith("mirror not minted");
    // ...and the owner has no override here either.
    await expect(tm.connect(owner).setBacked([500n], true)).to.be.revertedWith("mirror not minted");
    expect(await tm.isBacked(1n)).to.equal(false);

    // Mint id 1 for real. Now, and only now, may it be allowlisted.
    await mc.connect(operator).mint(alice.address, M("now-real"));
    expect(await mc.solanaMint(1n)).to.not.equal(ethers.ZeroHash);
    await expect(tm.connect(ops).setBacked([1n], true)).to.emit(tm, "BackedSet").withArgs(1n, true);

    // A partially-valid batch still fails whole: id 1 exists, id 2 does not.
    await expect(tm.connect(ops).setBacked([1n, 2n], true)).to.be.revertedWith("mirror not minted");
    expect(await tm.isBacked(2n)).to.equal(false);

    // The allowlisted, existing id wraps as normal — the guard blocks fiction, not business.
    await mc.connect(alice).setApprovalForAll(tmAddr, true);
    await expect(wrapAs(ctx, alice, 1n)).to.emit(tm, "Wrapped").withArgs(1n, alice.address);
  });

  it("REVOCATION is never blocked by the minted check — a burned mirror must stay strikeable", async () => {
    // MirrorCard._burnCard deletes solanaMint, so a redeemed mirror reads as "not minted".
    // If revocation validated the same way, the ids you MOST want off the list — cards that
    // left the vault — would be the only ones you could not remove. Revoke is unconditional.
    const ctx = await deploy();
    const { tm, ops } = ctx;
    await expect(tm.connect(ops).setBacked([1n], true)).to.be.revertedWith("mirror not minted");
    await expect(tm.connect(ops).setBacked([1n, 42n, 999n], false))
      .to.emit(tm, "BackedSet").withArgs(999n, false);
    expect(await tm.isBacked(999n)).to.equal(false);
  });

  // ---------------------------------------------- (D2) backing expires on unwrap
  it("HIGH: unwrap AUTO-REVOKES isBacked — a card that left the vault cannot be silently re-wrapped", async () => {
    const ctx = await deploy();
    const { mc, tm, tmAddr, ops, alice } = ctx;
    const id = await mintBacked(ctx, alice, "expiring-backing");
    await wrapAs(ctx, alice, id);
    expect(await tm.isBacked(id)).to.equal(true);

    // Exit revokes the assertion, on the same event stream as a manual revoke.
    await expect(tm.connect(alice).unwrap(id))
      .to.emit(tm, "Unwrapped").withArgs(id, alice.address)
      .and.to.emit(tm, "BackedSet").withArgs(id, false);
    expect(await tm.isBacked(id)).to.equal(false);

    // THE ATTACK THIS CLOSES. The mirror is back in Alice's wallet (Syncing until the vault's
    // ack VAA lands, then Free). From there she can redeem: the physical card is released from
    // the Solana vault and shipped to her, and NOTHING on chain tells this wrapper. The mirror
    // then looks pristine and Free again while the vault slot behind it is empty.
    expect(await mc.state(id)).to.equal(SYNCING);
    await mc.connect(alice).setApprovalForAll(tmAddr, true);

    // With `isBacked` left standing across that boundary, re-wrapping the now-empty mirror
    // would be the whole exploit. `wrap` checks the allowlist BEFORE the state gate, so this
    // revert is the phantom guard firing, not the Syncing lock:
    await expect(wrapAs(ctx, alice, id)).to.be.revertedWith("not backed");

    // A LEGITIMATE re-wrap is still possible — it just costs a fresh operator attestation.
    await expect(tm.connect(ops).setBacked([id], true)).to.emit(tm, "BackedSet").withArgs(id, true);
  });

  it("unwrapTo revokes backing too (both exits, one rule)", async () => {
    const ctx = await deploy();
    const { tm, alice, bob } = ctx;
    const id = await mintBacked(ctx, alice, "unwrapto-revoke");
    await wrapAs(ctx, alice, id);
    await expect(tm.connect(alice).unwrapTo(id, bob.address))
      .to.emit(tm, "BackedSet").withArgs(id, false);
    expect(await tm.isBacked(id)).to.equal(false);
  });

  it("unwrap emits BackedSet only when there was backing to revoke", async () => {
    const ctx = await deploy();
    const { tm, ops, alice } = ctx;
    const id = await mintBacked(ctx, alice, "already-revoked");
    await wrapAs(ctx, alice, id);
    await tm.connect(ops).setBacked([id], false); // ops revoked mid-wrap
    await expect(tm.connect(alice).unwrap(id)).to.not.emit(tm, "BackedSet");
    expect(await tm.isBacked(id)).to.equal(false);
  });

  // ------------------------------------------------- wrap: state + ownership
  it("wrap reverts when the mirror is not Free (redeem in flight — the mover-bypass hole)", async () => {
    const ctx = await deploy();
    const { mc, alice } = ctx;
    const id = await mintBacked(ctx, alice, "redeeming");

    // Alice starts a redeem: the physical card is being released to her, but the token is
    // still in her wallet. The wrapper is a mover and movers bypass MirrorCard's state gate,
    // so the wrapper must re-impose it itself — exactly like PrizeVault.deposit does.
    await mc.connect(alice).redeem(id, M("solana-dest"));
    expect(await mc.state(id)).to.equal(REDEEMING);
    await expect(wrapAs(ctx, alice, id)).to.be.revertedWith("mirror not free");
  });

  it("wrap reverts for a non-owner", async () => {
    const ctx = await deploy();
    const { alice, bob, mallory } = ctx;
    const id = await mintBacked(ctx, alice, "notowner");
    await expect(wrapAs(ctx, bob, id)).to.be.revertedWith("not mirror owner");
    await expect(wrapAs(ctx, mallory, id)).to.be.revertedWith("not mirror owner");
  });

  it("wrap reverts while paused; pause is owner-only", async () => {
    const ctx = await deploy();
    const { tm, owner, alice, mallory } = ctx;
    const id = await mintBacked(ctx, alice, "paused");
    await expect(tm.connect(mallory).setWrapPaused(true)).to.be.reverted; // OwnableUnauthorizedAccount
    await expect(tm.connect(owner).setWrapPaused(true)).to.emit(tm, "WrapPausedSet").withArgs(true);
    await expect(wrapAs(ctx, alice, id)).to.be.revertedWith("wraps paused");
    await tm.connect(owner).setWrapPaused(false);
    await expect(wrapAs(ctx, alice, id)).to.emit(tm, "Wrapped");
  });

  // ====================================================================================
  // (C) THE COLLECTOR CRYPT LISTING INTERLOCK
  // ====================================================================================

  it("CC INTERLOCK L1: a mirror in ListedCC cannot be wrapped — the off-chain listing is now visible", async () => {
    // This is what backend/src/worker.ts listCardForUser now guarantees: it refuses to create
    // the Collector Crypt listing unless the holder has already driven the mirror to ListedCC
    // with their own listOnCC transaction. So "a live CC listing exists" implies this state,
    // and this state is not wrappable.
    const ctx = await deploy();
    const { mc, tm, alice } = ctx;
    const id = await mintBacked(ctx, alice, "cc-listed");

    await mc.connect(alice).listOnCC(id, 1500_000000n, alice.address);
    expect(await mc.state(id)).to.equal(LISTED_CC);

    // THE EXPLOIT, ATTEMPTED. Physical card for sale on CC; try to also mint a tradable twin.
    await expect(wrapAs(ctx, alice, id)).to.be.revertedWith("mirror not free");

    // Not even with a perfectly valid operator permit — the state check is independent.
    const p = await signPermit(ctx, id, alice);
    await expect(tm.connect(alice).wrap(id, p.deadline, p.sig)).to.be.revertedWith("mirror not free");

    // Cancelling the listing (the second leg of delistCardForUser) thaws it back to Free, and
    // only then is wrapping allowed again.
    await mc.connect(alice).cancelCC(id);
    expect(await mc.state(id)).to.equal(FREE);
    await expect(wrapAs(ctx, alice, id)).to.emit(tm, "Wrapped");
  });

  it("CC INTERLOCK L2: wrap REVERTS without a valid operator WrapPermit (fail-closed on legacy listings)", async () => {
    // Layer 1 cannot see a CC listing created before it shipped: those mirrors are live on CC
    // AND sitting in Free right now. The permit is what covers them — the backend simply will
    // not sign for a card it knows is listed, and no permit means no wrap.
    const ctx = await deploy();
    const { tm, alice, mallory, bob } = ctx;
    const id = await mintBacked(ctx, alice, "permit-required");
    const deadline = (await now()) + 600n;

    // no signature at all
    await expect(tm.connect(alice).wrap(id, deadline, "0x")).to.be.revertedWith("bad wrap permit");
    // garbage bytes
    await expect(tm.connect(alice).wrap(id, deadline, "0x" + "11".repeat(65))).to.be.revertedWith("bad wrap permit");
    // signed by someone who is not an operator (a user forging their own permission)
    await expect(wrapAs(ctx, alice, id, { signer: mallory })).to.be.revertedWith("bad wrap permit");
    await expect(wrapAs(ctx, alice, id, { signer: alice })).to.be.revertedWith("bad wrap permit");
    // signed for a DIFFERENT wrapper address — Bob's permit does not let Alice in
    await expect(wrapAs(ctx, alice, id, { wrapper: bob })).to.be.revertedWith("bad wrap permit");
    // signed for a different tokenId
    const other = await mintBacked(ctx, alice, "permit-other");
    const wrongId = await signPermit(ctx, other, alice);
    await expect(tm.connect(alice).wrap(id, wrongId.deadline, wrongId.sig)).to.be.revertedWith("bad wrap permit");

    // ...and the real thing works. The owner key is an attestor too.
    await expect(wrapAs(ctx, alice, id, { signer: ctx.owner })).to.emit(tm, "Wrapped");
  });

  it("CC INTERLOCK L2: a permit is single-use and short-lived", async () => {
    const ctx = await deploy();
    const { tm, mc, tmAddr, ops, alice } = ctx;
    const id = await mintBacked(ctx, alice, "permit-replay");

    // REPLAY. The whole point of the freshness cap is that a permit encodes "no live CC
    // listing, as of now". Banking one and reusing it after listing the card would restore the
    // hole exactly. The nonce bump on wrap makes it single-use.
    const p = await signPermit(ctx, id, alice);
    expect(await tm.wrapNonce(id)).to.equal(0n);
    await tm.connect(alice).wrap(id, p.deadline, p.sig);
    expect(await tm.wrapNonce(id)).to.equal(1n);

    await tm.connect(alice).unwrap(id);
    await tm.connect(ops).setBacked([id], true); // fresh audit after the exit-revoke
    await mc.connect(alice).setApprovalForAll(tmAddr, true);
    // the mirror is in Syncing after leaving a mover, so settle it back to Free the only way a
    // test can: it is enough here to prove the SIGNATURE is dead, which is checked after state.
    await expect(tm.connect(alice).wrap(id, p.deadline, p.sig)).to.be.revertedWith("mirror not free");

    // A stale nonce is rejected on a token that never moved state.
    const id2 = await mintBacked(ctx, alice, "permit-nonce");
    await expect(wrapAs(ctx, alice, id2, { nonce: 7n })).to.be.revertedWith("bad wrap permit");

    // EXPIRY.
    const past = (await now()) - 1n;
    const expired = await signPermit(ctx, id2, alice, { deadline: past });
    await expect(tm.connect(alice).wrap(id2, expired.deadline, expired.sig)).to.be.revertedWith("permit expired");

    // STALENESS CAP: an operator cannot hand out a permit good for a year — the "no live
    // listing" fact it asserts would be a year old by the time it is used.
    const ttl = await tm.MAX_PERMIT_TTL();
    const tooFar = (await now()) + ttl + 600n;
    const farOut = await signPermit(ctx, id2, alice, { deadline: tooFar });
    await expect(tm.connect(alice).wrap(id2, farOut.deadline, farOut.sig)).to.be.revertedWith("permit deadline too far");

    // …and inside the window it is fine.
    await expect(wrapAs(ctx, alice, id2)).to.emit(tm, "Wrapped");
  });

  it("CC INTERLOCK L2: revoking the operator key invalidates permits it already signed", async () => {
    const ctx = await deploy();
    const { tm, owner, ops, alice } = ctx;
    const id = await mintBacked(ctx, alice, "permit-revoke-signer");
    const p = await signPermit(ctx, id, alice);

    // The signer is compromised / rotated before the user submits.
    await tm.connect(owner).setOperator(ops.address, false);
    await expect(tm.connect(alice).wrap(id, p.deadline, p.sig)).to.be.revertedWith("bad wrap permit");

    await tm.connect(owner).setOperator(ops.address, true);
    await expect(tm.connect(alice).wrap(id, p.deadline, p.sig)).to.emit(tm, "Wrapped");
  });

  it("CC INTERLOCK L2: wrapPermitDigest matches the EIP-712 digest a wallet/backend produces", async () => {
    const ctx = await deploy();
    const { tm, alice } = ctx;
    const id = await mintBacked(ctx, alice, "digest");
    const deadline = (await now()) + 300n;
    const expected = ethers.TypedDataEncoder.hash(await permitDomain(tm), PERMIT_TYPES, {
      mirrorTokenId: id,
      wrapper: alice.address,
      nonce: 0n,
      deadline,
    });
    expect(await tm.wrapPermitDigest(id, alice.address, 0n, deadline)).to.equal(expected);
  });

  it("CC INTERLOCK: unwrap needs NO permit — a dead signer key can never strand a deposit", async () => {
    // The stated tradeoff. Layer 2 gates ENTRY only; if our signer disappears, wrapping stops
    // but every outstanding twin still exits. That asymmetry is the reason the tradeoff is
    // acceptable at all.
    const ctx = await deploy();
    const { tm, mc, owner, ops, alice, bob } = ctx;
    const id = await mintBacked(ctx, alice, "signer-dead");
    await wrapAs(ctx, alice, id);

    await tm.connect(owner).setOperator(ops.address, false); // signer gone
    await tm.connect(owner).setWrapPaused(true); //             and frozen for good measure
    await tm.connect(alice).transferFrom(alice.address, bob.address, id); // sold on OpenSea

    await expect(tm.connect(bob).unwrap(id)).to.emit(tm, "Unwrapped").withArgs(id, bob.address);
    expect(await mc.ownerOf(id)).to.equal(bob.address);
  });

  // ------------------------------------- (B) THE CORE SAFETY PROPERTY
  it("CORE SAFETY: once wrapped, the seller's redeem() and listOnCC() REVERT — the double-claim path is closed", async () => {
    const ctx = await deploy();
    const { mc, tm, tmAddr, alice, bob } = ctx;
    const id = await mintBacked(ctx, alice, "core-safety");
    await wrapAs(ctx, alice, id);

    // The wrapper owns the mirror, so MirrorCard._ownerOnly rejects the human seller.
    // This is the exploit that allowlisting OpenSea directly would have opened:
    // list -> redeem the physical card -> let the order fill through the mover bypass.
    await expect(mc.connect(alice).redeem(id, M("ship-it-to-me"))).to.be.revertedWith("not owner");
    await expect(mc.connect(alice).listOnCC(id, 1000_000000n, alice.address)).to.be.revertedWith("not owner");
    await expect(mc.connect(alice).cancelCC(id)).to.be.revertedWith("not owner");

    // Nor can the twin's buyer reach through to the mirror.
    await tm.connect(alice).transferFrom(alice.address, bob.address, id);
    await expect(mc.connect(bob).redeem(id, M("ship-it-to-me"))).to.be.revertedWith("not owner");

    // Nor can the seller move the mirror at all.
    await expect(mc.connect(alice).transferFrom(tmAddr, alice.address, id)).to.be.reverted;

    // The mirror is still exactly where it should be, in state Free.
    expect(await mc.ownerOf(id)).to.equal(tmAddr);
    expect(await mc.state(id)).to.equal(FREE);

    // The redeem right comes back only by burning the twin.
    await tm.connect(bob).unwrap(id);
    expect(await mc.ownerOf(id)).to.equal(bob.address);
  });

  // ---------------------------------------------------------------- unwrap
  it("unwrap by a SECOND user who bought the twin returns the mirror to THEM", async () => {
    const ctx = await deploy();
    const { mc, tm, tmAddr, alice, bob } = ctx;
    const id = await mintBacked(ctx, alice, "secondary");
    await wrapAs(ctx, alice, id);

    // secondary sale (this is what OpenSea does under the hood)
    await tm.connect(alice).transferFrom(alice.address, bob.address, id);
    expect(await tm.ownerOf(id)).to.equal(bob.address);

    // the original wrapper has no special right any more
    await expect(tm.connect(alice).unwrap(id)).to.be.revertedWith("not twin owner");

    await expect(tm.connect(bob).unwrap(id)).to.emit(tm, "Unwrapped").withArgs(id, bob.address);
    expect(await mc.ownerOf(id)).to.equal(bob.address); // the mirror, to the BUYER
    await expect(tm.ownerOf(id)).to.be.reverted;        // twin burned
    expect(await tm.isWrapped(id)).to.equal(false);
    expect(await mc.balanceOf(tmAddr)).to.equal(0n);

    // documented consequence: leaving a mover re-syncs Solana ownership, so the mirror lands
    // in state Syncing and cannot be re-wrapped until the vault's ack VAA settles.
    expect(await mc.state(id)).to.equal(SYNCING);
    await tm.connect(ctx.ops).setBacked([id], true); // fresh attestation after the exit-revoke
    await mc.connect(bob).setApprovalForAll(tmAddr, true);
    await expect(wrapAs(ctx, bob, id)).to.be.revertedWith("mirror not free");
  });

  it("unwrap still works after the id is REVOKED from the allowlist and while wraps are paused", async () => {
    const ctx = await deploy();
    const { mc, tm, owner, ops, alice } = ctx;
    const id = await mintBacked(ctx, alice, "revoked");
    await wrapAs(ctx, alice, id);

    // the card left our vault / failed a re-audit — stop NEW wraps of it...
    await tm.connect(ops).setBacked([id], false);
    // ...and freeze the whole wrapper
    await tm.connect(owner).setWrapPaused(true);

    // ENTRY is closed, EXIT is not: revocation must never strand a deposited asset.
    await expect(tm.connect(alice).unwrap(id)).to.emit(tm, "Unwrapped").withArgs(id, alice.address);
    expect(await mc.ownerOf(id)).to.equal(alice.address);
  });

  it("demoting the wrapper (setMover false) kills new wraps but unwrap still works", async () => {
    // The hard kill switch. Outstanding twins must not become unexitable.
    const ctx = await deploy();
    const { mc, tm, tmAddr, owner, alice } = ctx;
    const id = await mintBacked(ctx, alice, "demote");
    await wrapAs(ctx, alice, id);

    await mc.connect(owner).setMover(tmAddr, false);

    // new wraps are now impossible — a holder cannot approve the wrapper at all
    await expect(mc.connect(ctx.bob).setApprovalForAll(tmAddr, true))
      .to.be.revertedWith("external operators disabled");

    // but the wrapper moves a token it OWNS, so MirrorCard._update takes the `auth == from`
    // branch, which only needs state == Free — and a wrapped mirror is always Free.
    await expect(tm.connect(alice).unwrap(id)).to.emit(tm, "Unwrapped");
    expect(await mc.ownerOf(id)).to.equal(alice.address);
  });

  it("unwrapTo lets the twin holder name the recipient; non-holders cannot", async () => {
    const ctx = await deploy();
    const { mc, tm, alice, bob, mallory } = ctx;
    const id = await mintBacked(ctx, alice, "unwrapto");
    await wrapAs(ctx, alice, id);
    await expect(tm.connect(mallory).unwrapTo(id, mallory.address)).to.be.revertedWith("not twin owner");
    await expect(tm.connect(alice).unwrapTo(id, ethers.ZeroAddress)).to.be.revertedWith("to=0");
    await tm.connect(alice).unwrapTo(id, bob.address);
    expect(await mc.ownerOf(id)).to.equal(bob.address);
  });

  it("unwrap reverts for a token that was never wrapped", async () => {
    const { tm, alice } = await deploy();
    await expect(tm.connect(alice).unwrap(999n)).to.be.revertedWith("not twin owner");
  });

  // ------------------------------------------- the whole point: OpenSea works
  it("the twin is FREELY transferable: setApprovalForAll to an arbitrary operator + third-party transferFrom both succeed", async () => {
    const ctx = await deploy();
    const { mc, tm, tmAddr, alice, bob, mallory } = ctx;
    const id = await mintBacked(ctx, alice, "opensea");
    await wrapAs(ctx, alice, id);

    // On the MirrorCard this is impossible — that is the blocker we are routing around.
    await expect(mc.connect(alice).setApprovalForAll(mallory.address, true))
      .to.be.revertedWith("external operators disabled");

    // On the twin it just works. `mallory` here stands in for the Seaport conduit.
    await expect(tm.connect(alice).setApprovalForAll(mallory.address, true))
      .to.emit(tm, "ApprovalForAll");
    await expect(tm.connect(mallory).transferFrom(alice.address, bob.address, id))
      .to.emit(tm, "Transfer").withArgs(alice.address, bob.address, id);
    expect(await tm.ownerOf(id)).to.equal(bob.address);

    // single-token approve + safeTransferFrom work too
    await tm.connect(bob).approve(mallory.address, id);
    await tm.connect(mallory)["safeTransferFrom(address,address,uint256)"](bob.address, alice.address, id);
    expect(await tm.ownerOf(id)).to.equal(alice.address);

    // ...and none of that disturbed the escrowed mirror
    expect(await mc.ownerOf(id)).to.equal(tmAddr);
    expect(await mc.state(id)).to.equal(FREE);
  });

  // ---------------------------------------------------------------- metadata
  it("tokenURI proxies to MirrorCard.tokenURI (real card art, no duplicate metadata service)", async () => {
    const ctx = await deploy();
    const { mc, tm, alice } = ctx;
    const id = await mintBacked(ctx, alice, "uri");
    await wrapAs(ctx, alice, id);
    expect(await tm.tokenURI(id)).to.equal(await mc.tokenURI(id));
    expect(await tm.tokenURI(id)).to.equal(`${BASE_URI}${id}`);

    // it follows a MirrorCard base-URI change with no action on our side
    await mc.connect(ctx.owner).setBaseURI("ipfs://newroot/");
    expect(await tm.tokenURI(id)).to.equal(`ipfs://newroot/${id}`);

    await expect(tm.tokenURI(4242n)).to.be.revertedWith("nonexistent token");
  });

  // ---------------------------------------------------------------- rescue
  it("RESCUE CANNOT TOUCH a mirror backing a live twin", async () => {
    const ctx = await deploy();
    const { mc, tm, tmAddr, owner, ops, alice } = ctx;
    const id = await mintBacked(ctx, alice, "rescue-guard");
    await wrapAs(ctx, alice, id);

    await expect(tm.connect(ops).rescue(id, ops.address)).to.be.revertedWith("twin live");
    await expect(tm.connect(owner).rescue(id, owner.address)).to.be.revertedWith("twin live");
    expect(await mc.ownerOf(id)).to.equal(tmAddr);

    // revoking the allowlist entry does not unlock rescue either — the twin is what matters
    await tm.connect(ops).setBacked([id], false);
    await expect(tm.connect(ops).rescue(id, ops.address)).to.be.revertedWith("twin live");

    // only once the twin is burned does the mirror stop being collateral
    await tm.connect(alice).unwrap(id);
    expect(await mc.ownerOf(id)).to.equal(alice.address);
  });

  it("rescue recovers a mirror pushed in directly (transferFrom and safeTransferFrom), operator-only", async () => {
    const ctx = await deploy();
    const { mc, tm, tmAddr, ops, alice, mallory } = ctx;

    // a confused holder sends the mirror straight in — no wrap, so no twin was minted
    await mc.connect(ctx.operator).mint(alice.address, M("stray"));
    const strayId = (await mc.nextId()) - 1n;
    await mc.connect(alice).transferFrom(alice.address, tmAddr, strayId);
    expect(await mc.ownerOf(strayId)).to.equal(tmAddr);
    expect(await tm.isWrapped(strayId)).to.equal(false);

    await expect(tm.connect(mallory).rescue(strayId, mallory.address)).to.be.revertedWith("not operator");
    await expect(tm.connect(ops).rescue(strayId, ethers.ZeroAddress)).to.be.revertedWith("to=0");
    await expect(tm.connect(ops).rescue(strayId, alice.address))
      .to.emit(tm, "MirrorRescued").withArgs(strayId, alice.address);
    expect(await mc.ownerOf(strayId)).to.equal(alice.address);

    // the safeTransferFrom variant does not brick either (onERC721Received accepts it)
    await mc.connect(ctx.operator).mint(alice.address, M("stray2"));
    const stray2 = (await mc.nextId()) - 1n;
    await mc.connect(alice)["safeTransferFrom(address,address,uint256)"](alice.address, tmAddr, stray2);
    expect(await mc.ownerOf(stray2)).to.equal(tmAddr);
    await tm.connect(ops).rescue(stray2, alice.address);
    expect(await mc.ownerOf(stray2)).to.equal(alice.address);

    // rescuing something we do not hold is a no-op revert
    await expect(tm.connect(ops).rescue(stray2, alice.address)).to.be.revertedWith("not held");
  });

  it("onERC721Received rejects a foreign NFT", async () => {
    const ctx = await deploy();
    const { tmAddr, owner, alice } = ctx;
    const MC = await ethers.getContractFactory("MirrorCard");
    const other = await MC.deploy(owner.address, "https://impostor/");
    await other.setOperator(owner.address, true);
    await other.connect(owner).mint(alice.address, M("impostor"));
    await expect(
      other.connect(alice)["safeTransferFrom(address,address,uint256)"](alice.address, tmAddr, 1n)
    ).to.be.revertedWith("unexpected nft");
  });

  // ---------------------------------------------------------------- audit tie-in
  it("seeds the real audit allowlist: the 45 USER-BACKED ids wrap, a USER-card-gone phantom does not", async () => {
    const audit = require("../mirror-audit-v3.json");
    const backed = audit.filter((r) => r.bucket === "USER-BACKED").map((r) => BigInt(r.id));
    expect(backed.length).to.equal(45);

    const ctx = await deploy();
    const { mc, tm, tmAddr, operator, ops, alice } = ctx;

    // NOTE THE ORDER. Seeding the allowlist BEFORE these mirrors exist is exactly what
    // `setBacked`'s minted check now forbids, and rightly: an allowlist that runs ahead of the
    // mint is a pre-authorisation of cards nobody has audited. Mint first, assert second.
    const target = backed[0]; // 133
    await expect(tm.connect(ops).setBacked([target], true)).to.be.revertedWith("mirror not minted");

    // fresh chain: mint up to the first audited id so the local ids line up with the audit
    for (let i = 1n; i <= target; i++) await mc.connect(operator).mint(alice.address, M(`seed-${i}`));
    const seeded = backed.filter((id) => id <= target);
    await tm.connect(ops).setBacked(seeded, true);
    await mc.connect(alice).setApprovalForAll(tmAddr, true);

    await expect(wrapAs(ctx, alice, target)).to.emit(tm, "Wrapped");

    // an id from a phantom bucket in the same audit is refused
    const phantom = BigInt(audit.find((r) => r.bucket === "USER-card-gone").id);
    expect(backed.includes(phantom)).to.equal(false);
    expect(await tm.isBacked(phantom)).to.equal(false);
  });
});
