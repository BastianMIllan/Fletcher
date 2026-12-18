// FletcherAckVerifierV2 — the swap-in replacement for the live thaw-only verifier.
//
// Four things must all be true or this contract must not ship:
//   1. BACKWARD COMPAT — the running thaw keeper (src/mirror-thaw.ts, scripts/sync-keeper.mjs)
//      keeps working with ZERO changes. Its acks are built byte-for-byte the way they are
//      today; a wire-format drift bricks every Syncing card in flight (this already happened
//      once and cost 33 cards). Thaw payloads are EXACTLY 33 bytes, forever.
//   2. KEY SEPARATION — the hot keeper key can thaw and ONLY thaw. A burn ack signed by the
//      thaw key must be rejected, or a leaked server key can destroy users' cards.
//   3. BOUNDED BURNS — a burn ack expires (deadline) and names one token (tokenId). Without
//      both, a signed burn ack stays armed FOREVER: MirrorCard sets consumedVAA before its
//      state checks, so an ack that reverts on state is rolled back un-consumed, and routing
//      by mint alone lets it land later on a different lifecycle instance of the same mint —
//      i.e. burn a real user's card. Burn payloads are EXACTLY 73 bytes.
//   4. AUTHENTICATED PUBLISH — only MirrorCard may emit LogMessagePublished. That event is a
//      hand-actioned custody instruction to the Solana vault operator; an open publish lets
//      any EOA forge `[2][mint][attackerWallet]` against one of the 45 real vault-backed
//      mirrors and walk off with a genuine graded card.
//
// The burn path is what unblocks retiring the 622 audited phantom mirrors, all of which sit in
// state Free(1): a Free token cannot be burned directly, so the owner must call redeem() to
// reach Redeeming(4) first. That two-step is asserted below, because it is the operational
// procedure for the treasury's 521.

const fs = require("node:fs");
const path = require("node:path");
const { expect } = require("chai");
const { ethers } = require("hardhat");

const NONE = 0n, FREE = 1n, LISTED_CC = 3n, REDEEMING = 4n, SYNCING = 6n;
const M = (s) => ethers.id(s); // bytes32 stand-in for a 32-byte Solana mint pubkey

const ACK_OWNER_SYNCED = 1, ACK_REDEEMED = 2, ACK_CC_SOLD = 3;
const isBurnAction = (a) => a === ACK_REDEEMED || a === ACK_CC_SOLD;
const SOLANA_CHAIN = 1; // MirrorCard.SOLANA_CHAIN_ID
const EMITTER = ethers.id("solana-vault-emitter");
const coder = ethers.AbiCoder.defaultAbiCoder();
const BURN_TTL = 3600n; // what scripts/burn-ack.cjs defaults to: a runbook runs in minutes
const now = async () => BigInt((await ethers.provider.getBlock("latest")).timestamp);

// ---------------------------------------------------------------------------
// buildAck — the ack wire format, both shapes.
//
// THAW (action 1) is a LITERAL transcription of buildAck() in src/mirror-thaw.ts: 33 bytes,
// `[action][mint]`, nothing more. The parity test below greps that file to prove this stays a
// transcription and not a fork.
//
// BURN (actions 2/3) is V2's extended 73-byte shape, `[action][mint][deadline][tokenId]`. It is
// safe to extend because MirrorCard._parseAck reads payload[0] + the next 32 bytes and ignores
// the tail, and it is safe to extend ONLY for burns because burn acks are hand-signed with the
// cold key — there is no unattended deployed process to break, unlike the thaw keeper.
// ---------------------------------------------------------------------------
async function buildAck(ackSigner, action, mint, opts = {}) {
  const { chainId, verifier, chain = SOLANA_CHAIN, emitter = EMITTER, seq = 1n, signEmitter, signChain, signVerifier, signChainId, deadline, tokenId, payload: payloadOverride } = opts;
  const payload = payloadOverride ?? (isBurnAction(action)
    ? ethers.solidityPacked(["uint8", "bytes32", "uint64", "uint256"], [action, mint, deadline, tokenId])
    : ethers.solidityPacked(["uint8", "bytes32"], [action, mint]));
  const inner = coder.encode(
    ["uint256", "address", "uint16", "bytes32", "uint64", "bytes"],
    [signChainId ?? chainId, signVerifier ?? verifier, signChain ?? chain, signEmitter ?? emitter, seq, payload]
  );
  const sig = await ackSigner.signMessage(ethers.getBytes(ethers.keccak256(inner)));
  return coder.encode(["uint16", "bytes32", "uint64", "bytes", "bytes"], [chain, emitter, seq, payload, sig]);
}

let seqCounter = 1000n;
const nextSeq = () => ++seqCounter;

async function deploy() {
  const [owner, operator, market, alice, bob, mallory] = await ethers.getSigners();

  // The two ack keys. Both are plain off-chain wallets: they sign, they never send, they hold
  // no gas — exactly how they exist in production (ACK_SIGNER_KEY / the cold burn key).
  const thawKey = ethers.Wallet.createRandom();
  const burnKey = ethers.Wallet.createRandom();

  const MC = await ethers.getContractFactory("MirrorCard");
  const mc = await MC.deploy(owner.address, "https://meta.fletcher/");
  await mc.waitForDeployment();

  // MirrorCard is deployed FIRST and its address is baked into the verifier — exactly the
  // production ordering, where MirrorCard (0x95f0…0dBB) has been live for months and the
  // verifier is the new contract being introduced.
  const V = await ethers.getContractFactory("FletcherAckVerifierV2");
  const v = await V.deploy(owner.address, await mc.getAddress(), thawKey.address, burnKey.address);
  await v.waitForDeployment();

  await mc.setOperator(operator.address, true);
  await mc.setMarketplace(market.address);
  await mc.setWormhole(await v.getAddress(), 1);
  await mc.setSolanaEmitter(EMITTER);

  const chainId = (await ethers.provider.getNetwork()).chainId;
  const verifier = await v.getAddress();
  // Burn acks need the two new bound fields. Default them the way the runbook script does:
  // deadline = now + TTL, tokenId = the mint's CURRENT tokenId read off MirrorCard.
  const ack = async (signerWallet, action, mint, extra = {}) => {
    const bind = isBurnAction(action)
      ? { deadline: (await now()) + BURN_TTL, tokenId: await mc.tokenOfMint(mint) }
      : {};
    return buildAck(signerWallet, action, mint, { chainId, verifier, seq: nextSeq(), ...bind, ...extra });
  };

  return { mc, v, ack, thawKey, burnKey, chainId, verifier, owner, operator, market, alice, bob, mallory };
}

