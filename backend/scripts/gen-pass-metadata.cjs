// FLETCHER PASS metadata — REVEAL-TIME tool. Emits per-token JSON from the secret rarity
// manifest, plus provenance.json (the full manifest, now public) so anyone can recompute
// the pre-mint provenance hash. Run only when the art is ready and you intend to reveal.
//
//   IMG_COMMON=ipfs://<cid> IMG_UNCOMMON=ipfs://<cid> IMG_MYTHIC=ipfs://<cid> \
//     node scripts/gen-pass-metadata.cjs
//
// Env (images required, rest optional):
//   MANIFEST      — rarity manifest path (default: secrets/pass-rarities.json)
//   OUT_DIR       — output dir (default: pass-metadata/)
//   IMG_COMMON / IMG_UNCOMMON / IMG_MYTHIC — image URI per tier.
//
// Files land as <OUT_DIR>/<id> — extensionless, because FletcherPass.tokenURI is
// baseURI + tokenId with no ".json" suffix. Pin OUT_DIR, setBaseURI("ipfs://<cid>/"),
// eyeball tokenURI(1) on chain, then freezeMetadata (ONE-WAY).

const fs = require("fs");
const path = require("path");
const { keccak256, toUtf8Bytes } = require("ethers");

const MANIFEST = process.env.MANIFEST || path.join(__dirname, "..", "secrets", "pass-rarities.json");
const OUT_DIR = process.env.OUT_DIR || path.join(__dirname, "..", "pass-metadata");

function main() {
  // SELLOUT GATE — running this script produces the PUBLIC reveal (provenance.json = the full
  // mapping). FletcherPass mints sequential ids, so revealing while mint is open makes every
  // remaining Mythic id deterministically snipeable. Confirm the collection is minted out (or
  // the mint permanently closed) before revealing.
  if (process.env.CONFIRM_SELLOUT !== "1") {
    throw new Error(
      "refusing to reveal: check pass.totalSupply() == 2222 on chain (or that the mint is permanently closed), then re-run with CONFIRM_SELLOUT=1 — a mid-mint reveal makes unminted Mythic ids snipeable",
    );
  }
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));

  // The reveal must provably match the pre-mint commitment: recompute the hash from the
  // manifest we are about to publish and print it for side-by-side comparison.
  if (manifest.byId.length !== manifest.total) throw new Error(`byId length ${manifest.byId.length}, meta says ${manifest.total}`);
  const hash = keccak256(toUtf8Bytes(manifest.salt + "|" + manifest.byId.join(",")));

  const images = {};
  for (const tier of Object.keys(manifest.tiers)) {
    const img = process.env["IMG_" + tier.toUpperCase()];
    if (!img) throw new Error(`IMG_${tier.toUpperCase()} not set — need an image URI per tier`);
    images[tier] = img;
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  for (let i = 0; i < manifest.byId.length; i++) {
    const id = i + 1;
    const tier = manifest.byId[i];
    const { tickets } = manifest.tiers[tier];
    const meta = {
      name: `Fletcher Pass #${id}`,
      description: `Fletcher Pass — one Pass = 1-3 standing tickets in every hourly Fletcher giveaway, by rarity.`,
      image: images[tier],
      attributes: [
        { trait_type: "Rarity", value: tier[0].toUpperCase() + tier.slice(1) },
        { trait_type: "Giveaway Tickets", value: tickets },
      ],
    };
    fs.writeFileSync(path.join(OUT_DIR, String(id)), JSON.stringify(meta, null, 2) + "\n");
  }

  // The public reveal artifact: the full manifest, salt included. Anyone can recompute
  // keccak256(salt + "|" + byId.join(",")) and check it against the pre-mint hash.
  fs.writeFileSync(path.join(OUT_DIR, "provenance.json"), JSON.stringify(manifest, null, 2) + "\n");

  const log = (k, v) => console.log(`  ${k.padEnd(22)} ${v}`);
  console.log("\nFLETCHER PASS metadata emitted\n");
  log("manifest", MANIFEST);
  log("out dir", OUT_DIR);
  log("tokens", `1..${manifest.byId.length} (extensionless, matches tokenURI = baseURI + id)`);
  log("PROVENANCE HASH", hash);
  console.log("\n  Verify the hash above equals the one published BEFORE mint — if it differs, STOP.");
  console.log("  Then: pin OUT_DIR -> setBaseURI(\"ipfs://<cid>/\") -> check tokenURI(1) -> freezeMetadata (ONE-WAY).\n");
}

main();
