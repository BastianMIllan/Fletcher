// Devnet probe — proves a REAL Collector Crypt pull end-to-end with $0.
//
// Prereqs (one-time):
//   1) Create a throwaway devnet keypair:  solana-keygen new -o player.json
//   2) Fund it with devnet SOL (fees):     solana airdrop 1 <PUBKEY> --url devnet
//   3) Fund it with dev-USDC (pack cost):  https://spl-token-faucet.com/?token-name=USDC-Dev
//   4) Get a devnet x-api-key from CC (Discord support ticket).
//
// Run:
//   CC_API_KEY=...  PLAYER_SECRET="$(cat player.json)"  npm run probe:cc
//   (PowerShell:  $env:CC_API_KEY="..."; $env:PLAYER_SECRET=(Get-Content player.json -Raw); npm run probe:cc)

import { LocalKeypairSigner } from "../adapters/signer";
import { liveCc } from "../adapters/cc.live";

function need(key: string): string {
  const v = process.env[key];
  if (!v) throw new Error(`missing env ${key} (see comment at top of this file)`);
  return v;
}

function loadSecret(): Uint8Array {
  const raw = need("PLAYER_SECRET").trim();
  if (!raw.startsWith("[")) throw new Error("PLAYER_SECRET must be the JSON byte array from solana-keygen (player.json)");
  return Uint8Array.from(JSON.parse(raw) as number[]);
}

async function main(): Promise<void> {
  const apiKey = process.env.CC_API_KEY; // optional — access is keyless; only for rev-share
  const signer = new LocalKeypairSigner(loadSecret());
  const vault = process.env.VAULT_ADDRESS ?? signer.address;
  const packType = process.env.PACK_TYPE ?? "pokemon_50";

  console.log(`player (treasury): ${signer.address}`);
  console.log(`vault  (altPlayer): ${vault}`);
  console.log(`buying "${packType}" on devnet...\n`);

  const cc = liveCc({ apiKey, network: "devnet", player: signer });
  const card = await cc.buyAndOpen({ machineSlug: packType, altRecipient: vault, idemKey: "probe-1" });

  console.log("PULLED:");
  console.log(`  name:   ${card.name}`);
  console.log(`  rarity: ${card.rarity}`);
  console.log(`  mint:   ${card.mint}`);
  console.log("\nReal devnet pull succeeded — CC buy flow confirmed.");
}

main().catch((e: unknown) => {
  console.error("\nPROBE FAILED:", e instanceof Error ? e.message : e);
  process.exit(1);
});
