// FLETCHPALS — reprice one or both mint lanes.
//
//   PASS=0x... FLETCHER_PRICE=35000 npx hardhat run scripts/set-price-pass.cjs --network robinhood
//   PASS=0x... ETH_PRICE=0.005 FLETCHER_PRICE=35000 ... --network robinhood
//   PASS=0x... DRY_RUN=1 ...                          (print the plan, send nothing)
//
// Env:
//   PASS            — the Fletchpals contract (required)
//   ETH_PRICE       — new per-Pal price in ETH. OMITTED = keep whatever is on chain.
//   FLETCHER_PRICE  — new per-Pal price in whole $FLETCHER. OMITTED = keep what is on chain.
//   ALLOW_ZERO=1    — required to actually set a lane to 0, which CLOSES that lane.
//   DRY_RUN=1       — show the change and exit.
//
// WHY BOTH VALUES ARE READ FROM CHAIN FIRST: setPrices takes both lanes in one call, so a script
// that defaulted a missing env var to 0 would silently close the lane you did not mention. Each
// omitted price is re-sent as its current on-chain value instead, and setting one to 0 needs
// ALLOW_ZERO — closing the mint should be a decision, never a typo.
//
// Repricing never touches anyone who already minted, and mintWithFletcher's maxUnitPrice ceiling
// means an in-flight mint quoted at the old price reverts rather than paying the new one.

const { ethers, network } = require("hardhat");

const EXPLORER = "https://robinhoodchain.blockscout.com";
const ABI = [
  "function owner() view returns (address)",
  "function totalSupply() view returns (uint256)",
  "function ethPrice() view returns (uint256)",
  "function fletcherPrice() view returns (uint256)",
  "function setPrices(uint256 ethPrice_, uint256 fletcherPrice_)",
];

const eth = (v) => ethers.formatEther(v);
const tok = (v) => Number(ethers.formatEther(v)).toLocaleString("en-US");

async function main() {
  const passAddr = ethers.getAddress(process.env.PASS || "");
  const [signer] = await ethers.getSigners();
  if (!signer) throw new Error("no signer — set ROBINHOOD_PRIVATE_KEY in .env (never commit that file)");

  const pass = new ethers.Contract(passAddr, ABI, signer);
  const owner = await pass.owner();
  const curEth = await pass.ethPrice();
  const curTok = await pass.fletcherPrice();

  // Omitted => keep the current value. Never default to 0.
  const newEth = process.env.ETH_PRICE === undefined ? curEth : ethers.parseEther(process.env.ETH_PRICE);
  const newTok = process.env.FLETCHER_PRICE === undefined ? curTok : ethers.parseEther(process.env.FLETCHER_PRICE);

  const arrow = (a, b, fmt) => `${fmt(a)}${a === b ? "   (sem mudança)" : "   ->   " + fmt(b)}`;
  console.log(`\n  network                ${network.name}`);
  console.log(`  contract               ${passAddr}`);
  console.log(`  minted                 ${await pass.totalSupply()} / 2222`);
  console.log(`  owner                  ${owner}`);
  console.log(`\n  ETH lane               ${arrow(curEth, newEth, (v) => (v === 0n ? "CLOSED" : eth(v) + " ETH"))}`);
  console.log(`  $FLETCHER lane         ${arrow(curTok, newTok, (v) => (v === 0n ? "CLOSED" : tok(v) + " $FLETCHER"))}`);

  if (owner.toLowerCase() !== signer.address.toLowerCase()) throw new Error("the loaded key is not the owner — setPrices would revert");
  if ((newEth === 0n || newTok === 0n) && process.env.ALLOW_ZERO !== "1") {
    throw new Error("a price of 0 CLOSES that lane — re-run with ALLOW_ZERO=1 if that is what you mean");
  }
  if (newEth === curEth && newTok === curTok) {
    console.log("\n  nothing to change.\n");
    return;
  }
  if (process.env.DRY_RUN === "1") {
    console.log("\n  DRY_RUN=1 — nothing sent.\n");
    return;
  }

  const rc = await (await pass.setPrices(newEth, newTok)).wait();
  console.log(`\n  setPrices              tx ${rc.hash}`);

  // Read back: a mined transaction proves only that it did not revert.
  const gotEth = await pass.ethPrice();
  const gotTok = await pass.fletcherPrice();
  console.log(`  ETH lane now           ${gotEth === 0n ? "CLOSED" : eth(gotEth) + " ETH"}`);
  console.log(`  $FLETCHER lane now     ${gotTok === 0n ? "CLOSED" : tok(gotTok) + " $FLETCHER"}`);
  console.log(`  ${EXPLORER}/address/${passAddr}`);

  if (gotEth !== newEth || gotTok !== newTok) {
    console.error("\n  *** the chain does not match what was asked for ***\n");
    process.exit(1);
  }
  console.log("\n  PRICES UPDATED — the mint page picks this up within ~15s.\n");
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
