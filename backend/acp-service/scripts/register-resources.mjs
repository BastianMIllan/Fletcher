// Register FLETCHER's ACP registry RESOURCES — free discoverable reads (no job, no escrow)
// that buyer agents use to self-serve context BEFORE opening a paid job: the live machine
// catalog (what the fixed offerings map to), the live member-marketplace listings (where the
// cardMint for the dynamic offering comes from), and the agent integration docs.
//
//   1) npx acp configure                              (one-time browser OAuth; token -> OS keychain)
//   2) node scripts/register-resources.mjs --dry-run  (inspect what will run)
//   3) node scripts/register-resources.mjs            (create all resources)
//
// CLI flags verified against @virtuals-protocol/acp-cli 1.0.28 (`npx acp resource create --help`):
//   --name <name>  --description <text>  --url <url>  --params <json>  --hidden | --no-hidden
// Our resources are plain parameterless GETs, so --params is omitted; --no-hidden makes them
// visible in the registry. Create-only: a name collision errors and is reported (manage by id
// via `npx acp resource list` / `update` / `delete`).
//
// The CLI is spawned as `node <cli.js>` with an argv ARRAY — no shell, so long descriptions
// survive Windows quoting intact (same pattern as register-offerings.mjs).

import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

const args = new Set(process.argv.slice(2));
const DRY = args.has("--dry-run");

const WORKER_URL = (process.env.WORKER_URL ?? "https://fletcher-worker.onrender.com").replace(/\/+$/, "");
// docs/AGENTS.md served as raw markdown by the public worker (GET /agents.md). Keeps the backend
// repo private — a raw.githubusercontent URL 404s while the repo is private.
const AGENTS_MD_RAW = `${WORKER_URL}/agents.md`;

const RESOURCES = [
  {
    name: "FLETCHER machine catalog (live)",
    url: `${WORKER_URL}/machines`,
    description:
      "Live gacha machine catalog: slug, name, category, priceUsd, evUsd, buybackPct, odds and " +
      "per-rarity stock for every machine, plus updatedAt. The fixed-price 'Rip: <name> ($<price>)' " +
      "offerings map 1:1 to these machines. Free JSON read, no auth.",
  },
  {
    name: "FLETCHER member marketplace listings (live)",
    url: `${WORKER_URL}/member-listings`,
    description:
      "Live member marketplace listings: cardMint, priceUsd, name, image and insuredUsd for every " +
      "graded card currently for sale. Pick a cardMint here, then open a 'Buy a listed graded card " +
      "(dynamic price)' job with {cardMint, maxPriceUsd} to buy it. Free JSON read, no auth.",
  },
  {
    name: "FLETCHER agent integration docs",
    url: AGENTS_MD_RAW,
    description:
      "How to buy from FLETCHER as an agent: the offering catalog, requirement schemas, deliverable " +
      "shapes, the dynamic marketplace-buy flow, and the card-or-refund guarantee. Markdown.",
  },
];

// ---- locate the acp-cli entry point (spawn node directly — no shell, no quoting issues) ----
let cliJs;
try {
  const pkgPath = require.resolve("@virtuals-protocol/acp-cli/package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const bin = typeof pkg.bin === "string" ? pkg.bin : Object.values(pkg.bin ?? {})[0];
  if (!bin) throw new Error("no bin in acp-cli package.json");
  cliJs = join(dirname(pkgPath), bin);
} catch (e) {
  console.error(`acp-cli not found — run \`npm i -D @virtuals-protocol/acp-cli\` in acp-service first. (${String(e).slice(0, 120)})`);
  process.exit(1);
}

console.log(`Registering ${RESOURCES.length} resource(s)${DRY ? " [DRY RUN]" : ""}\n`);

let ok = 0;
const failed = [];
for (const r of RESOURCES) {
  const argv = [
    cliJs,
    "resource",
    "create",
    "--name", r.name,
    "--description", r.description,
    "--url", r.url,
    "--no-hidden",
  ];
  console.log(`-> ${r.name}\n   ${r.url}`);
  if (DRY) { ok++; continue; }
  const res = spawnSync(process.execPath, argv, { stdio: "inherit" });
  if (res.status === 0) {
    ok++;
  } else {
    failed.push(r.name);
    console.error(`   FAILED (exit ${res.status}) — continuing with the rest\n`);
  }
}

console.log(`\n${DRY ? "Would register" : "Registered"} ${ok}/${RESOURCES.length}.`);
if (failed.length) {
  console.error(`Failed (${failed.length}):`);
  for (const n of failed) console.error(`  - ${n}`);
  console.error("Common causes: not authenticated (run `npx acp configure`), or the resource name already exists (manage it via `npx acp resource list` / `update`).");
  process.exit(1);
}
