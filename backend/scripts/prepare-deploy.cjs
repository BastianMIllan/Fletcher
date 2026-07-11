// STEP 1 of deploy: materialize the treasury keypair from .env into deploy-backups/
// (gitignored) so (a) the Solana CLI can sign with it and (b) you have an offline-copyable
// backup. Prints the public address only — never the secret.
const fs = require("node:fs");
const path = require("node:path");
const { Keypair } = require("@solana/web3.js");

function loadEnv(p) {
  const env = {};
  for (const line of fs.readFileSync(p, "utf8").split(/\r?\n/)) {
    if (line.trim().startsWith("#")) continue;
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (m) env[m[1]] = m[2].replace(/\s+#.*$/, "").trim();
  }
  return env;
}
function decode(secret) {
  const s = (secret || "").trim();
  if (!s) throw new Error("SOLANA_TREASURY_SECRET is empty");
  const bytes = s.startsWith("[") ? Uint8Array.from(JSON.parse(s)) : require("bs58").decode(s);
  if (bytes.length !== 64) throw new Error(`secret decodes to ${bytes.length} bytes, expected 64`);
  return bytes;
}

const env = loadEnv(path.join(__dirname, "..", ".env"));
const bytes = decode(env.SOLANA_TREASURY_SECRET);
const kp = Keypair.fromSecretKey(bytes);
const backupDir = path.join(__dirname, "..", "..", "deploy-backups");
fs.mkdirSync(backupDir, { recursive: true });
const tPath = path.join(backupDir, "treasury-keypair.json");
fs.writeFileSync(tPath, JSON.stringify(Array.from(bytes)));

console.log("✅ treasury keypair materialized + backed up");
console.log("   address:", kp.publicKey.toBase58());
console.log("   backup :", tPath);
