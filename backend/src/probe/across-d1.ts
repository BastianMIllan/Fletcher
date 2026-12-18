// D1 mainnet validation — the ONE thing only mainnet can prove: the hand-built Across
// Solana deposit instruction + fill polling actually move real money both ways.
//
// Reuses the REAL adapters (across.live + across.solana), so a green run here means the
// production bridge path works. Sends ~$1, then bridges ~$0.9 back.
//
//   npm run build && node dist/probe/across-d1.js
//
// Requires .env: ROBINHOOD_RPC (Robinhood), ROBINHOOD_PRIVATE_KEY, SOLANA_RPC, SOLANA_TREASURY_SECRET,
// ACROSS_ROUTE_ENABLED=1, and the treasury funded with ~$2 USDG on Robinhood + gas (ETH/SOL).

import { Wallet, JsonRpcProvider } from "ethers";
import { Connection, Keypair } from "@solana/web3.js";
import { acrossBridge, memBridgeStore } from "../adapters/across.live";
import { acrossSolana } from "../adapters/across.solana";

function solSecret(s: string): Uint8Array {
  const t = s.trim();
  if (t.startsWith("[")) return Uint8Array.from(JSON.parse(t));
  // base58 fallback (bs58 is a transitive dep)
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require("bs58").decode(t);
}

async function main() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  try { require("dotenv").config(); } catch { /* env already exported */ }
  const env = process.env;
  const need = (k: string) => { const v = env[k]; if (!v) throw new Error(`missing env ${k}`); return v; };

  const provider = new JsonRpcProvider(need("ROBINHOOD_RPC"));
  const signer = new Wallet(need("ROBINHOOD_PRIVATE_KEY"), provider);
  const treasuryRobinhood = await signer.getAddress();
  const connection = new Connection(need("SOLANA_RPC"), "confirmed");
  const treasury = Keypair.fromSecretKey(solSecret(need("SOLANA_TREASURY_SECRET")));

  const log = (m: string) => console.log(`  ${m}`);
  const bridge = acrossBridge({
    evm: { signer },
    evmRecipient: treasuryRobinhood,
    solana: acrossSolana({ connection, treasury, log }),
    store: memBridgeStore(), // test — don't pollute the durable store
    log,
  });

  console.log(`\n══════ Across D1 round-trip (mainnet, ~$1) ══════`);
  console.log(`  Robinhood treasury: ${treasuryRobinhood}`);
  console.log(`  Solana treasury:    ${treasury.publicKey.toBase58()}`);
  console.log(`  route enabled:      ${env.ACROSS_ROUTE_ENABLED === "1"}\n`);

  const ts = Math.floor(process.uptime() * 1000); // no Date.now — deterministic-ish idem tag
  console.log("── Leg 1: Robinhood USDG -> Solana USDC (~$1) ──");
  const r1 = await bridge.fundRip({ amount: 1_000_000n, idemKey: `d1-fund-${ts}` });
  console.log(`  ✅ filled on Solana: deposit=${r1.burnRef} fill=${r1.mintRef}\n`);

  console.log("── Leg 2: Solana USDC -> Robinhood USDG (~$0.9) ──");
  const r2 = await bridge.bridge({ from: "solana", to: "base", amount: 900_000n, idemKey: `d1-back-${ts}` });
  console.log(`  ✅ filled on Robinhood: ref=${r2.ref}\n`);

  console.log("══════ D1 PASSED — the Across bridge works both directions. Safe for real rips. ══════\n");
}

main().catch((e) => { console.error("\nD1 FAILED:", e instanceof Error ? e.message : e); process.exit(1); });
