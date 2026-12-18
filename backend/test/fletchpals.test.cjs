const { expect } = require("chai");
const { ethers } = require("hardhat");

// FLETCHPALS (PALS) — the mint contract behind /mint. What has to hold true before this goes live:
//   * two lanes, one id space: ETH and $FLETCHER mints share the 1..2,222 sequence and the cap;
//   * both prices move at any time, and a repricing can never charge a minter more than the
//     price they signed off on (the standing max approval makes this a real risk, not a nicety);
//   * a price of 0 closes that lane — the pause switch;
//   * the owner can sweep ETH and any ERC-20 out, and nobody else can;
//   * metadata is owner-settable until freezeMetadata(), and permanently dead after it;
//   * marketplaces see a plain ERC-721: tokenURI, contractURI, ERC-2981, one Transfer per token;
//   * neither the _safeMint receiver callback nor the ETH refund can re-enter a second mint.
//
// The $FLETCHER stand-in is MockUSDC used purely as a mintable ERC-20 — decimals never enter the
// contract's math (prices are base units), the same shortcut deploy-pass.cjs takes for dry runs.

const ETH_PRICE = ethers.parseEther("0.004");
const FLET_PRICE = 45_000n * 10n ** 18n;
const MAX_SUPPLY = 2222n;
const MAX_PER_TX = 50n;
const BASE = "https://meta.fletcher.cards/pass/";
const CONTRACT_URI = "https://meta.fletcher.cards/pass/collection.json";
const MAXP = ethers.MaxUint256; // "any price" for mintWithFletcher's guard, in tests that don't reprice

async function deploy() {
  const [owner, alice, bob, treasury, outsider] = await ethers.getSigners();

  const Tok = await ethers.getContractFactory("MockUSDC");
  const tok = await Tok.deploy();
  await tok.waitForDeployment();

  const Pass = await ethers.getContractFactory("Fletchpals");
  const pass = await Pass.deploy(owner.address, await tok.getAddress(), ETH_PRICE, FLET_PRICE, BASE, CONTRACT_URI);
  await pass.waitForDeployment();

  for (const p of [alice, bob]) {
    await tok.mint(p.address, FLET_PRICE * 3000n);
    await tok.connect(p).approve(await pass.getAddress(), ethers.MaxUint256);
  }

  return { tok, pass, owner, alice, bob, treasury, outsider };
}

