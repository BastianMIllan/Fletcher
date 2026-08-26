// FLETCHPALS metadata — REVEAL-TIME tool, v2 (unique art per token).
//
// Assigns each token id ONE unique image from the 2,222-piece art pool and emits per-token
// JSON + the public provenance artifacts. Run ONLY at reveal (sellout): the output maps
// sequential token ids to rarities, which is the secret the pre-mint commitment protects.
//
//   CONFIRM_SELLOUT=1 IMAGES_BASE=ipfs://<imagesCID>/ node scripts/gen-pass-metadata.cjs
//
// Env:
//   MANIFEST        — rarity manifest path (default: secrets/pass-rarities.json)
//   OUT_DIR         — output dir (default: pass-metadata/)
//   IMAGES_BASE     — REQUIRED. Public base URI of the pinned art pool, trailing slash
//                     (metadata image = IMAGES_BASE + "<type>/<rarity>-NNN.jpg").
//   IMAGES_DIR      — local art pool root mirroring the pinned folder structure
//                     (default: C:/Users/PC/OneDrive/Desktop/FLETCHPALS-GEN/test2)
//
// IMAGE ASSIGNMENT (deterministic + unpredictable + verifiable):
//   Per rarity tier, the image files are listed in canonical order (type alphabetical,
//   then numeric index) and Fisher-Yates shuffled with a keccak stream seeded by
//   keccak256(manifestSalt + "|images|" + tier). Token ids 1..2222 walk in order; the
//   Nth id of a tier receives the Nth shuffled image of that tier. Pre-reveal the salt
//   is secret, so the id->image (and id->type) mapping is unpredictable; post-reveal
//   anyone can regenerate the exact assignment from provenance.json.
//
// Files land as <OUT_DIR>/<id> — extensionless, because Fletchpals.tokenURI is
// baseURI + tokenId with no ".json" suffix. Pin OUT_DIR, setBaseURI("ipfs://<cid>/"),
// eyeball tokenURI(1) on chain, then freezeMetadata (ONE-WAY).

const fs = require("fs");
const path = require("path");
const { keccak256, toUtf8Bytes } = require("ethers");

const MANIFEST = process.env.MANIFEST || path.join(__dirname, "..", "secrets", "pass-rarities.json");
const OUT_DIR = process.env.OUT_DIR || path.join(__dirname, "..", "pass-metadata");
const IMAGES_DIR = process.env.IMAGES_DIR || "C:/Users/PC/OneDrive/Desktop/FLETCHPALS-GEN/art-jpg";
const IMAGES_BASE = process.env.IMAGES_BASE;

// deterministic uint32 stream from a keccak ratchet — enough entropy for a fair shuffle,
// reproducible by any verifier with the revealed salt
function* keccakStream(seed) {
  let h = keccak256(toUtf8Bytes(seed));
  while (true) {
    for (let off = 2; off + 8 <= h.length; off += 8) {
      yield parseInt(h.slice(off, off + 8), 16);
    }
    h = keccak256(toUtf8Bytes(h));
  }
}

