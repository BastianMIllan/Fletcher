// FLETCHPALS — close a deployment's mint permanently-ish: setPrices(0, 0).
//
//   PASS=0x... npx hardhat run scripts/close-pass.cjs --network robinhood
//
// A price of 0 makes that lane's mint revert ("eth mint closed" / "fletcher mint closed"), which
// is the contract's own documented pause switch. Reversible by the owner at any time — this is a
// stop sign, not a demolition.
//
// WHY A RETIRED TEST INSTANCE NEEDS THIS: a deployed Fletchpals is a verified, marketplace-ready
// ERC-721 with a working tokenURI. Draining it does not retire it — it stays discoverable and
// mintable, and every payment lands in a contract only its owner can withdraw from. A stranger
// who finds it pays real money for a collection that was never the real one. Emptying a test
// contract and leaving its mint open is the mistake this script exists to prevent.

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
  const beforeEth = await pass.ethPrice();
  const beforeTok = await pass.fletcherPrice();

  console.log(`\n  network                ${network.name}`);
  console.log(`  contract               ${passAddr}`);
  console.log(`  owner                  ${owner}`);
  console.log(`  minted                 ${await pass.totalSupply()}`);
  console.log(`  ETH lane               ${beforeEth === 0n ? "already closed" : eth(beforeEth) + " ETH"}`);
  console.log(`  $FLETCHER lane         ${beforeTok === 0n ? "already closed" : tok(beforeTok) + " $FLETCHER"}`);

  if (owner.toLowerCase() !== signer.address.toLowerCase()) {
    throw new Error("the loaded key is not the owner — setPrices would revert");
  }
  if (beforeEth === 0n && beforeTok === 0n) {
    console.log("\n  both lanes are already closed — nothing to do.\n");
    return;
  }

  const rc = await (await pass.setPrices(0, 0)).wait();
  console.log(`\n  setPrices(0, 0)        tx ${rc.hash}`);

  // Read it back rather than trusting the receipt: a mined transaction is not proof of the state
  // you wanted, only that it did not revert.
  const afterEth = await pass.ethPrice();
  const afterTok = await pass.fletcherPrice();
  console.log(`  ETH lane now           ${afterEth === 0n ? "CLOSED" : eth(afterEth)}`);
  console.log(`  $FLETCHER lane now     ${afterTok === 0n ? "CLOSED" : tok(afterTok)}`);
  console.log(`  ${EXPLORER}/address/${passAddr}`);

  if (afterEth !== 0n || afterTok !== 0n) {
    console.error("\n  *** a lane is still open — the mint is NOT closed ***\n");
    process.exit(1);
  }
  console.log("\n  MINT CLOSED — nobody can pay into this contract any more.\n");
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