describe("Fletchpals", function () {
  // ============================ deploy ============================
  describe("deploy", function () {
    it("sets the collection, owner, immutables, both prices and the launch constants", async () => {
      const { tok, pass, owner } = await deploy();
      expect(await pass.name()).to.equal("FLETCHPALS");
      expect(await pass.symbol()).to.equal("PALS");
      expect(await pass.owner()).to.equal(owner.address);
      expect(await pass.fletcher()).to.equal(await tok.getAddress());
      expect(await pass.ethPrice()).to.equal(ETH_PRICE);
      expect(await pass.fletcherPrice()).to.equal(FLET_PRICE);
      expect(await pass.baseURI()).to.equal(BASE);
      expect(await pass.contractURI()).to.equal(CONTRACT_URI);
      expect(await pass.metadataFrozen()).to.equal(false);
      expect(await pass.totalSupply()).to.equal(0n);
      expect(await pass.MAX_SUPPLY()).to.equal(MAX_SUPPLY);
      expect(await pass.MAX_PER_TX()).to.equal(MAX_PER_TX);
    });

    it("refuses a zero payment token — it is immutable, so a typo would be unfixable", async () => {
      const [owner] = await ethers.getSigners();
      const Pass = await ethers.getContractFactory("Fletchpals");
      await expect(Pass.deploy(owner.address, ethers.ZeroAddress, ETH_PRICE, FLET_PRICE, BASE, CONTRACT_URI)).to.be.revertedWith("fletcher=0");
    });

    it("launches with a 5% royalty to the owner, retargetable before listing", async () => {
      const { pass, owner, treasury } = await deploy();
      let [receiver, amount] = await pass.royaltyInfo(1, ethers.parseEther("1"));
      expect(receiver).to.equal(owner.address);
      expect(amount).to.equal(ethers.parseEther("0.05"));

      await pass.setRoyalty(treasury.address, 250);
      [receiver, amount] = await pass.royaltyInfo(1, ethers.parseEther("1"));
      expect(receiver).to.equal(treasury.address);
      expect(amount).to.equal(ethers.parseEther("0.025"));
    });
  });

  // ============================ ETH lane ============================
  describe("mintWithEth", function () {
    it("mints sequential ids and leaves the ETH in the contract for the owner to sweep", async () => {
      const { pass, alice } = await deploy();
      const cost = ETH_PRICE * 3n;

      await expect(pass.connect(alice).mintWithEth(3, { value: cost }))
        .to.emit(pass, "Minted")
        .withArgs(alice.address, 1n, 3n, ethers.ZeroAddress, ETH_PRICE, cost);

      expect(await pass.totalSupply()).to.equal(3n);
      for (const id of [1n, 2n, 3n]) expect(await pass.ownerOf(id)).to.equal(alice.address);
      expect(await ethers.provider.getBalance(await pass.getAddress())).to.equal(cost);
    });

    it("refunds an overpayment in the same transaction", async () => {
      const { pass, alice } = await deploy();
      const cost = ETH_PRICE * 2n;
      const sent = ethers.parseEther("1");

      const before = await ethers.provider.getBalance(alice.address);
      const rc = await (await pass.connect(alice).mintWithEth(2, { value: sent })).wait();
      const after = await ethers.provider.getBalance(alice.address);

      // out of pocket = cost + gas, never the padded value
      expect(before - after).to.equal(cost + rc.gasUsed * rc.gasPrice);
      expect(await ethers.provider.getBalance(await pass.getAddress())).to.equal(cost);
    });

    it("reverts when underpaid, even by a single wei", async () => {
      const { pass, alice } = await deploy();
      await expect(pass.connect(alice).mintWithEth(2, { value: ETH_PRICE * 2n - 1n })).to.be.revertedWith("underpaid");
      await expect(pass.connect(alice).mintWithEth(1, { value: 0 })).to.be.revertedWith("underpaid");
      expect(await pass.totalSupply()).to.equal(0n);
    });

    it("charges the current price — a repricing takes effect on the very next mint", async () => {
      const { pass, alice } = await deploy();
      const raised = ethers.parseEther("0.01");
      await expect(pass.setPrices(raised, FLET_PRICE)).to.emit(pass, "PricesSet").withArgs(raised, FLET_PRICE);

      await expect(pass.connect(alice).mintWithEth(1, { value: ETH_PRICE })).to.be.revertedWith("underpaid");
      await pass.connect(alice).mintWithEth(1, { value: raised });
      expect(await ethers.provider.getBalance(await pass.getAddress())).to.equal(raised);
    });

    it("an ethPrice of 0 closes the lane — the pause switch", async () => {
      const { pass, alice } = await deploy();
      await pass.setPrices(0, FLET_PRICE);
      await expect(pass.connect(alice).mintWithEth(1, { value: ETH_PRICE })).to.be.revertedWith("eth mint closed");
      // the other lane keeps running
      await pass.connect(alice).mintWithFletcher(1, MAXP);
      expect(await pass.totalSupply()).to.equal(1n);
    });

    it("bounds qty to 1..50", async () => {
      const { pass, alice } = await deploy();
      await expect(pass.connect(alice).mintWithEth(0, { value: 0 })).to.be.revertedWith("bad qty");
      await expect(pass.connect(alice).mintWithEth(51, { value: ETH_PRICE * 51n })).to.be.revertedWith("bad qty");
      await pass.connect(alice).mintWithEth(50, { value: ETH_PRICE * 50n });
      expect(await pass.totalSupply()).to.equal(50n);
    });
  });

  // ============================ $FLETCHER lane ============================
  describe("mintWithFletcher", function () {
    it("mints sequential ids and leaves the tokens in the contract", async () => {
      const { tok, pass, alice } = await deploy();
      const before = await tok.balanceOf(alice.address);

      await expect(pass.connect(alice).mintWithFletcher(3, FLET_PRICE))
        .to.emit(pass, "Minted")
        .withArgs(alice.address, 1n, 3n, await tok.getAddress(), FLET_PRICE, FLET_PRICE * 3n);

      expect(await pass.totalSupply()).to.equal(3n);
      expect(await pass.balanceOf(alice.address)).to.equal(3n);
      expect(await tok.balanceOf(alice.address)).to.equal(before - FLET_PRICE * 3n);
      expect(await tok.balanceOf(await pass.getAddress())).to.equal(FLET_PRICE * 3n);
    });

    it("refuses to charge more than the price the minter signed off on", async () => {
      const { pass, alice } = await deploy();
      const raised = FLET_PRICE * 2n;
      await pass.setPrices(ETH_PRICE, raised);

      // alice's UI still shows the old price and she holds a standing max approval
      await expect(pass.connect(alice).mintWithFletcher(1, FLET_PRICE)).to.be.revertedWith("price moved");
      // exactly at the bound is fine, and so is any bound above the live price
      await pass.connect(alice).mintWithFletcher(1, raised);
      expect(await pass.totalSupply()).to.equal(1n);

      // a price CUT never blocks anyone — the guard is a ceiling, not an equality check
      await pass.setPrices(ETH_PRICE, FLET_PRICE / 2n);
      await pass.connect(alice).mintWithFletcher(1, raised);
      expect(await pass.totalSupply()).to.equal(2n);
    });

    it("charges the live price, not the ceiling", async () => {
      const { tok, pass, alice } = await deploy();
      await pass.connect(alice).mintWithFletcher(1, FLET_PRICE * 10n);
      expect(await tok.balanceOf(await pass.getAddress())).to.equal(FLET_PRICE);
    });

    it("a fletcherPrice of 0 closes the lane", async () => {
      const { pass, alice } = await deploy();
      await pass.setPrices(ETH_PRICE, 0);
      await expect(pass.connect(alice).mintWithFletcher(1, MAXP)).to.be.revertedWith("fletcher mint closed");
      await pass.connect(alice).mintWithEth(1, { value: ETH_PRICE });
      expect(await pass.totalSupply()).to.equal(1n);
    });

    it("reverts when the minter is short on allowance or balance — no partial mint", async () => {
      const { tok, pass, outsider } = await deploy();
      await tok.connect(outsider).approve(await pass.getAddress(), ethers.MaxUint256);
      await expect(pass.connect(outsider).mintWithFletcher(1, MAXP)).to.be.revertedWithCustomError(tok, "ERC20InsufficientBalance");

      await tok.mint(outsider.address, FLET_PRICE);
      await tok.connect(outsider).approve(await pass.getAddress(), FLET_PRICE - 1n);
      await expect(pass.connect(outsider).mintWithFletcher(1, MAXP)).to.be.revertedWithCustomError(tok, "ERC20InsufficientAllowance");
      expect(await pass.totalSupply()).to.equal(0n);
    });

    it("has NO per-wallet cap — one wallet can stack Passes tx after tx (product decision)", async () => {
      const { pass, alice } = await deploy();
      for (let i = 0; i < 6; i++) await pass.connect(alice).mintWithFletcher(50, MAXP);
      expect(await pass.balanceOf(alice.address)).to.equal(300n);
    });
  });

  // ============================ one id space, one cap ============================
  describe("supply", function () {
    it("both lanes share the id run", async () => {
      const { pass, alice, bob } = await deploy();
      await pass.connect(alice).mintWithFletcher(2, MAXP);
      await expect(pass.connect(bob).mintWithEth(2, { value: ETH_PRICE * 2n })).to.emit(pass, "Minted").withArgs(bob.address, 3n, 2n, ethers.ZeroAddress, ETH_PRICE, ETH_PRICE * 2n);
      await pass.connect(alice).mintWithFletcher(1, MAXP);

      expect(await pass.totalSupply()).to.equal(5n);
      expect(await pass.ownerOf(3)).to.equal(bob.address);
      expect(await pass.ownerOf(5)).to.equal(alice.address);
    });

    it("stops dead at 2,222 across both lanes — the last mint fits exactly, an overshoot reverts", async function () {
      this.timeout(300_000);
      const { pass, alice, bob } = await deploy();
      for (let i = 0; i < 44; i++) await pass.connect(i % 2 ? bob : alice).mintWithFletcher(50, MAXP);
      await pass.connect(alice).mintWithFletcher(20, MAXP);
      expect(await pass.totalSupply()).to.equal(2220n);

      // 2 left: the ETH lane sees the same cap
      await expect(pass.connect(bob).mintWithEth(3, { value: ETH_PRICE * 3n })).to.be.revertedWith("sold out");
      await expect(pass.connect(bob).mintWithEth(2, { value: ETH_PRICE * 2n })).to.emit(pass, "Minted").withArgs(bob.address, 2221n, 2n, ethers.ZeroAddress, ETH_PRICE, ETH_PRICE * 2n);
      expect(await pass.totalSupply()).to.equal(MAX_SUPPLY);

      await expect(pass.connect(alice).mintWithFletcher(1, MAXP)).to.be.revertedWith("sold out");
      await expect(pass.connect(alice).mintWithEth(1, { value: ETH_PRICE })).to.be.revertedWith("sold out");
      expect(await pass.ownerOf(MAX_SUPPLY)).to.equal(bob.address);
      await expect(pass.ownerOf(MAX_SUPPLY + 1n)).to.be.reverted;
    });

    it("quote() is what the UI should charge", async () => {
      const { pass } = await deploy();
      const [eth, flet] = await pass.quote(7);
      expect(eth).to.equal(ETH_PRICE * 7n);
      expect(flet).to.equal(FLET_PRICE * 7n);
    });
  });

  // ============================ reentrancy ============================
  describe("reentrancy", function () {
    it("cannot be re-entered from onERC721Received — one payment, one id range", async () => {
      const { tok, pass } = await deploy();
      const Att = await ethers.getContractFactory("MockPassReenterer");
      const att = await Att.deploy(await pass.getAddress());
      await att.waitForDeployment();
      await tok.mint(await att.getAddress(), FLET_PRICE * 10n);
      await att.approveToken(await tok.getAddress(), ethers.MaxUint256);

      await expect(att.attackFletcher(1, MAXP)).to.be.revertedWithCustomError(pass, "ReentrancyGuardReentrantCall");
      expect(await pass.totalSupply()).to.equal(0n);
    });

    it("cannot be re-entered from the ETH refund either", async () => {
      const { pass } = await deploy();
      const Att = await ethers.getContractFactory("MockPassReenterer");
      const att = await Att.deploy(await pass.getAddress());
      await att.waitForDeployment();

      // overpay so the refund fires, and the refund lands in the attacker's receive()
      await expect(att.attackEthRefund(1, { value: ETH_PRICE * 5n })).to.be.revertedWithCustomError(pass, "ReentrancyGuardReentrantCall");
      expect(await pass.totalSupply()).to.equal(0n);
      expect(await ethers.provider.getBalance(await pass.getAddress())).to.equal(0n);
    });
  });

  // ============================ treasury ============================
  describe("withdrawals", function () {
    it("the owner sweeps the whole ETH balance anywhere", async () => {
      const { pass, alice, treasury } = await deploy();
      await pass.connect(alice).mintWithEth(5, { value: ETH_PRICE * 5n });
      const take = ETH_PRICE * 5n;
      const before = await ethers.provider.getBalance(treasury.address);

      await expect(pass.withdrawETH(treasury.address)).to.emit(pass, "Withdrawn").withArgs(ethers.ZeroAddress, treasury.address, take);

      expect(await ethers.provider.getBalance(treasury.address)).to.equal(before + take);
      expect(await ethers.provider.getBalance(await pass.getAddress())).to.equal(0n);
      await expect(pass.withdrawETH(treasury.address)).to.be.revertedWith("nothing to withdraw");
    });

    it("the owner sweeps $FLETCHER — and any other token that lands here by accident", async () => {
      const { tok, pass, alice, treasury } = await deploy();
      await pass.connect(alice).mintWithFletcher(4, MAXP);

      await expect(pass.withdrawERC20(await tok.getAddress(), treasury.address))
        .to.emit(pass, "Withdrawn")
        .withArgs(await tok.getAddress(), treasury.address, FLET_PRICE * 4n);
      expect(await tok.balanceOf(treasury.address)).to.equal(FLET_PRICE * 4n);
      expect(await tok.balanceOf(await pass.getAddress())).to.equal(0n);

      // a stray airdrop is recoverable through the same door
      const Other = await ethers.getContractFactory("MockUSDC");
      const other = await Other.deploy();
      await other.waitForDeployment();
      await other.mint(await pass.getAddress(), 12_345n);
      await pass.withdrawERC20(await other.getAddress(), treasury.address);
      expect(await other.balanceOf(treasury.address)).to.equal(12_345n);
    });

    it("nobody but the owner can sweep, reprice, or retarget royalties", async () => {
      const { tok, pass, alice, outsider, treasury } = await deploy();
      await pass.connect(alice).mintWithEth(1, { value: ETH_PRICE });
      await pass.connect(alice).mintWithFletcher(1, MAXP);

      for (const call of [
        pass.connect(outsider).withdrawETH(outsider.address),
        pass.connect(outsider).withdrawERC20(await tok.getAddress(), outsider.address),
        pass.connect(outsider).setPrices(1n, 1n),
        pass.connect(outsider).setRoyalty(outsider.address, 1000),
      ]) {
        await expect(call).to.be.revertedWithCustomError(pass, "OwnableUnauthorizedAccount");
      }
      // and the funds are still there for the real owner
      await pass.withdrawETH(treasury.address);
      await pass.withdrawERC20(await tok.getAddress(), treasury.address);
    });

    it("refuses to sweep into the zero address", async () => {
      const { tok, pass, alice } = await deploy();
      await pass.connect(alice).mintWithEth(1, { value: ETH_PRICE });
      await expect(pass.withdrawETH(ethers.ZeroAddress)).to.be.revertedWith("to=0");
      await expect(pass.withdrawERC20(await tok.getAddress(), ethers.ZeroAddress)).to.be.revertedWith("to=0");
    });
  });

  // ============================ metadata / marketplaces ============================
  describe("metadata", function () {
    it("tokenURI is baseURI + id, and follows setBaseURI until it is frozen", async () => {
      const { pass, alice } = await deploy();
      await pass.connect(alice).mintWithFletcher(2, MAXP);
      expect(await pass.tokenURI(1)).to.equal(BASE + "1");
      expect(await pass.tokenURI(2)).to.equal(BASE + "2");

      await expect(pass.setBaseURI("ipfs://cid/")).to.emit(pass, "BaseURISet").withArgs("ipfs://cid/");
      expect(await pass.tokenURI(1)).to.equal("ipfs://cid/1");
      await expect(pass.tokenURI(3)).to.be.reverted; // unminted id has no URI
    });

    it("contractURI is settable and announces itself the way marketplaces expect", async () => {
      const { pass } = await deploy();
      await expect(pass.setContractURI("ipfs://collection.json")).to.emit(pass, "ContractURIUpdated").withArgs();
      expect(await pass.contractURI()).to.equal("ipfs://collection.json");
    });

    it("freezeMetadata is one-way and locks BOTH the art and the collection card", async () => {
      const { pass, alice } = await deploy();
      await pass.connect(alice).mintWithFletcher(1, MAXP);
      await pass.setBaseURI("ipfs://final/");
      await expect(pass.freezeMetadata()).to.emit(pass, "MetadataFrozen");

      expect(await pass.metadataFrozen()).to.equal(true);
      expect(await pass.tokenURI(1)).to.equal("ipfs://final/1");
      await expect(pass.setBaseURI("ipfs://rug/")).to.be.revertedWith("metadata frozen");
      await expect(pass.setContractURI("ipfs://rug.json")).to.be.revertedWith("metadata frozen");
      await expect(pass.freezeMetadata()).to.be.revertedWith("already frozen");

      // the business is untouched: minting, pricing, royalties and withdrawals all still work
      await pass.setPrices(1n, 1n);
      await pass.setRoyalty(alice.address, 100);
      await pass.connect(alice).mintWithEth(1, { value: 1n });
      expect(await pass.tokenURI(2)).to.equal("ipfs://final/2");
    });

    it("only the owner can point or freeze the metadata", async () => {
      const { pass, outsider } = await deploy();
      await expect(pass.connect(outsider).setBaseURI("ipfs://rug/")).to.be.revertedWithCustomError(pass, "OwnableUnauthorizedAccount");
      await expect(pass.connect(outsider).setContractURI("ipfs://rug.json")).to.be.revertedWithCustomError(pass, "OwnableUnauthorizedAccount");
      await expect(pass.connect(outsider).freezeMetadata()).to.be.revertedWithCustomError(pass, "OwnableUnauthorizedAccount");
    });

    it("the owner cannot mint free Passes, move anyone's NFT, or pause transfers", async () => {
      const { pass } = await deploy();
      const fns = pass.interface.fragments
        .filter((f) => f.type === "function" && f.stateMutability !== "view" && f.stateMutability !== "pure")
        .map((f) => f.name);
      // Anything mutating beyond this list is a new trust assumption that needs its own review.
      expect(new Set(fns)).to.deep.equal(
        new Set([
          "mintWithEth",
          "mintWithFletcher",
          "setPrices",
          "withdrawETH",
          "withdrawERC20",
          "setBaseURI",
          "setContractURI",
          "setRoyalty",
          "freezeMetadata",
          "approve",
          "setApprovalForAll",
          "transferFrom",
          "safeTransferFrom",
          "renounceOwnership",
          "transferOwnership",
        ]),
      );
    });
  });

  // ============================ indexers: OpenSea + the giveaway snapshot ============================
  describe("indexing", function () {
    it("advertises ERC-721, ERC-721Metadata and ERC-2981 — what a marketplace checks first", async () => {
      const { pass } = await deploy();
      expect(await pass.supportsInterface("0x80ac58cd")).to.equal(true); // ERC721
      expect(await pass.supportsInterface("0x5b5e139f")).to.equal(true); // ERC721Metadata
      expect(await pass.supportsInterface("0x2a55205a")).to.equal(true); // ERC2981
      expect(await pass.supportsInterface("0xffffffff")).to.equal(false);
    });

    it("emits one ordinary Transfer per token, which the holder snapshot replays", async () => {
      const { pass, alice, bob } = await deploy();
      const rc = await (await pass.connect(alice).mintWithFletcher(2, MAXP)).wait();
      // ERC-20 and ERC-721 share topic0 for Transfer, and a $FLETCHER mint carries the payment
      // transfer too — so the snapshot replay MUST filter by contract address, never by topic
      // alone. Filtering the same way here keeps the test honest about that.
      const passAddr = (await pass.getAddress()).toLowerCase();
      const transfers = rc.logs.filter(
        (l) => l.address.toLowerCase() === passAddr && l.topics[0] === ethers.id("Transfer(address,address,uint256)"),
      );
      expect(transfers.length).to.equal(2);
      for (const l of transfers) expect(l.topics.length).to.equal(4); // id is indexed, not packed in data
      expect(Number(BigInt(transfers[0].topics[3]))).to.equal(1);

      // a secondary sale moves the ticket with the NFT, no transfer hook in the way
      await pass.connect(alice).transferFrom(alice.address, bob.address, 1);
      expect(await pass.ownerOf(1)).to.equal(bob.address);
      expect(await pass.balanceOf(alice.address)).to.equal(1n);
    });
  });
});
