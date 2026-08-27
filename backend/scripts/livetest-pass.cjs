// FLETCHPALS — LIVE TEST on a burn wallet. Deploys a throwaway FLETCHPALS to Robinhood Chain
// mainnet, mints one on each lane with real money, checks everything a marketplace and the
// giveaway snapshot will read, then sweeps the money back to the burn wallet.
//
//   npx hardhat run scripts/livetest-pass.cjs --network robinhood
//
// WHAT IT COSTS: only gas (~0.0001 ETH at the current ~0.034 gwei). The 0.004 ETH and the
// 45,000 $FLETCHER paid into the contract come straight back in the sweep at the end, because
// the burn wallet is the owner. Nothing here is the real launch contract — this instance is
// disposable and should never be linked from the site.
//
// FUND THE BURN WALLET FIRST: ~0.01 ETH + the $FLETCHER price of one Pass (45,000 by default).
//
// Env (optional):
//   ETH_PRICE / FLETCHER_PRICE — override the prices under test (defaults: the real ones)
//   ALLOW_RICH_WALLET=1        — bypass the guard that refuses to run from a wallet holding
//                                more than 0.05 ETH (that guard exists so this never runs
//                                by accident with the real treasury key)

const { ethers, network } = require("hardhat");

const FLETCHER = "0x5f18b02B8320Ef1C5B7d7a5A8BAd482a767f4716";
const BASE_URI = "https://meta.fletcher.cards/pass/";
const CONTRACT_URI = "https://meta.fletcher.cards/pass/collection.json";
const EXPLORER = "https://robinhoodchain.blockscout.com";
const RICH_WALLET_LIMIT = ethers.parseEther("0.05");

const ERC20 = [
  "function balanceOf(address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function allowance(address,address) view returns (uint256)",
  "function symbol() view returns (string)",
];

const eth = (v) => ethers.formatEther(v);
const tok = (v) => Number(ethers.formatEther(v)).toLocaleString("en-US");

