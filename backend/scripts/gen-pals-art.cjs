// PALS_ART_FILE builder — the SECRET id->art table the worker's reveal-on-mint gate serves from
// (src/pals-art.ts). Needed at LAUNCH, not at sellout: art becomes visible per id the moment
// that id is minted, so this file has to exist before the first mint.
//
//   MANIFEST=... ASSIGNMENTS=... IMAGES_BASE=ipfs://<cid>/ OUT=... node scripts/gen-pals-art.cjs
//
// Env:
//   MANIFEST     — secrets/pass-rarities.json (default). Supplies rarity + tickets per id.
//   ASSIGNMENTS  — assignments.json emitted by gen-pass-metadata.cjs (REQUIRED). Supplies the
//                  id -> "<type>/<rarity>-NNN.jpg" mapping.
//   IMAGES_BASE  — public base URI of the pinned art pool, trailing slash (REQUIRED).
//   OUT          — where to write pals-art.json (REQUIRED).
//
// WHY IT READS assignments.json INSTEAD OF REDOING THE SHUFFLE: the assignment is a salt-seeded
// Fisher-Yates over a canonically ordered pool. Reimplementing that here would create two
// implementations of one secret, and any drift between them would show up as the worker serving
// one image while the sellout reveal serves another for the same token — visible to everyone,
// fixable by nobody. So there is exactly one implementation (gen-pass-metadata.cjs) and this
// script consumes its output.
//
// SECRET. Same class as the manifest: never commit, never serve whole, never paste anywhere.

const fs = require("node:fs");
const path = require("node:path");

const MANIFEST = process.env.MANIFEST || path.join(__dirname, "..", "secrets", "pass-rarities.json");
const ASSIGNMENTS = process.env.ASSIGNMENTS;
const IMAGES_BASE = process.env.IMAGES_BASE;
const OUT = process.env.OUT;
const TOTAL = 2222;

function main() {
  if (!ASSIGNMENTS) throw new Error("ASSIGNMENTS not set — point it at the assignments.json from gen-pass-metadata.cjs");
  if (!IMAGES_BASE || !IMAGES_BASE.endsWith("/")) throw new Error("IMAGES_BASE must be set and end with '/'");
  if (!OUT) throw new Error("OUT not set — where should pals-art.json go?");

  const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
  const assignments = JSON.parse(fs.readFileSync(ASSIGNMENTS, "utf8"));
  if (manifest.byId.length !== TOTAL) throw new Error(`manifest has ${manifest.byId.length} ids, expected ${TOTAL}`);

  const cap = (s) => s[0].toUpperCase() + s.slice(1);
  const byId = {};
  const tally = {};
  for (let id = 1; id <= TOTAL; id++) {
    const tier = manifest.byId[id - 1];
    const rel = assignments[String(id)];
    if (!rel) throw new Error(`assignments.json has no entry for id ${id}`);
    const type = rel.split("/")[0];
    // Cross-check: the file name carries its own rarity, so a manifest/assignment mismatch is
    // caught here rather than surfacing as a wrong-rarity NFT after launch.
    const fileTier = path.basename(rel).split("-")[0];
    if (fileTier !== tier) throw new Error(`id ${id}: manifest says ${tier} but assignment points at ${rel}`);
    const { tickets } = manifest.tiers[tier];
    byId[String(id)] = { img: IMAGES_BASE + rel, rarity: cap(tier), tickets, type: cap(type) };
    tally[tier] = (tally[tier] ?? 0) + 1;
  }

  // Same invariants src/pals-art.ts enforces at boot — fail here, not in production.
  for (const [tier, t] of Object.entries(manifest.tiers)) {
    if (tally[tier] !== t.count) throw new Error(`tier ${tier}: built ${tally[tier]}, manifest commits ${t.count}`);
  }
  const imgs = new Set(Object.values(byId).map((e) => e.img));
  if (imgs.size !== TOTAL) throw new Error(`only ${imgs.size} distinct images across ${TOTAL} ids — the pool is being reused`);

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ imagesBase: IMAGES_BASE, byId }, null, 1) + "\n");

  const log = (k, v) => console.log(`  ${k.padEnd(20)} ${v}`);
  console.log("\nPALS_ART_FILE built\n");
  log("ids", TOTAL);
  log("distinct images", imgs.size);
  for (const [tier, n] of Object.entries(tally)) log(`  ${tier}`, n);
  log("imagesBase", IMAGES_BASE);
  log("out", OUT);
  log("token #1", byId["1"].rarity + " " + byId["1"].type);
  console.log("\nSECRET — worker env: PALS_ART_FILE=<out>. Never commit it.\n");
}

main();