describe("FletcherAckVerifierV2", function () {
  // ------------------------------------------------------------------
  // (a) BACKWARD COMPATIBILITY — the live keeper must keep thawing
  // ------------------------------------------------------------------
  describe("backward compatibility with the running thaw keeper", function () {
    // TWO processes build thaw acks, not one, and either can brick cards on its own:
    //   src/mirror-thaw.ts       — the in-process keeper inside the always-on worker
    //   scripts/sync-keeper.mjs  — the standalone one-shot/poller used for unbricking + canaries
    // They are independent transcriptions of the same wire format. Drift in EITHER is the 33-card
    // failure, so both are pinned here. The only permitted difference is the import style
    // (mirror-thaw destructures from "ethers", sync-keeper uses the namespace), which is why the
    // source is normalised before matching rather than the assertions being forked per file.
    const KEEPERS = [
      { label: "src/mirror-thaw.ts", rel: ["src", "mirror-thaw.ts"] },
      { label: "scripts/sync-keeper.mjs", rel: ["scripts", "sync-keeper.mjs"] },
    ];
    const readKeeper = (rel) => fs.readFileSync(path.join(__dirname, "..", ...rel), "utf8");
    // `ethers.keccak256(...)` and a bare `keccak256(...)` are the same call; strip the namespace
    // so one set of literals covers both files.
    const normalise = (s) => s.replace(/\bethers\./g, "");
    // Comments legitimately NAME the burn actions (both files explain that they must never sign
    // one). Only executable code may be searched for them, or the negative checks below would
    // fail on the very documentation that makes them true.
    const codeOnly = (s) =>
      s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

    for (const { label, rel } of KEEPERS) {
      it(`wire format matches ${label} byte-for-byte (source parity)`, async () => {
        // Guards against someone 'tidying' a keeper's encoding later: if these literals change
        // without the verifier changing, cards brick. Fail loudly here first.
        const src = normalise(readKeeper(rel));
        expect(src, "payload encoding").to.include('solidityPacked(["uint8", "bytes32"], [ACK_OWNER_SYNCED, mint])');
        expect(src, "inner (signed) encoding").to.include('["uint256", "address", "uint16", "bytes32", "uint64", "bytes"]');
        expect(src, "inner field order").to.include("[CHAIN_ID, VERIFIER, SOLANA_CHAIN, EMITTER, seq, payload]");
        expect(src, "EIP-191 over keccak(inner)").to.include("signMessage(getBytes(keccak256(inner)))");
        expect(src, "outer vaa encoding").to.include('["uint16", "bytes32", "uint64", "bytes", "bytes"]');
        expect(src, "outer vaa fields").to.include("[SOLANA_CHAIN, EMITTER, seq, payload, sig]");
        expect(src, "keeper only ever sends action 1").to.include("const ACK_OWNER_SYNCED = 1");
      });

      it(`${label} cannot sign a burn ack (no burn action, no burn fields)`, async () => {
        // The hot key's entire safety argument is that the process holding it does not know how
        // to build a burn payload. A well-meaning "let's reuse this signer for the burn runbook"
        // refactor is exactly the change that turns a leaked server key into destroyed cards.
        const code = normalise(codeOnly(readKeeper(rel)));
        expect(code, "no ACK_REDEEMED").to.not.include("ACK_REDEEMED");
        expect(code, "no ACK_CC_SOLD").to.not.include("ACK_CC_SOLD");
        expect(code, "no burn payload shape").to.not.include('"uint64", "uint256"');
        expect(code, "no deadline field").to.not.include("deadline");
        expect(code, "no tokenId binding").to.not.include("tokenOfMint");
      });
    }

    it("both keepers refuse to sign against the wrong verifier (the cutover interlock)", async () => {
      // The verifier address is INSIDE the signed digest. A keeper that keeps running across a
      // setWormhole() swap signs against the old address forever and every settle reverts. Each
      // keeper has its own interlock, and the deploy runbook (scripts/deploy-ack-verifier.cjs)
      // depends on both existing — stop, swap, restart, in that order.
      const worker = readKeeper(["src", "mirror-thaw.ts"]);
      expect(worker, "worker reads verifier.signer() at boot").to.include('getFunction("signer")');
      expect(worker, "worker hard-disables on mismatch").to.include("disabled = true");

      const standalone = readKeeper(["scripts", "sync-keeper.mjs"]);
      expect(standalone, "standalone pins VERIFIER against MirrorCard.wormhole()")
        .to.include("onWh.toLowerCase() !== VERIFIER.toLowerCase()");
      expect(standalone, "standalone exits rather than signing stale").to.include("process.exit(1)");
    });

    it("exposes signer() = thawSigner (the keeper hard-disables itself without it)", async () => {
      const { v, thawKey } = await deploy();
      expect(await v.signer()).to.equal(thawKey.address);
      expect(await v.thawSigner()).to.equal(thawKey.address);
    });

    it("thaws a real Syncing MirrorCard end to end through settle()", async () => {
      const { mc, v, ack, thawKey, operator, alice, bob, mallory } = await deploy();
      const mint = M("compat-thaw");
      await mc.connect(operator).mint(alice.address, mint);

      // a gift freezes the card exactly as it does in production
      await expect(mc.connect(alice).transferFrom(alice.address, bob.address, 1))
        .to.emit(mc, "OwnerUpdate").withArgs(1, bob.address, mint);
      expect(await mc.state(1)).to.equal(SYNCING);
      await expect(mc.connect(bob).transferFrom(bob.address, alice.address, 1)).to.be.revertedWith("card locked");

      // the keeper's ack. settle() is permissionless — submitted by a random address, as the
      // keeper's separate (funded) submitter key does.
      const vaa = await ack(thawKey, ACK_OWNER_SYNCED, mint);
      await expect(mc.connect(mallory).settle(vaa))
        .to.emit(mc, "Settled").withArgs(1, ACK_OWNER_SYNCED, await verifierHash(v, vaa));
      expect(await mc.state(1)).to.equal(FREE);

      // and the thawed card moves again
      await expect(mc.connect(bob).transferFrom(bob.address, alice.address, 1)).to.emit(mc, "OwnerUpdate");
    });
  });

  // ------------------------------------------------------------------
  // (b)(c)(h) BURN — the new capability
  // ------------------------------------------------------------------
  describe("burn capability (the point of V2)", function () {
    it("(b) ACK_REDEEMED burns after redeem() reaches Redeeming", async () => {
      const { mc, ack, burnKey, operator, alice } = await deploy();
      const mint = M("burn-redeem");
      await mc.connect(operator).mint(alice.address, mint);

      await expect(mc.connect(alice).redeem(1, M("solana-dest"))).to.emit(mc, "RedeemRequested");
      expect(await mc.state(1)).to.equal(REDEEMING);
      expect(await mc.ownerOf(1)).to.equal(alice.address); // not burned yet — the ack does that

      await expect(mc.settle(await ack(burnKey, ACK_REDEEMED, mint)))
        .to.emit(mc, "Burned").withArgs(1)
        .and.to.emit(mc, "Settled");
      await expect(mc.ownerOf(1)).to.be.reverted;
      expect(await mc.state(1)).to.equal(NONE);
      expect(await mc.tokenOfMint(mint)).to.equal(0n); // reverse map cleared -> mint is re-mirrorable
    });

    it("(c) ACK_CC_SOLD burns after listOnCC", async () => {
      const { mc, ack, burnKey, operator, alice } = await deploy();
      const mint = M("burn-ccsold");
      await mc.connect(operator).mint(alice.address, mint);
      await mc.connect(alice).listOnCC(1, 1500_000000n, alice.address);
      expect(await mc.state(1)).to.equal(LISTED_CC);

      await expect(mc.settle(await ack(burnKey, ACK_CC_SOLD, mint)))
        .to.emit(mc, "Burned").withArgs(1)
        .and.to.emit(mc, "Settled");
      expect(await mc.state(1)).to.equal(NONE);
      await expect(mc.ownerOf(1)).to.be.reverted;
    });

    it("(h) a burn ack against a Free token reverts — phantoms need the redeem step first", async () => {
      const { mc, ack, burnKey, operator, alice } = await deploy();
      const mint = M("free-phantom");
      await mc.connect(operator).mint(alice.address, mint); // treasury phantom: Free, never touched
      expect(await mc.state(1)).to.equal(FREE);

      // The verifier authenticates the ack, but MirrorCard's state machine refuses: ACK_REDEEMED
      // requires Redeeming(4). This is why the 521 treasury phantoms cannot be one-shot burned.
      await expect(mc.settle(await ack(burnKey, ACK_REDEEMED, mint))).to.be.revertedWith("not redeeming");
      await expect(mc.settle(await ack(burnKey, ACK_CC_SOLD, mint))).to.be.revertedWith("not listed on CC");
      expect(await mc.state(1)).to.equal(FREE); // untouched

      // the actual two-step retirement procedure: holder-of-record redeems, then the cold key acks
      await mc.connect(alice).redeem(1, M("burn-sink"));
      expect(await mc.state(1)).to.equal(REDEEMING);
      await expect(mc.settle(await ack(burnKey, ACK_REDEEMED, mint))).to.emit(mc, "Burned").withArgs(1);
      expect(await mc.state(1)).to.equal(NONE);
    });

    it("burning is the only state change — a burned mint can be re-mirrored cleanly", async () => {
      const { mc, ack, burnKey, operator, alice, bob } = await deploy();
      const mint = M("re-mirror");
      await mc.connect(operator).mint(alice.address, mint);
      await mc.connect(alice).redeem(1, M("d"));
      await mc.settle(await ack(burnKey, ACK_REDEEMED, mint));
      // tokenId 2, same underlying Solana mint — proves _burnCard cleared both maps
      await expect(mc.connect(operator).mint(bob.address, mint)).to.emit(mc, "Minted").withArgs(2, bob.address, mint);
      expect(await mc.state(2)).to.equal(FREE);
    });
  });

  // ------------------------------------------------------------------
  // (d)(e) KEY SEPARATION — the entire security property
  // ------------------------------------------------------------------
  describe("key separation", function () {
    it("(d) a burn ack signed by the THAW key is REJECTED", async () => {
      const { mc, ack, thawKey, operator, alice } = await deploy();
      const mint = M("hot-key-burn");
      await mc.connect(operator).mint(alice.address, mint);
      await mc.connect(alice).redeem(1, M("d")); // state is legitimately Redeeming
      // the token is in the right state; ONLY the signature stops the burn
      await expect(mc.settle(await ack(thawKey, ACK_REDEEMED, mint))).to.be.revertedWith("bad burn signer");
      expect(await mc.state(1)).to.equal(REDEEMING);
      expect(await mc.ownerOf(1)).to.equal(alice.address);

      // same for the CC-sold burn action
      const mint2 = M("hot-key-burn-2");
      await mc.connect(operator).mint(alice.address, mint2);
      await mc.connect(alice).listOnCC(2, 100n, alice.address);
      await expect(mc.settle(await ack(thawKey, ACK_CC_SOLD, mint2))).to.be.revertedWith("bad burn signer");
      expect(await mc.ownerOf(2)).to.equal(alice.address);
    });

    it("(e) a thaw ack signed by the BURN key is rejected", async () => {
      const { mc, ack, burnKey, operator, alice, bob } = await deploy();
      const mint = M("cold-key-thaw");
      await mc.connect(operator).mint(alice.address, mint);
      await mc.connect(alice).transferFrom(alice.address, bob.address, 1);
      expect(await mc.state(1)).to.equal(SYNCING);
      await expect(mc.settle(await ack(burnKey, ACK_OWNER_SYNCED, mint))).to.be.revertedWith("bad ack signer");
      expect(await mc.state(1)).to.equal(SYNCING);
    });

    it("an unrelated key signs nothing that settles", async () => {
      const { mc, ack, operator, alice } = await deploy();
      const rogue = ethers.Wallet.createRandom();
      const mint = M("rogue");
      await mc.connect(operator).mint(alice.address, mint);
      await mc.connect(alice).redeem(1, M("d"));
      await expect(mc.settle(await ack(rogue, ACK_REDEEMED, mint))).to.be.revertedWith("bad burn signer");
      await expect(mc.settle(await ack(rogue, ACK_OWNER_SYNCED, mint))).to.be.revertedWith("bad ack signer");
    });

    it("unknown ack actions are rejected outright, whoever signs them", async () => {
      const { mc, ack, thawKey, burnKey, operator, alice } = await deploy();
      const mint = M("unknown-action");
      await mc.connect(operator).mint(alice.address, mint);
      for (const key of [thawKey, burnKey]) {
        await expect(mc.settle(await ack(key, 4, mint))).to.be.revertedWith("bad ack action");
        await expect(mc.settle(await ack(key, 255, mint))).to.be.revertedWith("bad ack action");
        await expect(mc.settle(await ack(key, 0, mint))).to.be.revertedWith("bad ack action");
      }
    });

    it("the constructor and setters refuse to collapse the two keys into one", async () => {
      const [owner, mirrorish] = await ethers.getSigners();
      const dup = ethers.Wallet.createRandom().address;
      const mAddr = mirrorish.address;
      const V = await ethers.getContractFactory("FletcherAckVerifierV2");
      await expect(V.deploy(owner.address, mAddr, dup, dup)).to.be.revertedWith("signers must differ");
      await expect(V.deploy(owner.address, mAddr, ethers.ZeroAddress, dup)).to.be.revertedWith("thaw signer=0");
      await expect(V.deploy(owner.address, mAddr, dup, ethers.ZeroAddress)).to.be.revertedWith("burn signer=0");
      // and it refuses to deploy unbound — an unset mirror would mean an open publishMessage
      // and no source of truth for the burn tokenId binding
      await expect(V.deploy(owner.address, ethers.ZeroAddress, dup, ethers.Wallet.createRandom().address))
        .to.be.revertedWith("mirror=0");

      const { v, thawKey, burnKey, owner: o, mallory } = await deploy();
      await expect(v.connect(o).setThawSigner(burnKey.address)).to.be.revertedWith("signers must differ");
      await expect(v.connect(o).setBurnSigner(thawKey.address)).to.be.revertedWith("signers must differ");
      await expect(v.connect(mallory).setThawSigner(mallory.address)).to.be.revertedWithCustomError(v, "OwnableUnauthorizedAccount");
      await expect(v.connect(mallory).setBurnSigner(mallory.address)).to.be.revertedWithCustomError(v, "OwnableUnauthorizedAccount");
    });

    it("rotating a signer takes effect and emits", async () => {
      const { mc, v, ack, thawKey, burnKey, owner, operator, alice, bob } = await deploy();
      const fresh = ethers.Wallet.createRandom();
      await expect(v.connect(owner).setThawSigner(fresh.address))
        .to.emit(v, "ThawSignerSet").withArgs(thawKey.address, fresh.address);
      expect(await v.signer()).to.equal(fresh.address);

      const mint = M("rotate");
      await mc.connect(operator).mint(alice.address, mint);
      await mc.connect(alice).transferFrom(alice.address, bob.address, 1);
      await expect(mc.settle(await ack(thawKey, ACK_OWNER_SYNCED, mint))).to.be.revertedWith("bad ack signer");
      await expect(mc.settle(await ack(fresh, ACK_OWNER_SYNCED, mint))).to.emit(mc, "Settled");

      const freshBurn = ethers.Wallet.createRandom();
      await expect(v.connect(owner).setBurnSigner(freshBurn.address))
        .to.emit(v, "BurnSignerSet").withArgs(burnKey.address, freshBurn.address);
      await mc.connect(bob).redeem(1, M("d"));
      await expect(mc.settle(await ack(burnKey, ACK_REDEEMED, mint))).to.be.revertedWith("bad burn signer");
      await expect(mc.settle(await ack(freshBurn, ACK_REDEEMED, mint))).to.emit(mc, "Burned");
    });
  });

  // ------------------------------------------------------------------
  // (f)(g) REPLAY + DOMAIN SEPARATION
  // ------------------------------------------------------------------
  describe("replay + domain separation", function () {
    it("(f) replaying the same ack reverts", async () => {
      const { mc, v, ack, thawKey, burnKey, operator, alice, bob } = await deploy();
      const mint = M("replay");
      await mc.connect(operator).mint(alice.address, mint);
      await mc.connect(alice).transferFrom(alice.address, bob.address, 1);

      const thawVaa = await ack(thawKey, ACK_OWNER_SYNCED, mint);
      await expect(mc.settle(thawVaa)).to.emit(mc, "Settled");
      // re-freeze the card so state is NOT what blocks the second submit — the replay guard is
      await mc.connect(bob).transferFrom(bob.address, alice.address, 1);
      expect(await mc.state(1)).to.equal(SYNCING);
      await expect(mc.settle(thawVaa)).to.be.revertedWith("vaa replayed");

      // ...and a burn ack is single-use too. Note the reason: the burn destroyed the token, so
      // tokenOfMint[mint] is now 0 and the ack's tokenId binding rejects the replay BEFORE
      // MirrorCard's vaa-hash guard is even reached. Both guards are live; the tokenId binding
      // is simply the outer one on the burn path, which is the point — it is what stops a
      // stale ack from ever reaching a *different* token, not just the same one twice.
      await mc.settle(await ack(thawKey, ACK_OWNER_SYNCED, mint));
      await mc.connect(alice).redeem(1, M("d"));
      const burnVaa = await ack(burnKey, ACK_REDEEMED, mint);
      await expect(mc.settle(burnVaa)).to.emit(mc, "Burned");
      expect(await mc.consumedVAA(await verifierHash(v, burnVaa))).to.equal(true); // hash IS consumed
      await expect(mc.settle(burnVaa)).to.be.revertedWith("burn ack tokenId mismatch");
    });

    it("each ack gets a unique vm.hash (a same-payload ack with a new seq is NOT a replay)", async () => {
      const { mc, v, ack, thawKey, operator, alice, bob } = await deploy();
      const mint = M("uniq");
      await mc.connect(operator).mint(alice.address, mint);
      await mc.connect(alice).transferFrom(alice.address, bob.address, 1);
      const a1 = await ack(thawKey, ACK_OWNER_SYNCED, mint);
      const a2 = await ack(thawKey, ACK_OWNER_SYNCED, mint); // identical but for seq
      expect(await verifierHash(v, a1)).to.not.equal(await verifierHash(v, a2));
      await expect(mc.settle(a1)).to.emit(mc, "Settled");
      await mc.connect(bob).transferFrom(bob.address, alice.address, 1);
      await expect(mc.settle(a2)).to.emit(mc, "Settled"); // fresh seq -> fresh hash -> accepted
    });

    it("(g) wrong chainid / wrong verifier address / wrong emitter are all rejected", async () => {
      const { mc, ack, thawKey, chainId, operator, alice, bob } = await deploy();
      const mint = M("domain");
      await mc.connect(operator).mint(alice.address, mint);
      await mc.connect(alice).transferFrom(alice.address, bob.address, 1);
      expect(await mc.state(1)).to.equal(SYNCING);

      // signed for a different chain id (e.g. lifted off testnet) -> digest mismatch
      await expect(mc.settle(await ack(thawKey, ACK_OWNER_SYNCED, mint, { signChainId: chainId + 1n })))
        .to.be.revertedWith("bad ack signer");
      // signed against a different (e.g. the OLD V1) verifier address
      await expect(mc.settle(await ack(thawKey, ACK_OWNER_SYNCED, mint, { signVerifier: ethers.Wallet.createRandom().address })))
        .to.be.revertedWith("bad ack signer");
      // inner emitter != the emitter carried in the vaa -> digest mismatch
      await expect(mc.settle(await ack(thawKey, ACK_OWNER_SYNCED, mint, { signEmitter: ethers.id("other-emitter") })))
        .to.be.revertedWith("bad ack signer");
      // consistently signed for a DIFFERENT emitter -> signature is fine, MirrorCard rejects it
      await expect(mc.settle(await ack(thawKey, ACK_OWNER_SYNCED, mint, { emitter: ethers.id("not-the-vault") })))
        .to.be.revertedWith("bad emitter");
      // wrong Wormhole chain id in the ack -> MirrorCard rejects it
      await expect(mc.settle(await ack(thawKey, ACK_OWNER_SYNCED, mint, { chain: 5 })))
        .to.be.revertedWith("bad emitter chain");
      // a mangled signature is reported, never silently recovered to address(0)
      const good = await ack(thawKey, ACK_OWNER_SYNCED, mint);
      const [c, e, s, p] = coder.decode(["uint16", "bytes32", "uint64", "bytes", "bytes"], good);
      const junk = coder.encode(["uint16", "bytes32", "uint64", "bytes", "bytes"], [c, e, s, p, "0xdeadbeef"]);
      await expect(mc.settle(junk)).to.be.revertedWith("bad ack sig");

      // nothing above moved the card; the honest ack still works
      expect(await mc.state(1)).to.equal(SYNCING);
      await expect(mc.settle(good)).to.emit(mc, "Settled");
      expect(await mc.state(1)).to.equal(FREE);
    });

    it("a short payload is rejected before the action byte is read", async () => {
      const { mc, thawKey, chainId, verifier, operator, alice } = await deploy();
      await mc.connect(operator).mint(alice.address, M("short"));
      const payload = "0x01"; // action only, no mint
      const seq = nextSeq();
      const inner = coder.encode(
        ["uint256", "address", "uint16", "bytes32", "uint64", "bytes"],
        [chainId, verifier, SOLANA_CHAIN, EMITTER, seq, payload]
      );
      const sig = await thawKey.signMessage(ethers.getBytes(ethers.keccak256(inner)));
      const vaa = coder.encode(["uint16", "bytes32", "uint64", "bytes", "bytes"], [SOLANA_CHAIN, EMITTER, seq, payload, sig]);
      await expect(mc.settle(vaa)).to.be.revertedWith("short ack payload");
    });
  });

  // ------------------------------------------------------------------
  // (j) BURN ACK BINDING — deadline + tokenId
  //
  // The whole reason these two fields exist: MirrorCard sets consumedVAA BEFORE its state
  // checks, so a burn ack that reverts on state is rolled back UN-consumed and stays valid
  // forever. Route-by-mint then lets it land on a later lifecycle instance of the same mint.
  // ------------------------------------------------------------------
  describe("burn ack binding (deadline + tokenId)", function () {
    it("an EXPIRED burn ack is rejected, even perfectly signed by the cold key", async () => {
      const { mc, ack, burnKey, operator, alice } = await deploy();
      const mint = M("expired");
      await mc.connect(operator).mint(alice.address, mint);
      await mc.connect(alice).redeem(1, M("d"));
      expect(await mc.state(1)).to.equal(REDEEMING); // state is right; only time is wrong

      const past = (await now()) - 1n;
      await expect(mc.settle(await ack(burnKey, ACK_REDEEMED, mint, { deadline: past })))
        .to.be.revertedWith("burn ack expired");
      expect(await mc.ownerOf(1)).to.equal(alice.address);
      expect(await mc.state(1)).to.equal(REDEEMING);

      // an ack that was fine a moment ago goes stale as the chain advances past its deadline
      const shortLived = await ack(burnKey, ACK_REDEEMED, mint, { deadline: (await now()) + 60n });
      await ethers.provider.send("evm_increaseTime", [3600]);
      await ethers.provider.send("evm_mine", []);
      await expect(mc.settle(shortLived)).to.be.revertedWith("burn ack expired");
      expect(await mc.ownerOf(1)).to.equal(alice.address); // still theirs

      // ...and a freshly signed one still burns, so the deadline is a bound, not a wall
      await expect(mc.settle(await ack(burnKey, ACK_REDEEMED, mint))).to.emit(mc, "Burned").withArgs(1);
    });

    it("the deadline boundary is inclusive: timestamp == deadline still settles", async () => {
      const { mc, ack, burnKey, operator, alice } = await deploy();
      const mint = M("boundary");
      await mc.connect(operator).mint(alice.address, mint);
      await mc.connect(alice).redeem(1, M("d"));
      // sign for the exact timestamp the next block will carry
      const at = (await now()) + 2n;
      const vaa = await ack(burnKey, ACK_REDEEMED, mint, { deadline: at });
      await ethers.provider.send("evm_setNextBlockTimestamp", [Number(at)]);
      await expect(mc.settle(vaa)).to.emit(mc, "Burned").withArgs(1);
    });

    it("a burn ack whose tokenId does not match the mint is rejected", async () => {
      const { mc, ack, burnKey, operator, alice, bob } = await deploy();
      const mintA = M("bind-a"), mintB = M("bind-b");
      await mc.connect(operator).mint(alice.address, mintA); // token 1
      await mc.connect(operator).mint(bob.address, mintB); //   token 2
      await mc.connect(alice).redeem(1, M("d"));
      await mc.connect(bob).redeem(2, M("d"));

      // mint A's ack signed with the OTHER token's id — routing is by mint, so without the
      // binding this would have burned token 1 regardless of what tokenId it named
      await expect(mc.settle(await ack(burnKey, ACK_REDEEMED, mintA, { tokenId: 2n })))
        .to.be.revertedWith("burn ack tokenId mismatch");
      // an id that never existed
      await expect(mc.settle(await ack(burnKey, ACK_REDEEMED, mintA, { tokenId: 999n })))
        .to.be.revertedWith("burn ack tokenId mismatch");
      // and the degenerate zero, which must never be signed
      await expect(mc.settle(await ack(burnKey, ACK_REDEEMED, mintA, { tokenId: 0n })))
        .to.be.revertedWith("burn ack tokenId=0");

      expect(await mc.ownerOf(1)).to.equal(alice.address);
      expect(await mc.ownerOf(2)).to.equal(bob.address);
      // the correctly bound ack burns exactly its own token and leaves the other alone
      await expect(mc.settle(await ack(burnKey, ACK_REDEEMED, mintA))).to.emit(mc, "Burned").withArgs(1);
      expect(await mc.ownerOf(2)).to.equal(bob.address);
    });

    it("THE ATTACK: a phantom's burn ack cannot burn the real card that re-mirrors that mint", async () => {
      // This is finding #2 end to end. A treasury phantom is retired with a cold-key burn ack.
      // The operator keeps a second, never-submitted ack for the same mint (signed in the same
      // batch — exactly what a runbook that pre-signs 521 acks produces). Later the real graded
      // card for that mint is deposited and mirrored to a USER, who redeems it. Under V1 that
      // spare ack would burn the user's card. It must not.
      const { mc, ack, burnKey, operator, alice, bob } = await deploy();
      const mint = M("phantom-then-real");

      await mc.connect(operator).mint(alice.address, mint); // treasury phantom, token 1
      await mc.connect(alice).redeem(1, M("sink"));
      const spare = await ack(burnKey, ACK_REDEEMED, mint); // pre-signed sibling of the real one
      await expect(mc.settle(await ack(burnKey, ACK_REDEEMED, mint))).to.emit(mc, "Burned").withArgs(1);

      // the same Solana mint is re-mirrored — now genuinely vault-backed — to a real user
      await mc.connect(operator).mint(bob.address, mint); // token 2
      await mc.connect(bob).redeem(2, M("bobs-wallet")); // bob wants his real card
      expect(await mc.state(2)).to.equal(REDEEMING); // the state the stale ack needs

      // the stale ack is authentic, in-date, and aimed at the right mint — and still dead,
      // because it names token 1 and this mint is token 2 now
      await expect(mc.settle(spare)).to.be.revertedWith("burn ack tokenId mismatch");
      expect(await mc.ownerOf(2)).to.equal(bob.address); // bob keeps his card
    });

    it("a burn payload in the OLD 33-byte shape is rejected (no silent downgrade)", async () => {
      const { mc, ack, burnKey, operator, alice } = await deploy();
      const mint = M("old-shape");
      await mc.connect(operator).mint(alice.address, mint);
      await mc.connect(alice).redeem(1, M("d"));
      const legacy = ethers.solidityPacked(["uint8", "bytes32"], [ACK_REDEEMED, mint]);
      expect(ethers.dataLength(legacy)).to.equal(33);
      await expect(mc.settle(await ack(burnKey, ACK_REDEEMED, mint, { payload: legacy })))
        .to.be.revertedWith("bad burn ack length");
      // ...and so is a burn payload with junk appended past the 73 bytes
      const overlong = ethers.concat([
        ethers.solidityPacked(["uint8", "bytes32", "uint64", "uint256"], [ACK_REDEEMED, mint, (await now()) + BURN_TTL, 1n]),
        "0xdeadbeef",
      ]);
      await expect(mc.settle(await ack(burnKey, ACK_REDEEMED, mint, { payload: overlong })))
        .to.be.revertedWith("bad burn ack length");
      expect(await mc.ownerOf(1)).to.equal(alice.address);
    });

    it("thaw acks are EXACTLY 33 bytes and a longer one is refused", async () => {
      const { mc, ack, thawKey, operator, alice, bob } = await deploy();
      const mint = M("thaw-len");
      await mc.connect(operator).mint(alice.address, mint);
      await mc.connect(alice).transferFrom(alice.address, bob.address, 1);

      // the shape the live keeper builds, asserted at the byte level
      const keeperPayload = ethers.solidityPacked(["uint8", "bytes32"], [ACK_OWNER_SYNCED, mint]);
      expect(ethers.dataLength(keeperPayload)).to.equal(33);
      const vaa = await ack(thawKey, ACK_OWNER_SYNCED, mint);
      const [, , , onWire] = coder.decode(["uint16", "bytes32", "uint64", "bytes", "bytes"], vaa);
      expect(onWire).to.equal(keeperPayload);
      expect(ethers.dataLength(onWire)).to.equal(33);

      // a burn-shaped thaw payload must not sneak past the cheap hot-key path
      const fat = ethers.solidityPacked(
        ["uint8", "bytes32", "uint64", "uint256"],
        [ACK_OWNER_SYNCED, mint, (await now()) + BURN_TTL, 1n]
      );
      await expect(mc.settle(await ack(thawKey, ACK_OWNER_SYNCED, mint, { payload: fat })))
        .to.be.revertedWith("bad thaw ack length");
      expect(await mc.state(1)).to.equal(SYNCING);

      // and the honest 33-byte ack still thaws, unchanged
      await expect(mc.settle(vaa)).to.emit(mc, "Settled");
      expect(await mc.state(1)).to.equal(FREE);
    });

    it("decodeAck reads both shapes back exactly as signed", async () => {
      const { v } = await deploy();
      const mint = M("decode");
      const read = async (p) => {
        const r = await v.decodeAck(p);
        return { action: Number(r[0]), mint: r[1], deadline: BigInt(r[2]), tokenId: BigInt(r[3]) };
      };

      // a thaw payload carries neither new field, and must read back as zeros (not garbage
      // scraped out of the memory past its end)
      const thaw = ethers.solidityPacked(["uint8", "bytes32"], [ACK_OWNER_SYNCED, mint]);
      expect(await read(thaw)).to.deep.equal({ action: ACK_OWNER_SYNCED, mint, deadline: 0n, tokenId: 0n });

      const dl = 1893456000n, tid = 4663n;
      const burn = await v.encodeBurnPayload(ACK_REDEEMED, mint, dl, tid);
      expect(ethers.dataLength(burn)).to.equal(73);
      expect(burn).to.equal(ethers.solidityPacked(["uint8", "bytes32", "uint64", "uint256"], [ACK_REDEEMED, mint, dl, tid]));
      expect(await read(burn)).to.deep.equal({ action: ACK_REDEEMED, mint, deadline: dl, tokenId: tid });

      // max-width fields survive the offset arithmetic (the deadline straddles a word boundary)
      const maxDl = (1n << 64n) - 1n, maxTid = (1n << 256n) - 1n;
      expect(await read(await v.encodeBurnPayload(ACK_CC_SOLD, mint, maxDl, maxTid)))
        .to.deep.equal({ action: ACK_CC_SOLD, mint, deadline: maxDl, tokenId: maxTid });

      await expect(v.encodeBurnPayload(ACK_OWNER_SYNCED, mint, dl, tid)).to.be.revertedWith("not a burn action");
      await expect(v.decodeAck("0x01")).to.be.revertedWith("short ack payload");
    });

    // ----------------------------------------------------------------
    // MAX_BURN_ACK_TTL — the UPPER half of the deadline bound.
    //
    // The deadline alone only helps if it is SHORT, and nothing on chain made it short: the cold
    // key signs the payload, so the cold key also picks the deadline. `deadline = uint64.max`
    // rebuilds the permanently-armed ack the field exists to kill, and no amount of discipline in
    // scripts/burn-ack.cjs can stop a signature made anywhere else. The cap is what turns the
    // runbook's convention into an invariant the contract enforces.
    // ----------------------------------------------------------------
    describe("burn ack TTL cap", function () {
      it("ships capped at 24h and announces it at construction", async () => {
        const { v } = await deploy();
        expect(await v.MAX_BURN_ACK_TTL()).to.equal(24n * 3600n);
        expect(await v.maxBurnAckTtl()).to.equal(24n * 3600n);
        expect(await v.BURN_ACK_TTL_CEILING()).to.equal(7n * 24n * 3600n);
        expect(await v.BURN_ACK_TTL_FLOOR()).to.equal(300n);

        // the deploy transaction itself logs the cap, so an indexer never has to infer it
        const [owner] = await ethers.getSigners();
        const mc2 = await (await ethers.getContractFactory("MirrorCard")).deploy(owner.address, "u/");
        const V = await ethers.getContractFactory("FletcherAckVerifierV2");
        const fresh = await V.deploy(owner.address, await mc2.getAddress(), ethers.Wallet.createRandom().address, ethers.Wallet.createRandom().address);
        const rc = await fresh.deploymentTransaction().wait();
        const ttlLog = rc.logs
          .map((l) => { try { return fresh.interface.parseLog(l); } catch { return null; } })
          .find((e) => e && e.name === "BurnAckTtlSet");
        expect(ttlLog, "constructor emits BurnAckTtlSet").to.not.equal(undefined);
        expect(ttlLog.args[0]).to.equal(0n);
        expect(ttlLog.args[1]).to.equal(24n * 3600n);
      });

      it("THE FINDING: a far-future burn ack is rejected however impeccably the cold key signs it", async () => {
        const { mc, ack, burnKey, operator, alice } = await deploy();
        const mint = M("armed-forever");
        await mc.connect(operator).mint(alice.address, mint);
        await mc.connect(alice).redeem(1, M("d"));
        expect(await mc.state(1)).to.equal(REDEEMING); // state right, signature right, TIME wrong

        // the maximally-armed ack: never expires within the lifetime of the universe
        const forever = (1n << 64n) - 1n;
        await expect(mc.settle(await ack(burnKey, ACK_REDEEMED, mint, { deadline: forever })))
          .to.be.revertedWith("burn ack ttl too long");
        // ...and the merely-greedy one, a day and an hour out
        await expect(mc.settle(await ack(burnKey, ACK_REDEEMED, mint, { deadline: (await now()) + 25n * 3600n })))
          .to.be.revertedWith("burn ack ttl too long");
        expect(await mc.ownerOf(1)).to.equal(alice.address);
        expect(await mc.state(1)).to.equal(REDEEMING);

        // the runbook's own 1-hour window is unaffected — the cap bounds abuse, not operations
        await expect(mc.settle(await ack(burnKey, ACK_REDEEMED, mint, { deadline: (await now()) + BURN_TTL })))
          .to.emit(mc, "Burned").withArgs(1);
      });

      it("the cap boundary is inclusive: deadline exactly maxBurnAckTtl out still settles", async () => {
        const { mc, v, ack, burnKey, operator, alice } = await deploy();
        const mint = M("cap-boundary");
        await mc.connect(operator).mint(alice.address, mint);
        await mc.connect(alice).redeem(1, M("d"));

        const ttl = await v.maxBurnAckTtl();
        const at = (await now()) + 5n; // the timestamp the settling block will carry
        const vaa = await ack(burnKey, ACK_REDEEMED, mint, { deadline: at + ttl });
        await ethers.provider.send("evm_setNextBlockTimestamp", [Number(at)]);
        await expect(mc.settle(vaa)).to.emit(mc, "Burned").withArgs(1);
      });

      it("the cap only ever loosens with time — it cannot expire an ack early", async () => {
        // A signed ack's distance to its deadline SHRINKS as blocks advance, so an ack that is
        // inside the cap when signed stays inside it. This is what makes the check safe to
        // evaluate at settle time rather than at signing time.
        const { mc, ack, burnKey, operator, alice } = await deploy();
        const mint = M("cap-shrinks");
        await mc.connect(operator).mint(alice.address, mint);
        await mc.connect(alice).redeem(1, M("d"));

        const vaa = await ack(burnKey, ACK_REDEEMED, mint, { deadline: (await now()) + 23n * 3600n });
        await ethers.provider.send("evm_increaseTime", [20 * 3600]); // still in date, now well inside the cap
        await ethers.provider.send("evm_mine", []);
        await expect(mc.settle(vaa)).to.emit(mc, "Burned").withArgs(1);
      });

      it("lowering the cap retroactively kills an over-long ack that is already signed", async () => {
        // Tightening must be immediate. If already-signed acks were grandfathered in, the response
        // to a suspected cold-key compromise would have a window in which it does nothing.
        const { mc, v, ack, burnKey, owner, operator, alice } = await deploy();
        const mint = M("retroactive");
        await mc.connect(operator).mint(alice.address, mint);
        await mc.connect(alice).redeem(1, M("d"));

        const inFlight = await ack(burnKey, ACK_REDEEMED, mint, { deadline: (await now()) + 6n * 3600n });
        await expect(v.connect(owner).setBurnAckTtl(300))
          .to.emit(v, "BurnAckTtlSet").withArgs(24n * 3600n, 300n);
        await expect(mc.settle(inFlight)).to.be.revertedWith("burn ack ttl too long");
        expect(await mc.ownerOf(1)).to.equal(alice.address);

        // and a freshly-signed ack inside the new, tighter window still works
        await expect(mc.settle(await ack(burnKey, ACK_REDEEMED, mint, { deadline: (await now()) + 120n })))
          .to.emit(mc, "Burned").withArgs(1);
      });

      it("raising the cap (within the ceiling) admits a longer window", async () => {
        const { mc, v, ack, burnKey, owner, operator, alice } = await deploy();
        const mint = M("raised");
        await mc.connect(operator).mint(alice.address, mint);
        await mc.connect(alice).redeem(1, M("d"));

        const threeDays = (await now()) + 3n * 24n * 3600n;
        await expect(mc.settle(await ack(burnKey, ACK_REDEEMED, mint, { deadline: threeDays })))
          .to.be.revertedWith("burn ack ttl too long");
        await v.connect(owner).setBurnAckTtl(7n * 24n * 3600n);
        await expect(mc.settle(await ack(burnKey, ACK_REDEEMED, mint, { deadline: (await now()) + 3n * 24n * 3600n })))
          .to.emit(mc, "Burned").withArgs(1);
      });

      it("setBurnAckTtl is owner-only and bounded by the floor and the ceiling", async () => {
        const { v, owner, mallory } = await deploy();
        await expect(v.connect(mallory).setBurnAckTtl(3600))
          .to.be.revertedWithCustomError(v, "OwnableUnauthorizedAccount");
        // a cap of zero would brick the burn path entirely (no ack can be signed for exactly now)
        await expect(v.connect(owner).setBurnAckTtl(0)).to.be.revertedWith("ttl below floor");
        await expect(v.connect(owner).setBurnAckTtl(299)).to.be.revertedWith("ttl below floor");
        // and no fat finger can restore "armed forever" by another name
        await expect(v.connect(owner).setBurnAckTtl(7n * 24n * 3600n + 1n)).to.be.revertedWith("ttl above ceiling");
        await expect(v.connect(owner).setBurnAckTtl((1n << 64n) - 1n)).to.be.revertedWith("ttl above ceiling");
        expect(await v.maxBurnAckTtl()).to.equal(24n * 3600n); // unchanged by every failed attempt

        // the exact bounds are allowed
        await v.connect(owner).setBurnAckTtl(300);
        expect(await v.maxBurnAckTtl()).to.equal(300n);
        await v.connect(owner).setBurnAckTtl(7n * 24n * 3600n);
        expect(await v.maxBurnAckTtl()).to.equal(7n * 24n * 3600n);
      });

      it("expiry is reported before the cap — an old ack reads as expired, not as too long", async () => {
        // Both bounds can never fire at once (one needs deadline < now, the other deadline >> now),
        // but the ORDER is what the operator sees in the revert string, so pin it.
        const { mc, ack, burnKey, operator, alice } = await deploy();
        const mint = M("order");
        await mc.connect(operator).mint(alice.address, mint);
        await mc.connect(alice).redeem(1, M("d"));
        await expect(mc.settle(await ack(burnKey, ACK_REDEEMED, mint, { deadline: (await now()) - 1n })))
          .to.be.revertedWith("burn ack expired");
      });

      it("the cap does not touch the thaw path — the hot keeper is unaffected", async () => {
        // Thaw payloads carry no deadline at all. A cap change must never be able to stop a thaw;
        // that is the failure mode that bricks cards.
        const { mc, v, ack, thawKey, owner, operator, alice, bob } = await deploy();
        const mint = M("cap-vs-thaw");
        await mc.connect(operator).mint(alice.address, mint);
        await mc.connect(alice).transferFrom(alice.address, bob.address, 1);
        expect(await mc.state(1)).to.equal(SYNCING);
        await v.connect(owner).setBurnAckTtl(300); // tightest possible
        await expect(mc.settle(await ack(thawKey, ACK_OWNER_SYNCED, mint))).to.emit(mc, "Settled");
        expect(await mc.state(1)).to.equal(FREE);
      });
    });

    it("ackDigest exposes exactly what the cold key must sign", async () => {
      const { v, verifier, chainId } = await deploy();
      const payload = await v.encodeBurnPayload(ACK_REDEEMED, M("digest"), 1893456000n, 7n);
      const seq = 42n;
      const inner = coder.encode(
        ["uint256", "address", "uint16", "bytes32", "uint64", "bytes"],
        [chainId, verifier, SOLANA_CHAIN, EMITTER, seq, payload]
      );
      const [innerHash, ethSigned] = await v.ackDigest(SOLANA_CHAIN, EMITTER, seq, payload);
      expect(innerHash).to.equal(ethers.keccak256(inner));
      expect(ethSigned).to.equal(ethers.hashMessage(ethers.getBytes(innerHash)));
    });
  });

  // ------------------------------------------------------------------
  // (i) OUTBOUND — publishMessage must never break a transfer, and must
  //     never be callable by anyone but MirrorCard
  // ------------------------------------------------------------------
  describe("publishMessage stand-in", function () {
    it("is MirrorCard-only — a stranger cannot forge a custody instruction", async () => {
      const { mc, v, owner, operator, alice, mallory } = await deploy();
      await mc.connect(operator).mint(alice.address, M("auth"));

      // The exact forgery finding #1 describes: a Redeem intent naming a real vault-backed
      // mirror and the attacker's own Solana wallet. The Solana operator actions these logs
      // BY HAND, so emitting one is enough to walk off with a genuine graded card.
      const forged = ethers.solidityPacked(
        ["uint8", "bytes32", "bytes32"],
        [2, M("a-USER-BACKED-card"), M("attacker-solana-wallet")]
      );
      await expect(v.connect(mallory).publishMessage(0, forged, 1)).to.be.revertedWith("not mirror");
      // not even the owner — this is not an admin capability, it is MirrorCard's alone
      await expect(v.connect(owner).publishMessage(0, forged, 1)).to.be.revertedWith("not mirror");
      await expect(v.connect(operator).publishMessage(0, forged, 1)).to.be.revertedWith("not mirror");

      // nothing was emitted and the sequence never moved (a mint itself does not publish —
      // only a transfer to a real holder does)
      expect(await v.sequence()).to.equal(0n);
      expect(await v.mirror()).to.equal(await mc.getAddress());

      // ...and MirrorCard's own publish, on the very same payload path, still works
      await expect(mc.connect(alice).transferFrom(alice.address, mallory.address, 1))
        .to.emit(v, "LogMessagePublished");
      expect(await v.sequence()).to.equal(1n);
    });

    it("(i) does not revert when MirrorCard transfers, redeems, lists or cancels", async () => {
      const { mc, v, operator, alice, bob } = await deploy();
      const mint = M("publish");
      await mc.connect(operator).mint(alice.address, mint);
      expect(await v.messageFee()).to.equal(0n);
      expect(await v.sequence()).to.equal(0n);

      // gift -> SetOwner(1)
      const payload1 = ethers.solidityPacked(["uint8", "bytes32", "address"], [1, mint, bob.address]);
      await expect(mc.connect(alice).transferFrom(alice.address, bob.address, 1))
        .to.emit(v, "LogMessagePublished").withArgs(await mc.getAddress(), 1, 0, payload1, 1);
      expect(await v.sequence()).to.equal(1n);
    });

    it("redeem / listOnCC / cancelCC all publish and keep incrementing the sequence", async () => {
      const { mc, v, ack, thawKey, operator, alice } = await deploy();
      const mint = M("publish-2");
      await mc.connect(operator).mint(alice.address, mint);

      const price = 1234567n;
      await expect(mc.connect(alice).listOnCC(1, price, alice.address))
        .to.emit(v, "LogMessagePublished")
        .withArgs(await mc.getAddress(), 1, 0, ethers.solidityPacked(["uint8", "bytes32", "uint64", "address"], [3, mint, price, alice.address]), 1);
      await expect(mc.connect(alice).cancelCC(1))
        .to.emit(v, "LogMessagePublished")
        .withArgs(await mc.getAddress(), 2, 0, ethers.solidityPacked(["uint8", "bytes32"], [4, mint]), 1);
      const dest = M("solDest");
      await expect(mc.connect(alice).redeem(1, dest))
        .to.emit(v, "LogMessagePublished")
        .withArgs(await mc.getAddress(), 3, 0, ethers.solidityPacked(["uint8", "bytes32", "bytes32"], [2, mint, dest]), 1);
      expect(await v.sequence()).to.equal(3n);
      // and the whole round trip still settles
      await expect(mc.settle(await ack(thawKey, ACK_OWNER_SYNCED, mint))).to.be.revertedWith("not syncing");
    });

    it("MirrorCard needs no ETH balance — messageFee() is zero forever", async () => {
      const { mc, operator, alice, bob } = await deploy();
      await mc.connect(operator).mint(alice.address, M("nofee"));
      expect(await ethers.provider.getBalance(await mc.getAddress())).to.equal(0n);
      await expect(mc.connect(alice).transferFrom(alice.address, bob.address, 1)).to.not.be.reverted;
    });
  });
});

/// Recompute the vm.hash the verifier will report for a given vaa (the MirrorCard replay key).
async function verifierHash(v, vaa) {
  const [vm] = await v.parseAndVerifyVM(vaa);
  return vm.hash;
}
