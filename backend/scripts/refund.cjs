// One-off refund: send USDG from the treasury back to the testers whose rips got stuck at
// fund_rip (no card was ever minted — verified 0 MirrorCard mints, 2026-07-11).
//
// RUN THIS YOURSELF — it moves real funds with your treasury key (ROBINHOOD_PRIVATE_KEY from .env).
//   Dry run (default, moves nothing):   node scripts/refund.cjs
//   Execute the transfers:              node scripts/refund.cjs --send
//
// Change AMOUNT_USDG below if you want a different amount. NOTE: each wallet actually paid
// 25.275 USDG (25 + the bridge buffer). "24" leaves each tester ~1.28 short of their deposit;
// set it to "25.275" for a full make-whole.
require("dotenv").config();
const { JsonRpcProvider, Wallet, Contract, parseUnits, formatUnits } = require("ethers");

const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const TREASURY = "0x6425615B5d011d04F71E353e9Cce6dF61C549760";
const AMOUNT_USDG = process.env.REFUND_USDG || "24"; // per your instruction: 24 each

const RECIPIENTS = [
  "0xf7B456E739cb03632afAA88e4ce1fFeC7fC3E8d3",
  "0x2D5966e7796b19C434637fa149b9AfF61E45B666",
  "0xDa280532F595398F1C47Ef5Fe2450053842B671E",
  "0x061798001FC71Da6e410f8c8e9A6863052Ba63f2",
];

const SEND = process.argv.includes("--send");

(async () => {
  const provider = new JsonRpcProvider(process.env.ROBINHOOD_RPC || "https://rpc.mainnet.chain.robinhood.com");
  const signer = new Wallet(process.env.ROBINHOOD_PRIVATE_KEY, provider);
  if (signer.address.toLowerCase() !== TREASURY.toLowerCase()) {
    throw new Error(`signer ${signer.address} is NOT the treasury ${TREASURY} — aborting (wrong key)`);
  }
  const usdg = new Contract(USDG, [
    "function transfer(address,uint256) returns (bool)",
    "function balanceOf(address) view returns (uint256)",
    "function decimals() view returns (uint8)",
  ], signer);
  const dec = Number(await usdg.decimals());
  const amt = parseUnits(AMOUNT_USDG, dec);
  const total = amt * BigInt(RECIPIENTS.length);
  const bal = await usdg.balanceOf(TREASURY);

  console.log(`\n  Treasury:        ${signer.address}`);
  console.log(`  Treasury USDG:   ${formatUnits(bal, dec)}`);
  console.log(`  Refund each:     ${AMOUNT_USDG} USDG`);
  console.log(`  Recipients:      ${RECIPIENTS.length}`);
  console.log(`  Total to send:   ${formatUnits(total, dec)} USDG\n`);
  if (bal < total) throw new Error(`treasury balance ${formatUnits(bal, dec)} < total ${formatUnits(total, dec)} — aborting`);

  if (!SEND) {
    console.log("  DRY RUN — nothing sent. Would transfer:");
    for (const r of RECIPIENTS) console.log(`    ${AMOUNT_USDG} USDG -> ${r}`);
    console.log("\n  Re-run with  --send  to execute.\n");
    return;
  }

  console.log("  SENDING (do not re-run this, or you will double-pay):\n");
  let nonce = await signer.getNonce("latest");
  for (const r of RECIPIENTS) {
    const tx = await usdg.transfer(r, amt, { nonce: nonce++ });
    const rcpt = await tx.wait();
    console.log(`    ${AMOUNT_USDG} USDG -> ${r}   tx ${rcpt.hash}`);
  }
  console.log(`\n  Done. Remaining treasury: ${formatUnits(await usdg.balanceOf(TREASURY), dec)} USDG\n`);
})().catch((e) => { console.error("  REFUND ERROR:", e.message || e); process.exit(1); });
