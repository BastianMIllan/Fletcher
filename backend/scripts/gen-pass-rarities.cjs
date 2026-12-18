// FLETCHER PASS rarity commitment — generates the SECRET rarity manifest and prints the
// public provenance hash (additive — touches nothing else in the stack).
//
//   Generate:            node scripts/gen-pass-rarities.cjs
//   Regenerate (danger): FORCE=1 node scripts/gen-pass-rarities.cjs
//
// The scheme: 2222 tier labels (1555 common / 500 uncommon / 167 mythic) are shuffled
// with CSPRNG randomness and written to secrets/pass-rarities.json alongside a random
// 32-byte salt. The public commitment, published BEFORE mint, is
//   keccak256(toUtf8Bytes(salt + "|" + byId.join(",")))
// At reveal, gen-pass-metadata.cjs emits per-token metadata from this file and republishes
// the full manifest so anyone can recompute the hash. Nobody — including us — can bias
// which token id gets which rarity after the hash is public.
//
// The manifest is SECRET until reveal (salt + assignments = the whole game). secrets/ is
// gitignored; never commit it, never paste it anywhere public.

const fs = require("fs");
const path = require("path");
const { randomBytes, randomInt } = require("node:crypto");
const { keccak256, toUtf8Bytes } = require("ethers");

const TOTAL = 2222;
const TIERS = {
  common:   { tickets: 1, count: 1555 },
  uncommon: { tickets: 2, count: 500 },
  mythic:   { tickets: 3, count: 167 },
};

const OUT = path.join(__dirname, "..", "secrets", "pass-rarities.json");

const provenanceHash = (m) => keccak256(toUtf8Bytes(m.salt + "|" + m.byId.join(",")));

function main() {
  // Once the provenance hash is public, this file IS the commitment — regenerating it
  // produces a manifest that can never match the published hash. Refuse to clobber.
  if (fs.existsSync(OUT) && process.env.FORCE !== "1") {
    console.error("\n  *** REFUSING TO OVERWRITE ***");
    console.error(`  ${OUT} already exists.`);
    console.error("  Its provenance hash may already be PUBLIC — regenerating would produce a");
    console.error("  manifest that can NEVER match the published commitment, breaking the reveal");
    console.error("  forever. If you are absolutely sure the old hash was never published:");
    console.error("      FORCE=1 node scripts/gen-pass-rarities.cjs\n");
    process.exit(1);
  }

  const counts = Object.values(TIERS).reduce((s, t) => s + t.count, 0);
  if (counts !== TOTAL) throw new Error(`tier counts sum to ${counts}, expected ${TOTAL}`);

  // Build then Fisher-Yates shuffle. randomInt is CSPRNG-backed and unbiased (rejection
  // sampling internally) — Math.random would leak the assignment to anyone who can model
  // the PRNG state, which defeats the entire commitment.
  const byId = [];
  for (const [tier, { count }] of Object.entries(TIERS)) for (let i = 0; i < count; i++) byId.push(tier);
  for (let i = byId.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [byId[i], byId[j]] = [byId[j], byId[i]];
  }

  const manifest = {
    version: 1,
    collection: "fletcher-pass",
    total: TOTAL,
    salt: "0x" + randomBytes(32).toString("hex"),
    tiers: TIERS,
    byId, // index i is token id i+1
  };

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(manifest, null, 2) + "\n");

  // Verify what actually landed on disk, not the in-memory object.
  const back = JSON.parse(fs.readFileSync(OUT, "utf8"));
  if (back.byId.length !== TOTAL) throw new Error(`byId length ${back.byId.length}, expected ${TOTAL}`);
  const tally = {};
  for (const t of back.byId) tally[t] = (tally[t] || 0) + 1;
  for (const [tier, { count }] of Object.entries(back.tiers)) {
    if ((tally[tier] || 0) !== count) throw new Error(`tier "${tier}": ${tally[tier] || 0} in byId, meta says ${count}`);
  }
  const hash = provenanceHash(back);
  if (hash !== provenanceHash(manifest)) throw new Error("hash mismatch between memory and disk — do not publish");

  const log = (k, v) => console.log(`  ${k.padEnd(22)} ${v}`);
  console.log("\nFLETCHER PASS rarity manifest generated + verified\n");
  log("file", OUT);
  for (const [tier, { count, tickets }] of Object.entries(back.tiers)) log(tier, `${count} (${tickets} ticket${tickets > 1 ? "s" : ""})`);
  log("total", String(back.total));
  log("PROVENANCE HASH", hash);
  console.log("\n  Publish the PROVENANCE HASH before mint. Keep the manifest SECRET until reveal.");
  console.log("\n  *** BACK THIS FILE UP NOW — offline, at least twice. ***");
  console.log("  If it is lost before reveal, the public commitment can NEVER be honored:");
  console.log("  the salt is unrecoverable and no regenerated manifest will match the hash.\n");
}

main();
