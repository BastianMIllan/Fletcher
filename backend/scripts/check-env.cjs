// Validate wrapper/.env for deploy WITHOUT ever printing a secret. Derives the public
// wallet addresses, checks key formats, pings both RPCs, and reports balances (funding).
//   node scripts/check-env.cjs
const fs = require("node:fs");
const { Wallet, JsonRpcProvider, formatEther, Contract } = require("ethers");
const { Connection, Keypair, PublicKey } = require("@solana/web3.js");

function loadEnv(path) {
  const env = {};
  for (const line of fs.readFileSync(path, "utf8").split(/\r?\n/)) {
    if (line.trim().startsWith("#")) continue;
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (m) env[m[1]] = m[2].replace(/\s+#.*$/, "").trim(); // strip inline comments + whitespace
  }
  return env;
}
const ok = (s) => `  \x1b[32mOK\x1b[0m  ${s}`;
const bad = (s) => `  \x1b[31m!!\x1b[0m  ${s}`;

function solKeypair(secret) {
  const s = secret.trim();
  const bytes = s.startsWith("[") ? Uint8Array.from(JSON.parse(s)) : require("bs58").decode(s);
  if (bytes.length !== 64) throw new Error(`secret decodes to ${bytes.length} bytes, expected 64`);
  return Keypair.fromSecretKey(bytes);
}

async function main() {
  const env = loadEnv(".env");
  let problems = 0;
  console.log("\n══════════ FLETCHER env preflight (no secrets shown) ══════════\n");

  // --- Robinhood key ---
  let baseAddr;
  try {
    const w = new Wallet(env.ROBINHOOD_PRIVATE_KEY || "");
    baseAddr = w.address;
    console.log(ok(`Robinhood wallet (deployer): ${baseAddr}`));
  } catch {
    console.log(bad("ROBINHOOD_PRIVATE_KEY invalid — must be a 0x + 64-hex private key")); problems++;
  }

  // --- Solana key ---
  let solAddr;
  try {
    const kp = solKeypair(env.SOLANA_TREASURY_SECRET || "");
    solAddr = kp.publicKey.toBase58();
    console.log(ok(`Solana wallet (deployer/treasury): ${solAddr}`));
  } catch (e) {
    console.log(bad(`SOLANA_TREASURY_SECRET invalid — ${e.message}`)); problems++;
  }

  // --- treasury ---
  const treasury = env.TREASURY && env.TREASURY.length ? env.TREASURY : baseAddr;
  console.log(ok(`Robinhood treasury: ${treasury || "?"}${env.TREASURY ? "" : " (defaults to deployer)"}`));

  // --- Robinhood RPC + balance ---
  if (baseAddr) {
    try {
      const p = new JsonRpcProvider(env.ROBINHOOD_RPC);
      const net = await p.getNetwork();
      const ethBal = await p.getBalance(baseAddr);
      const eth = Number(formatEther(ethBal));
      console.log(ok(`Robinhood RPC reachable (chainId ${net.chainId})`));
      console.log(`      Robinhood wallet ETH:  ${eth.toFixed(6)} ETH`);
      try {
        const usdg = new Contract(env.USDC, ["function balanceOf(address) view returns (uint256)"], p);
        const u = Number(await usdg.balanceOf(baseAddr)) / 1e6;
        console.log(`      Robinhood wallet USDG: ${u.toFixed(2)} USDG`);
      } catch { /* USDG read optional */ }
      if (Number(net.chainId) !== 4663) { console.log(bad("RPC is NOT Robinhood Chain (chainId should be 4663)")); problems++; }
      if (eth < 0.002) { console.log(bad(`only ${eth.toFixed(6)} ETH — fund ETH on Robinhood for gas (~$10-15)`)); problems++; }
    } catch (e) { console.log(bad(`Robinhood RPC failed: ${String(e.message || e).slice(0, 120)}`)); problems++; }
  }

  // --- Solana RPC + balance ---
  if (solAddr) {
    try {
      const c = new Connection(env.SOLANA_RPC, "confirmed");
      const lamports = await c.getBalance(new PublicKey(solAddr));
      const sol = lamports / 1e9;
      console.log(ok(`Solana RPC reachable`));
      console.log(`      Solana wallet balance: ${sol.toFixed(4)} SOL`);
      if (sol < 0.15) { console.log(bad(`only ${sol.toFixed(4)} SOL — programless has no program deploy; fund ~0.2 SOL (fees + refundable card rent)`)); problems++; }
    } catch (e) { console.log(bad(`Solana RPC failed: ${String(e.message || e).slice(0, 120)}`)); problems++; }
  }

  // --- VAULT_ADDRESS must equal the treasury wallet (programless custody) ---
  if (solAddr) {
    if (!env.VAULT_ADDRESS) console.log(bad("VAULT_ADDRESS not set — set it to the Solana treasury pubkey (card custody)")), problems++;
    else if (env.VAULT_ADDRESS !== solAddr) console.log(bad(`VAULT_ADDRESS ${env.VAULT_ADDRESS} != treasury ${solAddr} — pulls would land where custody can't sign`)), problems++;
    else console.log(ok("VAULT_ADDRESS = treasury wallet (custody OK)"));
  }

  console.log("\n──────────────────────────────────────────────");
  console.log(problems === 0 ? "  \x1b[32mALL GREEN — ready for the backup + deploy.\x1b[0m" : `  \x1b[31m${problems} issue(s) above — fix before deploy.\x1b[0m`);
  console.log("──────────────────────────────────────────────\n");
}
main().catch((e) => { console.error("check failed:", e.message || e); process.exit(1); });