async function main() {
  if (network.name !== "robinhood") throw new Error(`this is the LIVE test — run it with --network robinhood (got "${network.name}")`);
  const [signer] = await ethers.getSigners();
  if (!signer) throw new Error("no signer — set ROBINHOOD_PRIVATE_KEY in .env (never commit that file)");

  const ethPrice = ethers.parseEther(process.env.ETH_PRICE || "0.004");
  const fletPrice = ethers.parseEther(process.env.FLETCHER_PRICE || "45000");

  const fletcher = new ethers.Contract(FLETCHER, ERC20, signer);
  const ethStart = await ethers.provider.getBalance(signer.address);
  const tokStart = await fletcher.balanceOf(signer.address);
  const gasPrice = (await ethers.provider.getFeeData()).gasPrice ?? 0n;

  console.log(`\n  BURN WALLET            ${signer.address}`);
  console.log(`  balance                ${eth(ethStart)} ETH + ${tok(tokStart)} $FLETCHER`);
  console.log(`  gas price              ${ethers.formatUnits(gasPrice, "gwei")} gwei`);
  console.log(`  under test             ${eth(ethPrice)} ETH / ${tok(fletPrice)} $FLETCHER per Pass\n`);

  // Guard: this script spends real money from whatever key is loaded. A fat balance almost
  // certainly means the wrong key is in .env — stop before it deploys anything.
  if (ethStart > RICH_WALLET_LIMIT && process.env.ALLOW_RICH_WALLET !== "1") {
    throw new Error(
      `this wallet holds ${eth(ethStart)} ETH — more than the ${eth(RICH_WALLET_LIMIT)} a burn wallet should. ` +
        `If this really is the throwaway, re-run with ALLOW_RICH_WALLET=1.`,
    );
  }
  if (ethStart < ethPrice + ethers.parseEther("0.001")) throw new Error(`fund the burn wallet: needs at least ${eth(ethPrice + ethers.parseEther("0.001"))} ETH`);
  if (tokStart < fletPrice) throw new Error(`fund the burn wallet: needs ${tok(fletPrice)} $FLETCHER, has ${tok(tokStart)}`);

  const fail = [];
  const check = (cond, msg) => {
    if (!cond) fail.push(msg);
    console.log(`    ${cond ? "ok  " : "FAIL"}  ${msg}`);
  };

  // ---- 1. deploy ----
  const Pass = await ethers.getContractFactory("Fletchpals");
  const pass = await Pass.deploy(signer.address, FLETCHER, ethPrice, fletPrice, BASE_URI, CONTRACT_URI);
  await pass.waitForDeployment();
  const passAddr = await pass.getAddress();
  const deployRc = await ethers.provider.getTransactionReceipt(pass.deploymentTransaction().hash);
  console.log(`  1. deployed            ${passAddr}`);
  console.log(`     ${EXPLORER}/address/${passAddr}`);
  console.log(`     gas ${deployRc.gasUsed} (${eth(deployRc.gasUsed * deployRc.gasPrice)} ETH)\n`);

  // ---- 2. mint one on the $FLETCHER lane ----
  if ((await fletcher.allowance(signer.address, passAddr)) < fletPrice) {
    const ap = await (await fletcher.approve(passAddr, ethers.MaxUint256)).wait();
    console.log(`  2. approve             gas ${ap.gasUsed}`);
  }
  const mf = await (await pass.mintWithFletcher(1, fletPrice)).wait();
  console.log(`     mintWithFletcher(1)  gas ${mf.gasUsed}  tx ${mf.hash}`);
  check((await fletcher.balanceOf(passAddr)) === fletPrice, `contract received exactly ${tok(fletPrice)} $FLETCHER (no transfer fee)`);
  check((await pass.ownerOf(1)) === signer.address, "token #1 landed in the burn wallet");

  // ---- 3. mint one on the ETH lane, deliberately overpaid so the refund runs ----
  const overpay = ethPrice + ethers.parseEther("0.0005");
  const me = await (await pass.mintWithEth(1, { value: overpay })).wait();
  console.log(`\n  3. mintWithEth(1)      gas ${me.gasUsed}  tx ${me.hash}  (sent ${eth(overpay)}, price ${eth(ethPrice)})`);
  check((await ethers.provider.getBalance(passAddr)) === ethPrice, "contract kept only the price — overpayment refunded");
  check((await pass.ownerOf(2)) === signer.address, "token #2 landed in the burn wallet");
  check((await pass.totalSupply()) === 2n, "both lanes share one id run (totalSupply == 2)");

  // ---- 4. what an indexer / marketplace will read ----
  console.log("");
  check((await pass.tokenURI(1)) === BASE_URI + "1", `tokenURI(1) = ${await pass.tokenURI(1)}`);
  check((await pass.contractURI()) === CONTRACT_URI, "contractURI is set for the collection card");
  check((await pass.supportsInterface("0x80ac58cd")) === true, "advertises ERC-721");
  check((await pass.supportsInterface("0x2a55205a")) === true, "advertises ERC-2981 royalties");
  const [rcv, amt] = await pass.royaltyInfo(1, ethers.parseEther("1"));
  check(rcv === signer.address && amt === ethers.parseEther("0.05"), "royalty reads 5% to the owner");

  // ---- 5. prove the metadata can still move mid-mint, then put it back ----
  await (await pass.setBaseURI("ipfs://livetest/")).wait();
  check((await pass.tokenURI(1)) === "ipfs://livetest/1", "setBaseURI works with the mint already open");
  await (await pass.setBaseURI(BASE_URI)).wait();
  check((await pass.tokenURI(1)) === BASE_URI + "1", "and back again — nothing is frozen until freezeMetadata()");

  // ---- 6. sweep the money home ----
  console.log("");
  await (await pass.withdrawETH(signer.address)).wait();
  await (await pass.withdrawERC20(FLETCHER, signer.address)).wait();
  check((await ethers.provider.getBalance(passAddr)) === 0n, "ETH swept back to the burn wallet");
  check((await fletcher.balanceOf(passAddr)) === 0n, "$FLETCHER swept back to the burn wallet");

  // ---- accounting ----
  const ethEnd = await ethers.provider.getBalance(signer.address);
  const tokEnd = await fletcher.balanceOf(signer.address);
  console.log(`\n  net ETH cost           ${eth(ethStart - ethEnd)} ETH   (all gas — the 0.004 came back)`);
  console.log(`  net $FLETCHER cost     ${tok(tokStart - tokEnd)} $FLETCHER   (should be 0)`);
  console.log(`\n  verify this instance:  npx hardhat verify --network robinhood ${passAddr} ${signer.address} ${FLETCHER} ${ethPrice} ${fletPrice} "${BASE_URI}" "${CONTRACT_URI}"`);
  console.log(`  see it on OpenSea:     https://opensea.io/assets/robinhood/${passAddr}/1`);

  console.log("");
  if (fail.length) {
    console.error("LIVE TEST FAILED:");
    for (const f of fail) console.error("  - " + f);
    process.exit(1);
  }
  console.log("LIVE TEST PASSED — throwaway instance, both lanes minted, money returned.\n");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
