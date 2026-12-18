// Recovery + sell-direction validation: bridge treasury USDC Solana -> Base.
// Uses the same liveBridge the SELL payout uses (solana burn -> Circle attest -> EVM mint).
//   USDC=42 node scripts/bridge-back.cjs
try { require("dotenv").config(); } catch {}
const { JsonRpcProvider, Wallet } = require("ethers");
const { Connection, Keypair } = require("@solana/web3.js");
const { liveBridge } = require("../dist/adapters/bridge.live.js");
const { solanaCctp } = require("../dist/adapters/cctp.solana.js");

function solKp(s) { const t = (s || "").trim(); const b = t.startsWith("[") ? Uint8Array.from(JSON.parse(t)) : require("bs58").decode(t); return Keypair.fromSecretKey(b); }
const ts = () => new Date().toISOString().slice(11, 19);

(async () => {
  const amount = BigInt(Math.round(Number(process.env.USDC || "42") * 1e6));
  const provider = new JsonRpcProvider(process.env.ROBINHOOD_RPC);
  const signer = new Wallet(process.env.ROBINHOOD_PRIVATE_KEY, provider);
  const connection = new Connection(process.env.SOLANA_RPC, "confirmed");
  const treasury = solKp(process.env.SOLANA_TREASURY_SECRET);
  const evmAddr = await signer.getAddress();
  const solana = solanaCctp({ connection, treasury, feeRecipientUsdcAta: process.env.CCTP_FEE_RECIPIENT_ATA });
  const bridge = liveBridge({ evm: { signer }, evmRecipient: evmAddr, solana, log: (m) => console.log(`[${ts()}]`, m) });

  console.log(`Bridging $${Number(amount) / 1e6} SOLANA -> BASE (recipient ${evmAddr})`);
  console.log("solana burn -> Circle attest -> Base mint. Finalized-tier (no fee), ~1-3 min...\n");
  const r = await bridge.bridge({ from: "solana", to: "base", amount, idemKey: `recover-${Number(amount)}` });
  console.log("\nburn ref:", r.ref);
  const { Contract } = require("ethers");
  const usdc = new Contract("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", ["function balanceOf(address) view returns (uint256)"], provider);
  console.log("Base wallet USDC now:", (Number(await usdc.balanceOf(evmAddr)) / 1e6).toFixed(6));
  console.log("\n✅✅ SOLANA->BASE DIRECTION PROVEN (the sell-payout leg) — money home.");
})().catch((e) => { console.error("\n❌ bridge-back failed:", (e.message || String(e)).slice(0, 400)); console.error("(a Solana revert is ATOMIC — funds stay in the treasury ATA, nothing lost)"); process.exit(1); });
