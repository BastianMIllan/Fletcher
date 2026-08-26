// FORKED REHEARSAL — deploy FLETCHPALS against the REAL $FLETCHER token on a fork of Robinhood
// Chain mainnet, then run the whole launch through it: mint on both lanes from a real whale
// wallet, reprice, and sweep the money out. Proves the money path works with the actual token
// (no fee-on-transfer surprise, no blacklist, no non-standard return) and gives real gas numbers,
// which unit tests against a mock can never do.
//
//   FORK_RH=1 npx hardhat run scripts/rehearse-pass.cjs
//
// Spends nothing: the fork is local, the whale is impersonated.

const { ethers, network } = require("hardhat");

const FLETCHER = "0x5f18b02B8320Ef1C5B7d7a5A8BAd482a767f4716";
const WHALE = "0x856b0303e51B9cb68737A2e9D5a5260d7BB515c4"; // top EOA holder, ~35.1M $FLETCHER
const BASE_URI = "https://meta.fletcher.cards/pass/";
const CONTRACT_URI = "https://meta.fletcher.cards/pass/collection.json";
const ETH_PRICE = ethers.parseEther("0.004");
const FLET_PRICE = 45_000n * 10n ** 18n;

const ERC20 = [
  "function balanceOf(address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
];

const tok = (v) => (Number(v / 10n ** 15n) / 1000).toLocaleString("en-US");
const eth = (v) => ethers.formatEther(v);

