// FLETCHPALS — sweep the mint proceeds out of the contract. ETH and $FLETCHER, in that order,
// whole balance each. Only the owner can do this; the script tells you up front if the loaded
// key is not the owner instead of burning gas on a revert.
//
//   PASS=0x... npx hardhat run scripts/sweep-pass.cjs --network robinhood
//
// Env:
//   PASS  — the Fletchpals contract (required)
//   TO    — where the money goes (default: the signer, i.e. straight back to the caller)
//   TOKEN — extra ERC-20 to sweep as well (optional; $FLETCHER is always swept)

const { ethers, network } = require("hardhat");

const FLETCHER = "0x5f18b02B8320Ef1C5B7d7a5A8BAd482a767f4716";
const EXPLORER = "https://robinhoodchain.blockscout.com";

const PASS_ABI = [
  "function owner() view returns (address)",
  "function totalSupply() view returns (uint256)",
  "function withdrawETH(address to)",
  "function withdrawERC20(address token, address to)",
];
const ERC20 = ["function balanceOf(address) view returns (uint256)", "function symbol() view returns (string)"];

const eth = (v) => ethers.formatEther(v);
const tok = (v) => Number(ethers.formatEther(v)).toLocaleString("en-US");

async function main() {
  const passAddr = ethers.getAddress(process.env.PASS || "");
  const [signer] = await ethers.getSigners();
  if (!signer) throw new Error("no signer — set ROBINHOOD_PRIVATE_KEY in .env (never commit that file)");
  const to = ethers.getAddress(process.env.TO || signer.address);

  const pass = new ethers.Contract(passAddr, PASS_ABI, signer);
  const owner = await pass.owner();
  console.log(`\n  contract               ${passAddr}  (${network.name})`);
  console.log(`  minted so far          ${await pass.totalSupply()}`);
  console.log(`  owner                  ${owner}`);
  console.log(`  signer                 ${signer.address}`);
  console.log(`  sweeping to            ${to}\n`);
  if (owner.toLowerCase() !== signer.address.toLowerCase()) {
    throw new Error(`the loaded key is not the owner — withdrawals would revert. Load the owner's key, or transferOwnership first.`);
  }

  // ---- ETH ----
  const ethBal = await ethers.provider.getBalance(passAddr);
  if (ethBal === 0n) {
    console.log("  ETH                    nothing to sweep");
  } else {
    const rc = await (await pass.withdrawETH(to)).wait();
    console.log(`  ETH                    ${eth(ethBal)} swept   tx ${rc.hash}`);
  }

  // ---- $FLETCHER, plus any extra token asked for ----
  const tokens = [FLETCHER, ...(process.env.TOKEN ? [ethers.getAddress(process.env.TOKEN)] : [])];
  for (const t of tokens) {
    const erc = new ethers.Contract(t, ERC20, ethers.provider);
    const bal = await erc.balanceOf(passAddr);
    const sym = await erc.symbol().catch(() => t.slice(0, 8));
    if (bal === 0n) {
      console.log(`  ${sym.padEnd(22)} nothing to sweep`);
      continue;
    }
    const rc = await (await pass.withdrawERC20(t, to)).wait();
    console.log(`  ${sym.padEnd(22)} ${tok(bal)} swept   tx ${rc.hash}`);
  }

  console.log(`\n  contract now holds     ${eth(await ethers.provider.getBalance(passAddr))} ETH`);
  console.log(`  ${EXPLORER}/address/${passAddr}\n`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
