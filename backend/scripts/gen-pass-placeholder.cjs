// FLETCHPALS placeholder metadata — the SEALED set served by tokenURI from deploy until the
// sellout reveal. Every id points at the same teaser image and carries Status: Unrevealed.
//
//   SEAL_IMAGE=ipfs://<cid> OUT_DIR=... node scripts/gen-pass-placeholder.cjs
//
// Env:
//   MANIFEST    — secrets/pass-rarities.json (default). Read ONLY for the provenance hash and
//                 the tier table; no per-id rarity ever reaches the output.
//   SEAL_IMAGE  — the sealed teaser image URI (REQUIRED).
//   OUT_DIR     — output dir (default: pass-placeholder/).
//
// WHY THE Status ATTRIBUTE MATTERS BEYOND COSMETICS: the front end decides sealed-vs-revealed by
// probing tokenURI(1) for exactly this attribute (lib/pals.ts revealedBase). Drop it and every
// tile would try to render the teaser as if it were the token's true art. Keep it until the
// real reveal replaces this whole directory.
//
// Files land as <OUT_DIR>/<id> — extensionless, because Fletchpals.tokenURI is baseURI + id
// with no ".json" suffix. Pin OUT_DIR and deploy with BASE_URI="ipfs://<cid>/".
//
// Unlike the reveal output, this directory is PUBLIC by design — it leaks nothing: every file
// is identical apart from its number.

const fs = require("node:fs");
const path = require("node:path");
const { keccak256, toUtf8Bytes } = require("ethers");

const MANIFEST = process.env.MANIFEST || path.join(__dirname, "..", "secrets", "pass-rarities.json");
const OUT_DIR = process.env.OUT_DIR || path.join(__dirname, "..", "pass-placeholder");
const SEAL_IMAGE = process.env.SEAL_IMAGE;
const TOTAL = 2222;

function main() {
  if (!SEAL_IMAGE) throw new Error("SEAL_IMAGE not set — the sealed teaser image URI is required");
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
  if (manifest.byId.length !== TOTAL) throw new Error(`manifest has ${manifest.byId.length} ids, expected ${TOTAL}`);
  // The hash published on the mint page must be the hash of the manifest that will be revealed.
  // Recompute it here so the sealed copy quotes the same commitment the reveal will satisfy.
  const hash = keccak256(toUtf8Bytes(manifest.salt + "|" + manifest.byId.join(",")));

  const tiers = Object.entries(manifest.tiers)
    .map(([t, v]) => `${t[0].toUpperCase() + t.slice(1)} x${v.tickets}`)
    .join(", ");

  fs.mkdirSync(OUT_DIR, { recursive: true });
  for (let id = 1; id <= TOTAL; id++) {
    const meta = {
      name: `FLETCHPALS #${id}`,
      description:
        `Unrevealed FLETCHPAL. Every Pal is 1-3 standing tickets in every hourly Fletcher giveaway - rarity ` +
        `(${tiers}) was committed before mint and reveals at sellout. Provenance: ${hash}`,
      image: SEAL_IMAGE,
      attributes: [{ trait_type: "Status", value: "Unrevealed" }],
    };
    fs.writeFileSync(path.join(OUT_DIR, String(id)), JSON.stringify(meta, null, 2) + "\n");
  }

  const log = (k, v) => console.log(`  ${k.padEnd(20)} ${v}`);
  console.log("\nFLETCHPALS placeholder metadata generated\n");
  log("tokens", TOTAL);
  log("seal image", SEAL_IMAGE);
  log("provenance quoted", hash);
  log("out dir", OUT_DIR);
  console.log(`\n  Pin OUT_DIR, then deploy with BASE_URI="ipfs://<cid>/".`);
  console.log(`  The hash above MUST equal PASS_RARITY_PROVENANCE in the frontend's lib/pass.ts.\n`);
}

main();