// unbiased-enough bounded pick for n <= 2222 over a 2^32 stream (bias < 1e-6)
function shuffled(list, seed) {
  const a = list.slice();
  const stream = keccakStream(seed);
  for (let i = a.length - 1; i > 0; i--) {
    const j = stream.next().value % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function main() {
  // SELLOUT GATE — running this script produces the PUBLIC reveal. Fletchpals mints
  // sequential ids, so revealing while mint is open makes every remaining Mythic id
  // deterministically snipeable. Confirm totalSupply() == 2222 (or the mint is permanently
  // closed) before revealing.
  if (process.env.CONFIRM_SELLOUT !== "1") {
    throw new Error(
      "refusing to reveal: check pass.totalSupply() == 2222 on chain (or that the mint is permanently closed), then re-run with CONFIRM_SELLOUT=1 — a mid-mint reveal makes unminted Mythic ids snipeable",
    );
  }
  if (!IMAGES_BASE || !/\/$/.test(IMAGES_BASE)) {
    throw new Error("IMAGES_BASE is required and must end with '/' (e.g. ipfs://<imagesCID>/)");
  }

  const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
  if (manifest.byId.length !== manifest.total) throw new Error(`byId length ${manifest.byId.length}, meta says ${manifest.total}`);
  const hash = keccak256(toUtf8Bytes(manifest.salt + "|" + manifest.byId.join(",")));

  // canonical art pool listing: rarity -> [ "<type>/<rarity>-NNN.png" ... ], type-major order
  const types = fs.readdirSync(IMAGES_DIR).filter((d) => fs.statSync(path.join(IMAGES_DIR, d)).isDirectory()).sort();
  const pool = {};
  for (const tier of Object.keys(manifest.tiers)) pool[tier] = [];
  for (const type of types) {
    const files = fs.readdirSync(path.join(IMAGES_DIR, type)).filter((f) => /^[a-z]+-\d+\.(png|jpg)$/.test(f));
    files.sort((x, y) => {
      const [, rx, nx] = x.match(/^([a-z]+)-(\d+)\.(?:png|jpg)$/);
      const [, ry, ny] = y.match(/^([a-z]+)-(\d+)\.(?:png|jpg)$/);
      return rx === ry ? Number(nx) - Number(ny) : rx < ry ? -1 : 1;
    });
    for (const f of files) {
      const tier = f.match(/^([a-z]+)-/)[1];
      if (!(tier in pool)) throw new Error(`image ${type}/${f} has unknown tier ${tier}`);
      pool[tier].push(`${type}/${f}`);
    }
  }
  // the pool must cover the manifest EXACTLY — a mismatch means the art set and the
  // committed rarity distribution disagree, and the reveal would be unfulfillable
  for (const [tier, t] of Object.entries(manifest.tiers)) {
    if (pool[tier].length !== t.count) {
      throw new Error(`art pool has ${pool[tier].length} ${tier} images but the manifest commits ${t.count}`);
    }
  }

  // per-tier salt-seeded shuffle, then deal images to ids in ascending order
  const dealt = {};
  for (const tier of Object.keys(manifest.tiers)) {
    dealt[tier] = { list: shuffled(pool[tier], manifest.salt + "|images|" + tier), next: 0 };
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const assignments = {};
  const cap = (s) => s[0].toUpperCase() + s.slice(1);
  for (let i = 0; i < manifest.byId.length; i++) {
    const id = i + 1;
    const tier = manifest.byId[i];
    const rel = dealt[tier].list[dealt[tier].next++];
    const type = rel.split("/")[0];
    const { tickets } = manifest.tiers[tier];
    assignments[id] = rel;
    const meta = {
      name: `FLETCHPALS #${id}`,
      description:
        "FLETCHPALS — one Pal = 1-3 standing tickets in every hourly Fletcher giveaway, by rarity. " +
        `Rarity assignment committed before mint: provenance ${hash}.`,
      image: IMAGES_BASE + rel,
      attributes: [
        { trait_type: "Rarity", value: cap(tier) },
        { trait_type: "Type", value: cap(type) },
        { trait_type: "Giveaway Tickets", value: tickets },
      ],
    };
    fs.writeFileSync(path.join(OUT_DIR, String(id)), JSON.stringify(meta, null, 2) + "\n");
  }

  // public reveal artifacts: the full manifest (salt included — recompute the hash) and the
  // id->image map (recomputable from the salt, published for convenient verification)
  fs.writeFileSync(path.join(OUT_DIR, "provenance.json"), JSON.stringify(manifest, null, 2) + "\n");
  fs.writeFileSync(path.join(OUT_DIR, "assignments.json"), JSON.stringify(assignments, null, 1) + "\n");

  const log = (k, v) => console.log(`  ${k.padEnd(22)} ${v}`);
  console.log("\nFLETCHER PASS metadata generated\n");
  log("tokens", manifest.byId.length);
  log("provenance (recomputed)", hash);
  log("images base", IMAGES_BASE);
  log("out dir", OUT_DIR);
  for (const [tier, t] of Object.entries(manifest.tiers)) log(`  ${tier}`, `${t.count} tokens x ${t.tickets} ticket(s)`);
  console.log("\nCompare the provenance hash against the pre-mint commitment BEFORE pinning.");
  console.log("Then: pin OUT_DIR -> setBaseURI(\"ipfs://<cid>/\") -> verify tokenURI(1) -> freezeMetadata().");
}

main();
