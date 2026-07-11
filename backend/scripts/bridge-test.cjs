// $1 D1 bridge test: burn $1 USDC on Base -> Circle attestation -> SIMULATE the Solana receive
// (caught with $0 if wrong) -> mint on Solana. Proves the receive leg before any real rip.
//   TEST_USDC=1 node scripts/bridge-test.cjs
try { require("dotenv").config(); } catch {}
process.env.CCTP_RECEIVE_ENABLED = "1"; // enable the receive leg for THIS test (prod .env stays 0)

const { JsonRpcProvider, Wallet } = require("ethers");
const { Connection, Keypair } = require("@solana/web3.js");
const { liveBridge } = require("../dist/adapters/bridge.live.js");
const { solanaCctp } = require("../dist/adapters/cctp.solana.js");

function solKp(s) {
  const t = (s || "").trim();
  const b = t.startsWith("[") ? Uint8Array.from(JSON.parse(t)) : require("bs58").decode(t);
  return Keypair.fromSecretKey(b);
}
const ts = () => new Date().toISOString().slice(11, 19);

(async () => {
  const amount = BigInt(Math.round(Number(process.env.TEST_USDC || "1") * 1e6));
  const provider = new JsonRpcProvider(process.env.ROBINHOOD_RPC);
  const signer = new Wallet(process.env.ROBINHOOD_PRIVATE_KEY, provider);
  const connection = new Connection(process.env.SOLANA_RPC, "confirmed");
  const treasury = solKp(process.env.SOLANA_TREASURY_SECRET);
  const solana = solanaCctp({ connection, treasury, feeRecipientUsdcAta: process.env.CCTP_FEE_RECIPIENT_ATA });
  const evmAddr = await signer.getAddress();
  const bridge = liveBridge({ evm: { signer }, evmRecipient: evmAddr, solana, log: (m) => console.log(`[${ts()}]`, m) });

  console.log("Base treasury:    ", evmAddr);
  console.log("Solana USDC ATA:  ", solana.recipientTokenAccount());
  console.log("fee_recipient ATA:", process.env.CCTP_FEE_RECIPIENT_ATA);
  console.log("canReceive():     ", solana.canReceive());
  // RECOVERY MODE: a burn already happened — skip the burn, just attest + receive it.
  if (process.env.BURN_TX) {
    const { attest, DOMAIN } = require("../dist/adapters/cctp.js");
    console.log(`Recovering existing burn ${process.env.BURN_TX}\n  fetching Circle attestation (may take a moment)...`);
    const att = await attest(DOMAIN.base, process.env.BURN_TX);
    console.log("  got attestation. simulating + sending receive...");
    const mintRef = await solana.receive(att);
    console.log("\nmintRef:", mintRef);
    if (mintRef && mintRef !== "ALREADY_MINTED") console.log(`\n✅✅✅ MINTED on Solana! mint=${mintRef}\n   THE RECEIVE LEG WORKS.`);
    else if (mintRef === "ALREADY_MINTED") console.log("\n✅ already minted (benign).");
    return;
  }

  console.log(`\nBridging $${Number(amount) / 1e6} Base -> Solana (FAST). Burn -> attest (~30s) -> SIMULATE receive -> mint...\n`);

  const r = await bridge.fundRip({ amount, idemKey: `d1-${amount}` });
  console.log("\nRESULT:", JSON.stringify(r, null, 2));
  if (r.available && r.mintRef && r.mintRef !== "ALREADY_MINTED") {
    console.log(`\n✅✅✅ $${Number(amount) / 1e6} BRIDGED + MINTED ON SOLANA`);
    console.log(`   burn(Base): ${r.burnRef}`);
    console.log(`   mint(Sol):  ${r.mintRef}`);
    console.log(`   THE RECEIVE LEG WORKS — safe to set CCTP_RECEIVE_ENABLED=1 for real rips.`);
  } else if (r.mintRef === "ALREADY_MINTED") {
    console.log(`\n✅ funds already minted to our ATA (a relayer beat us — benign). Receive leg OK.`);
  }
})().catch((e) => {
  console.error("\n❌ TEST FAILED:", e.message || e);
  console.error("\n(If a burn already happened, its $1 is RECOVERABLE: the attestation is reusable —");
  console.error(" we fix the receive + re-run. Grab the burn tx hash from the [bridge] log above.)");
  process.exit(1);
});