async function main() {
  const [deployer, treasury] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();
  console.log(`\nFork rehearsal on chainId ${net.chainId}, block ${await ethers.provider.getBlockNumber()}\n`);
  if (net.chainId !== 4663n) throw new Error("not forked off Robinhood mainnet — run with FORK_RH=1");
  // Mine one local block: at the fork tip EDR routes "latest" reads back to the remote chain,
  // which it has no hardfork-activation history for. One local block puts latest above the fork.
  await network.provider.send("hardhat_mine", ["0x1"]);

  const fletcher = new ethers.Contract(FLETCHER, ERC20, ethers.provider);
  console.log(`  token                  ${await fletcher.symbol()} (${await fletcher.decimals()} dec) @ ${FLETCHER}`);

  const Pass = await ethers.getContractFactory("Fletchpals");
  const pass = await Pass.deploy(deployer.address, FLETCHER, ETH_PRICE, FLET_PRICE, BASE_URI, CONTRACT_URI);
  await pass.waitForDeployment();
  const passAddr = await pass.getAddress();
  console.log(`  Fletchpals             ${passAddr}`);
  console.log(`  deploy gas             ${(await ethers.provider.getTransactionReceipt(pass.deploymentTransaction().hash)).gasUsed}`);

  // ---- impersonate a real holder ----
  await network.provider.send("hardhat_impersonateAccount", [WHALE]);
  await network.provider.send("hardhat_setBalance", [WHALE, "0x56BC75E2D63100000"]); // 100 ETH for gas
  const whale = await ethers.getSigner(WHALE);

  const fail = [];
  const check = (cond, msg) => { if (!cond) fail.push(msg); };

  // ---- lane 1: $FLETCHER ----
  const whaleBefore = await fletcher.balanceOf(WHALE);
  console.log(`\n  whale balance          ${tok(whaleBefore)} $FLETCHER`);
  await (await fletcher.connect(whale).approve(passAddr, ethers.MaxUint256)).wait();
  let rc = await (await pass.connect(whale).mintWithFletcher(3, FLET_PRICE)).wait();
  console.log(`\n  mintWithFletcher(3)    gas ${rc.gasUsed}`);

  const paid = whaleBefore - (await fletcher.balanceOf(WHALE));
  const held = await fletcher.balanceOf(passAddr);
  console.log(`  whale paid             ${tok(paid)} $FLETCHER   (expected ${tok(FLET_PRICE * 3n)})`);
  console.log(`  contract holds         ${tok(held)} $FLETCHER`);
  check(paid === FLET_PRICE * 3n, `whale paid ${paid}, expected ${FLET_PRICE * 3n}`);
  check(held === FLET_PRICE * 3n, `contract received ${held}, expected ${FLET_PRICE * 3n} — FEE-ON-TRANSFER TOKEN?`);

  // ---- lane 2: ETH, deliberately overpaid so the refund path runs ----
  const ethBefore = await ethers.provider.getBalance(WHALE);
  rc = await (await pass.connect(whale).mintWithEth(2, { value: ethers.parseEther("1") })).wait();
  const spent = ethBefore - (await ethers.provider.getBalance(WHALE));
  const gasCost = rc.gasUsed * rc.gasPrice;
  console.log(`\n  mintWithEth(2)         gas ${rc.gasUsed}`);
  console.log(`  whale out of pocket    ${eth(spent - gasCost)} ETH   (expected ${eth(ETH_PRICE * 2n)}, 1 ETH sent)`);
  console.log(`  contract holds         ${eth(await ethers.provider.getBalance(passAddr))} ETH`);
  check(spent - gasCost === ETH_PRICE * 2n, `ETH lane charged ${spent - gasCost}, expected ${ETH_PRICE * 2n} — refund broken?`);

  // ---- ids from both lanes are one run ----
  check((await pass.totalSupply()) === 5n, "totalSupply != 5 after 3 + 2");
  for (const id of [1n, 2n, 3n, 4n, 5n]) check((await pass.ownerOf(id)) === WHALE, `ownerOf(${id}) != whale`);
  check((await pass.tokenURI(1)) === BASE_URI + "1", "tokenURI(1) wrong");
  check((await pass.supportsInterface("0x2a55205a")) === true, "ERC-2981 not advertised");

  // ---- reprice: the $FLETCHER lane tracks the float, and old quotes stop working ----
  const newFlet = FLET_PRICE * 2n;
  await (await pass.setPrices(ETH_PRICE, newFlet)).wait();
  let repriceBlocked = false;
  try {
    await pass.connect(whale).mintWithFletcher(1, FLET_PRICE); // ceiling from the old UI quote
  } catch {
    repriceBlocked = true;
  }
  console.log(`\n  reprice guard          ${repriceBlocked ? "old quote rejected" : "OLD QUOTE WENT THROUGH"}`);
  check(repriceBlocked, "a stale quote was charged the new, higher price");
  await (await pass.connect(whale).mintWithFletcher(1, newFlet)).wait();

  // ---- sweep everything to the treasury ----
  const tBefore = await ethers.provider.getBalance(treasury.address);
  await (await pass.withdrawETH(treasury.address)).wait();
  await (await pass.withdrawERC20(FLETCHER, treasury.address)).wait();
  const gotEth = (await ethers.provider.getBalance(treasury.address)) - tBefore;
  const gotTok = await fletcher.balanceOf(treasury.address);
  console.log(`\n  swept to treasury      ${eth(gotEth)} ETH + ${tok(gotTok)} $FLETCHER`);
  console.log(`  contract left with     ${eth(await ethers.provider.getBalance(passAddr))} ETH + ${tok(await fletcher.balanceOf(passAddr))} $FLETCHER`);
  check(gotEth === ETH_PRICE * 2n, "ETH sweep came up short");
  check(gotTok === FLET_PRICE * 3n + newFlet, "$FLETCHER sweep came up short");
  check((await ethers.provider.getBalance(passAddr)) === 0n && (await fletcher.balanceOf(passAddr)) === 0n, "contract still holding funds after sweep");

  console.log("");
  if (fail.length) {
    console.error("REHEARSAL FAILED:");
    for (const f of fail) console.error("  - " + f);
    process.exit(1);
  }
  console.log("REHEARSAL PASSED — real $FLETCHER, real chain state, both lanes, reprice guard and sweep clean.\n");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
