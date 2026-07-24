// MONEY-MATH PROPERTY SIMULATION — FLETCHER ACP seller / worker / offerings script.
//
// Plain node, no framework:  node test/money-math.sim.mjs   (run from acp-service/)
//
// This suite tests the REAL shipped implementations, not copies: it reads the source of
//   acp-service/src/seller.ts          (costToServeMicro, transferAmountUsd, totalPriceUsd,
//                                       the D2 "affordable" inversion, cap predicates)
//   acp-service/scripts/generate-offerings.ts  (priceValueFor, offeringName, registerLater)
//   acp-service/src/catalog.ts         (offeringName, parseMachine trim behavior)
//   ../src/acp-rip.ts                  (bridgeFeeBuffer, costToFrontUsdc, member/cc deposit)
// extracts the exact function bodies by regex, and evals them. If the source changes shape,
// extraction fails loudly (the suite refuses to run against text it did not find).
//
// Conversion fidelity uses the REAL SDK AssetToken (parseUnits from viem), chain 4663.
//
// Properties:
//   P0  cent-exactness      round(p*1e6) is exact for every cent price
//   Pa  seller == worker    costToServeMicro(p) === worker costToFrontUsdc formula, to the micro
//   Pb  no-float conversion AssetToken.usdc(transferAmountUsd(p)).rawAmount === costToServeMicro(p)
//   Pc  fee coverage        priceValue(p) * 0.95 >= transfer(p)  (exact micro arithmetic)
//                           i.e. escrow remainder covers the 5% platform fee of the TOTAL budget
//   Pd  D2 inversion        affordable(T) never lets the worker deposit more than T (no float
//                           leak) and never false-rejects a stable price (with the max() guard)
//   Pe  total order + cap   totalPriceUsd/costToServeMicro monotone; cap boundary `>` on both sides
//   Pf  offeringName        uniqueness on the LIVE catalog + hostile-name sweep
// plus executable DEFECT DEMOS for the behavioral gaps the pure math cannot see.
//
// Ranges: every cent from $1.00 to $3000.00 (299,901 prices) + adversarial floats + the live
// GET /machines catalog (falls back to test/fixtures/machines-live-2026-07-24.json offline).

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { AssetToken } from "@virtuals-protocol/acp-node-v2/dist/core/assetToken.js";
import { USDC_DECIMALS } from "@virtuals-protocol/acp-node-v2/dist/core/constants.js";
import { parseUnits } from "viem";

const here = dirname(fileURLToPath(import.meta.url));
const SELLER = resolve(here, "../src/seller.ts");
const CATALOG = resolve(here, "../src/catalog.ts");
const GENOFF = resolve(here, "../scripts/generate-offerings.ts");
const ACPRIP = resolve(here, "../../src/acp-rip.ts");
const FIXTURE = resolve(here, "fixtures/machines-live-2026-07-24.json");

const CHAIN_ID = 4663; // Robinhood Chain — USDG, 6 decimals (asserted below)
assert.equal(USDC_DECIMALS[CHAIN_ID], 6, "USDC/USDG on 4663 must be 6 decimals");

const sellerSrc = readFileSync(SELLER, "utf8");
const catalogSrc = readFileSync(CATALOG, "utf8");
const genoffSrc = readFileSync(GENOFF, "utf8");
const acpripSrc = readFileSync(ACPRIP, "utf8");

// ---------------------------------------------------------------------------
// SOURCE EXTRACTION — build executable functions from the shipped text.

/** Extract a top-level `function name(...) { ... }` body (closing brace at column 0). */
function extractFnBody(src, name, file) {
  const re = new RegExp(`^(?:export )?function ${name}\\(([^)]*)\\)[^{]*\\{\\n([\\s\\S]*?)\\n\\}`, "m");
  const m = src.match(re);
  assert.ok(m, `EXTRACTION FAILED: function ${name} not found in ${file}`);
  // All extracted functions are unary; take the first identifier (TS types may contain commas,
  // e.g. Pick<Machine, "name" | "priceUsd">).
  const first = m[1].match(/^\s*(\w+)/);
  assert.ok(first, `EXTRACTION FAILED: no parameter name for ${name} in ${file}`);
  return { params: [first[1]], body: m[2] };
}

function buildFn(src, name, file, deps = {}) {
  const { params, body } = extractFnBody(src, name, file);
  const depNames = Object.keys(deps);
  const factory = new Function(...depNames, `return function ${name}(${params.join(", ")}) {\n${body}\n};`);
  return factory(...Object.values(deps));
}

/** Assert an exact line of source exists (byte-level evidence for a formula we mirror). */
function assertSourceLine(src, needle, file) {
  assert.ok(src.includes(needle), `EXTRACTION FAILED: expected literal source in ${file}:\n  ${needle}`);
}

// --- seller.ts money functions (the real bodies) ---
const costToServeMicro = buildFn(sellerSrc, "costToServeMicro", "seller.ts");
const transferAmountUsd = buildFn(sellerSrc, "transferAmountUsd", "seller.ts", { costToServeMicro });
const totalPriceUsd = buildFn(sellerSrc, "totalPriceUsd", "seller.ts");

// --- seller.ts D2 "affordable" inversion (inline expression in fulfillMarketJob) ---
const affordableMatch = sellerSrc.match(/const affordableUsd = ([^;]+);/);
assert.ok(affordableMatch, "EXTRACTION FAILED: affordableUsd expression not found in seller.ts");
const affordable = new Function("transferredMicro", `return (${affordableMatch[1]});`);
// and the buyMax composition line, byte-level:
assertSourceLine(sellerSrc, "const buyMaxUsd = Math.min(maxPriceUsd, Math.max(q.priceUsd, affordableUsd));", "seller.ts");
const buyMaxUsdOf = (maxPriceUsd, qPriceUsd, affordableUsd) => Math.min(maxPriceUsd, Math.max(qPriceUsd, affordableUsd));
// and the funded-time re-quote cap, byte-level:
assertSourceLine(sellerSrc, "if (costToServeMicro(q.priceUsd) > transferredMicro) {", "seller.ts");

// --- generate-offerings.ts ---
const priceValueFor = buildFn(genoffSrc, "priceValueFor", "generate-offerings.ts");
const offeringNameScript = buildFn(genoffSrc, "offeringName", "generate-offerings.ts");
const offeringNameSeller = buildFn(catalogSrc, "offeringName", "catalog.ts");
// byte-identity of the two offeringName BODIES (the lockstep rule both files claim):
assert.equal(
  extractFnBody(genoffSrc, "offeringName", "generate-offerings.ts").body.trim(),
  extractFnBody(catalogSrc, "offeringName", "catalog.ts").body.trim(),
  "offeringName bodies drifted between generate-offerings.ts and catalog.ts"
);

// --- acp-rip.ts (worker) ---
const bffMatch = acpripSrc.match(/const bridgeFeeBuffer = \(ccBase: bigint\): bigint => ([^;]+);/);
assert.ok(bffMatch, "EXTRACTION FAILED: bridgeFeeBuffer not found in acp-rip.ts");
const bridgeFeeBuffer = new Function("ccBase", `return (${bffMatch[1]});`);
// costToFrontUsdc formula lines, byte-level, then mirror them:
assertSourceLine(acpripSrc, "const ccBase = BigInt(Math.round((await packPriceUsd(machineSlug)) * 1e6));", "acp-rip.ts");
assertSourceLine(acpripSrc, "return ccBase + bridgeFeeBuffer(ccBase);", "acp-rip.ts");
const workerCostToFrontMicro = (priceUsd) => {
  const ccBase = BigInt(Math.round(priceUsd * 1e6));
  return ccBase + bridgeFeeBuffer(ccBase);
};
// market-buy deposit split (member = bare ask, cc = ask + buffer), byte-level:
assertSourceLine(acpripSrc, 'const deposit = q.source === "member" ? askBase : askBase + bridgeFeeBuffer(askBase);', "acp-rip.ts");
const memberDepositMicro = (priceUsd) => BigInt(Math.round(priceUsd * 1e6));
const ccDepositMicro = (priceUsd) => {
  const askBase = BigInt(Math.round(priceUsd * 1e6));
  return askBase + bridgeFeeBuffer(askBase);
};
// packPriceUsd slug-tier fallback, byte-level (evidence for the drift demo):
assertSourceLine(acpripSrc, 'const n = Number(machineSlug.split("_").pop());', "acp-rip.ts");

// --- cap predicates: both sides must use strict `>` on the machine pack price ---
assertSourceLine(sellerSrc, "if (machine.priceUsd > MAX_JOB_USD) {", "seller.ts");
assertSourceLine(sellerSrc, "if (q.priceUsd > MAX_JOB_USD) {", "seller.ts");
assertSourceLine(genoffSrc, "registerLater: m.priceUsd > maxJobUsd", "generate-offerings.ts");
const sellerRejects = (p, cap) => p > cap;
const scriptDefersRegistration = (p, cap) => p > cap;

// --- catalog trim vs script no-trim (evidence for the name-drift demo) ---
assertSourceLine(catalogSrc, 'const name = typeof r.name === "string" ? r.name.trim() : "";', "catalog.ts");
assertSourceLine(genoffSrc, "const machines = (data.machines ?? []).filter((m) => m.slug && m.name && m.priceUsd > 0);", "generate-offerings.ts");

// ---------------------------------------------------------------------------
// LIVE CATALOG (GET /machines) with offline fixture fallback.

async function loadCatalog() {
  const workerUrl = (process.env.WORKER_URL ?? "https://fletcher-worker.onrender.com").replace(/\/+$/, "");
  try {
    const r = await fetch(`${workerUrl}/machines`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
    if (r.ok) {
      const j = await r.json();
      if (Array.isArray(j?.machines) && j.machines.length > 0) return { machines: j.machines, source: `${workerUrl}/machines (live)` };
    }
  } catch {
    /* offline — fixture */
  }
  const j = JSON.parse(readFileSync(FIXTURE, "utf8"));
  return { machines: j.machines, source: "fixture machines-live-2026-07-24.json" };
}

// ---------------------------------------------------------------------------
// Harness.

const results = []; // { property, cases, violations, note }
const violationsDetail = [];
function runProperty(name, note, iter) {
  let cases = 0;
  let violations = 0;
  for (const v of iter()) {
    cases++;
    if (v !== null) {
      violations++;
      if (violationsDetail.length < 50) violationsDetail.push({ property: name, ...v });
    }
  }
  results.push({ property: name, cases, violations, note });
}

// price generators
function* centPrices() {
  for (let c = 100; c <= 300000; c++) yield c; // $1.00 .. $3000.00, integer cents
}
const ADVERSARIAL = [
  0.1 + 0.2, // 0.30000000000000004
  151.401,
  2502.75,
  52.4 + 1e-13,
  299.99999999999997,
  0.01,
  1e-7, // sub-micro dynamic listing price
  0.9999999,
  1.0000001,
  33.333333333333336,
  1234.5678901,
  2999.99,
  3000,
  2999.999999,
  745.44 * 1.0000000001,
];

const { machines: liveMachines, source: catalogSource } = await loadCatalog();
const livePrices = [...new Set(liveMachines.map((m) => m.priceUsd))];
const ALL_SPOT = [...ADVERSARIAL, ...livePrices];

// ---------------------------------------------------------------------------
// P0 — CENT-EXACTNESS: for cent prices, Math.round(p*1e6) must equal cents*10000 exactly.
runProperty("P0 cent-exactness of round(p*1e6)", "every cent $1.00-$3000.00", function* () {
  for (const c of centPrices()) {
    const p = c / 100;
    const got = costToServeMicro(p);
    const want = BigInt(c) * 10_000n + 250_000n + (BigInt(c) * 10_000n) / 1000n;
    yield got === want ? null : { p, got: String(got), want: String(want) };
  }
});

// Pa — SELLER == WORKER to the micro (same price input).
runProperty("Pa seller costToServeMicro == worker costToFrontUsdc", "every cent + adversarial + live catalog", function* () {
  for (const c of centPrices()) {
    const p = c / 100;
    yield costToServeMicro(p) === workerCostToFrontMicro(p) ? null : { p, seller: String(costToServeMicro(p)), worker: String(workerCostToFrontMicro(p)) };
  }
  for (const p of ALL_SPOT) {
    yield costToServeMicro(p) === workerCostToFrontMicro(p) ? null : { p, seller: String(costToServeMicro(p)), worker: String(workerCostToFrontMicro(p)) };
  }
});

// Pb — NO-FLOAT CONVERSION: the USD number the seller passes to AssetToken.usdc must land
// EXACTLY costToServeMicro(p) in raw token units (else quoting bricks or drifts).
runProperty("Pb AssetToken.usdc(transferAmountUsd) exact", "every cent + adversarial + live catalog", function* () {
  for (const c of centPrices()) {
    const p = c / 100;
    const want = costToServeMicro(p);
    let raw;
    try {
      raw = AssetToken.usdc(transferAmountUsd(p), CHAIN_ID).rawAmount;
    } catch (e) {
      yield { p, error: `AssetToken.usdc THREW: ${String(e).slice(0, 80)}` };
      continue;
    }
    yield raw === want ? null : { p, raw: String(raw), want: String(want) };
  }
  for (const p of ALL_SPOT) {
    const want = costToServeMicro(p);
    let raw;
    try {
      raw = AssetToken.usdc(transferAmountUsd(p), CHAIN_ID).rawAmount;
    } catch (e) {
      yield { p, error: `AssetToken.usdc THREW: ${String(e).slice(0, 80)}` };
      continue;
    }
    yield raw === want ? null : { p, raw: String(raw), want: String(want) };
  }
});

// Pb2 — the TOTAL budget side converts exactly too (integer dollars, must be trivially exact).
runProperty("Pb2 AssetToken.usdc(totalPriceUsd) exact", "every cent + adversarial", function* () {
  for (const c of centPrices()) {
    const p = c / 100;
    const total = totalPriceUsd(p);
    const raw = AssetToken.usdc(total, CHAIN_ID).rawAmount;
    yield raw === BigInt(total) * 1_000_000n ? null : { p, total, raw: String(raw) };
  }
  for (const p of ADVERSARIAL) {
    const total = totalPriceUsd(p);
    const raw = AssetToken.usdc(total, CHAIN_ID).rawAmount;
    yield raw === BigInt(total) * 1_000_000n ? null : { p, total, raw: String(raw) };
  }
});

// Pc — FEE COVERAGE. Derivation: budget = priceValue (total). transfer = costToServeMicro moves
// to the provider at funding; remainder = priceValue - transfer stays in escrow. On release the
// on-chain platform fee is 5% of the BUDGET (platformFeeBP=500 of the job budget). The seller's
// net is remainder - fee + transfer, and the remainder itself must cover the fee:
//   priceValue - transfer >= 0.05 * priceValue   <=>   priceValue * 0.95 >= transfer
// Exact micro arithmetic: priceValue * 950_000 >= costToServeMicro(p).
runProperty("Pc fee coverage: priceValue*0.95 >= transfer", "every cent + adversarial + live catalog", function* () {
  for (const c of centPrices()) {
    const p = c / 100;
    const pv = BigInt(totalPriceUsd(p));
    yield pv * 950_000n >= costToServeMicro(p) ? null : { p, priceValue: String(pv), transferMicro: String(costToServeMicro(p)) };
  }
  for (const p of ALL_SPOT) {
    const pv = BigInt(totalPriceUsd(p));
    yield pv * 950_000n >= costToServeMicro(p) ? null : { p, priceValue: String(pv), transferMicro: String(costToServeMicro(p)) };
  }
});

// Pc2 — seller totalPriceUsd and script priceValueFor are the same function.
runProperty("Pc2 seller totalPriceUsd == script priceValueFor", "every cent + adversarial", function* () {
  for (const c of centPrices()) {
    const p = c / 100;
    yield totalPriceUsd(p) === priceValueFor(p) ? null : { p, seller: totalPriceUsd(p), script: priceValueFor(p) };
  }
  for (const p of ADVERSARIAL) {
    yield totalPriceUsd(p) === priceValueFor(p) ? null : { p, seller: totalPriceUsd(p), script: priceValueFor(p) };
  }
});

// Pd — D2 INVERSION SOUNDNESS.
//  (1) no false reject: buyMax = min(maxPriceUsd, max(p_live, affordable(T))) >= p_live when the
//      funded transfer T = costToServeMicro(p_live) and maxPriceUsd >= p_live (stable price).
//  (2) no float leak: the worker's deposit at ANY buy price <= buyMax never exceeds T
//      (costToServeMicro is monotone, so checking at buyMax bounds every lower resolution).
runProperty("Pd inversion: no false reject + no float leak", "every cent + adversarial + live catalog", function* () {
  for (const c of centPrices()) {
    const p = c / 100;
    const T = costToServeMicro(p);
    const a = affordable(T);
    const buyMax = buyMaxUsdOf(Number.MAX_SAFE_INTEGER, p, a);
    if (!(buyMax >= p)) {
      yield { p, T: String(T), affordable: a, why: "false reject: buyMax < live price" };
      continue;
    }
    const dep = ccDepositMicro(buyMax);
    yield dep <= T ? null : { p, T: String(T), affordable: a, deposit: String(dep), why: "float leak: deposit > transferred" };
  }
  for (const p of ALL_SPOT) {
    const T = costToServeMicro(p);
    const a = affordable(T);
    const buyMax = buyMaxUsdOf(Number.MAX_SAFE_INTEGER, p, a);
    if (!(buyMax >= p)) {
      yield { p, T: String(T), affordable: a, why: "false reject: buyMax < live price" };
      continue;
    }
    const dep = ccDepositMicro(buyMax);
    yield dep <= T ? null : { p, T: String(T), affordable: a, deposit: String(dep), why: "float leak: deposit > transferred" };
  }
});

// Pd2 — inversion sound for ARBITRARY transferred amounts (not only ones our own quote built):
// costToServeMicro(affordable(T)) <= T for any T the fund-request could carry.
runProperty("Pd2 inversion sound for arbitrary T", "T sweep 250,001..3,003,250,000 micro (step 997) + dense band", function* () {
  for (let T = 250_001n; T <= 3_003_250_000n; T += 997n) {
    const a = affordable(T);
    if (a <= 0) {
      yield null; // sub-$0 affordable: seller would only buy at max(q,a) with q already capped by T
      continue;
    }
    const dep = ccDepositMicro(a);
    yield dep <= T ? null : { T: String(T), affordable: a, deposit: String(dep) };
  }
  // dense band around small transfers where integer loss is proportionally largest
  for (let T = 250_001n; T <= 2_000_000n; T++) {
    const a = affordable(T);
    if (a <= 0) {
      yield null;
      continue;
    }
    const dep = ccDepositMicro(a);
    yield dep <= T ? null : { T: String(T), affordable: a, deposit: String(dep) };
  }
});

// Pe — TOTAL ORDER + CAP BOUNDARY.
runProperty("Pe monotonicity of totalPriceUsd / costToServeMicro", "every cent", function* () {
  let prevTotal = -Infinity;
  let prevMicro = -1n;
  for (const c of centPrices()) {
    const p = c / 100;
    const t = totalPriceUsd(p);
    const m = costToServeMicro(p);
    const ok = t >= prevTotal && m >= prevMicro;
    prevTotal = t;
    prevMicro = m;
    yield ok ? null : { p, total: t, micro: String(m), why: "non-monotone step" };
  }
});
runProperty("Pe2 cap boundary: seller and script agree at p==cap and p==cap+0.01", "caps 300 (default), 151.5, 2500", function* () {
  for (const cap of [300, 151.5, 2500]) {
    // p == cap: seller must ACCEPT (not reject), script must register NOW (not later)
    yield sellerRejects(cap, cap) === false && scriptDefersRegistration(cap, cap) === false ? null : { cap, p: cap, why: "boundary p==cap mishandled" };
    const above = cap + 0.01;
    yield sellerRejects(above, cap) === true && scriptDefersRegistration(above, cap) === true ? null : { cap, p: above, why: "boundary p==cap+0.01 mishandled" };
    // agreement at adversarial floats straddling the cap
    for (const eps of [1e-9, 1e-7, 0.001]) {
      const p = cap + eps;
      yield sellerRejects(p, cap) === scriptDefersRegistration(p, cap) ? null : { cap, p, why: "seller/script disagree" };
    }
  }
});

// Pf — offeringName uniqueness + hostile-name sweep over the live catalog.
runProperty("Pf offeringName uniqueness (live catalog)", catalogSource, function* () {
  const seen = new Map();
  for (const m of liveMachines) {
    const name = offeringNameSeller({ name: m.name, priceUsd: m.priceUsd });
    if (seen.has(name)) {
      yield { name, slugs: `${seen.get(name)} vs ${m.slug}`, why: "duplicate offering name" };
    } else {
      seen.set(name, m.slug);
      yield null;
    }
  }
});
runProperty("Pf2 hostile names: distinct (name, price-string) pairs never collide", "crafted collision attempts", function* () {
  const hostiles = [
    // suffix-embedding attempts
    [{ name: "Water Pack ($100)", priceUsd: 5 }, { name: "Water Pack", priceUsd: 100 }],
    [{ name: "X ($1)", priceUsd: 2 }, { name: "X", priceUsd: 1 }],
    [{ name: "X", priceUsd: 12 }, { name: "X ($1", priceUsd: 2 }],
    // same name, different price -> must differ
    [{ name: "Starter Pokémon Pack", priceUsd: 25 }, { name: "Starter Pokémon Pack", priceUsd: 25.01 }],
    // float-artifact price strings -> must differ from the clean price
    [{ name: "Elite Pokémon Pack", priceUsd: 52.4 }, { name: "Elite Pokémon Pack", priceUsd: 52.400000000000006 }],
  ];
  for (const [A, B] of hostiles) {
    const collide = offeringNameSeller(A) === offeringNameSeller(B);
    yield collide === false ? null : { A: JSON.stringify(A), B: JSON.stringify(B), name: offeringNameSeller(A), why: "COLLISION" };
  }
  // the one true collision class: identical name AND identical price STRING -> same key.
  const A = { name: "Water Pack", priceUsd: 100 };
  const B = { name: "Water Pack", priceUsd: 100.0 }; // same Number, would be a second machine row
  yield offeringNameSeller(A) === offeringNameSeller(B) ? null : { why: "expected same-name+same-price to collide (Map keeps last)" };
});

// ---------------------------------------------------------------------------
// DEFECT DEMOS — executable demonstrations of behavioral money gaps that the
// per-function properties cannot express. Each prints concrete numbers.

const demos = [];

// D1 — MEMBER-PATH MARKET BUY OVERCHARGE / STRAND.
// Seller quotes+transfers costToServeMicro(p) = ask + $0.25 + 0.1% for EVERY market buy
// (marketQuote drops the `source` field, seller.ts:193-203), but the worker deposits only the
// bare ask on the member path (acp-rip.ts market-buy deposit split). The delta never reaches
// the saga and never refunds — it strands in the provider wallet on every member-path buy.
{
  const rows = [];
  for (const p of [5, 25, 100, 151.401, 300]) {
    const transferred = costToServeMicro(p);
    const deposited = memberDepositMicro(p);
    rows.push({ listUsd: p, transferredMicro: String(transferred), memberDepositMicro: String(deposited), strandedMicro: String(transferred - deposited), strandedUsd: Number(transferred - deposited) / 1e6 });
  }
  demos.push({ id: "D1 member-path strand", rows });
}

// D2 — FIXED-RIP PRICE-INPUT DRIFT (formula identical, INPUT not).
// Seller transfers costToServeMicro(catalog priceUsd) — a <=10-min-old /machines snapshot.
// Worker deposits costToFrontUsdc(LIVE CC price at fulfill time) and falls back to the slug
// tier number when CC is unreachable. Same formula (Pa passes), different price input:
//   live > catalog  -> provider wallet silently fronts the difference (no-float violation)
//   live < catalog  -> buyer's transferred money strands in the provider wallet
{
  const rows = [];
  for (const [catalogP, liveP, why] of [
    [50, 52, "CC repriced +$2 between catalog sync and fulfill"],
    [50, 49, "CC repriced -$1"],
    [80, 80, "no drift (control)"],
    [151, 151.99, "sub-dollar reprice"],
    [500, 500, "CC fetch FAILS -> slug tier fallback ev90s_500 -> 500 (lucky match today)"],
    [80, 85, "CC repriced; if CC fetch fails, sealed_80 slug fallback pays 80 while transfer was built on 80 but CC charges 85 on Solana"],
  ]) {
    const transferred = costToServeMicro(catalogP);
    const deposited = workerCostToFrontMicro(liveP);
    const delta = deposited - transferred;
    rows.push({ catalogUsd: catalogP, liveUsd: liveP, transferredMicro: String(transferred), depositedMicro: String(deposited), providerFrontsMicro: String(delta > 0n ? delta : 0n), buyerStrandMicro: String(delta < 0n ? -delta : 0n), note: why });
  }
  demos.push({ id: "D2 fixed-rip price-input drift", rows });
}

// D3 — PRICE-EMBEDDED OFFERING NAMES BREAK THE BRIDGE ON ANY CC REPRICE.
// offeringName embeds the LIVE priceUsd; the worker overlays CC's live price every 30s.
// A registered offering "Rip: Elite Pokémon Pack ($50)" stops matching the catalog map the
// moment CC reprices to $52 — machineForOffering() returns undefined. At QUOTE time that is a
// clean reject; on a FUNDED fund-transfer job (quote at t0, funded at t0+minutes, catalog
// refresh in between) it is the ALERT manual-refund path: buyer money moved, no rip.
{
  const t0 = new Map([[offeringNameSeller({ name: "Elite Pokémon Pack", priceUsd: 50 }), { slug: "pokemon_50", priceUsd: 50 }]]);
  const t1 = new Map([[offeringNameSeller({ name: "Elite Pokémon Pack", priceUsd: 52 }), { slug: "pokemon_50", priceUsd: 52 }]]);
  const jobDescription = offeringNameSeller({ name: "Elite Pokémon Pack", priceUsd: 50 }); // registered name, on the funded job
  demos.push({
    id: "D3 reprice breaks name<->machine bridge",
    rows: [
      { phase: "quote (t0 catalog)", lookup: jobDescription, found: String(t0.has(jobDescription)) },
      { phase: "funded (t1 catalog, CC repriced 50->52)", lookup: jobDescription, found: String(t1.has(jobDescription)), consequence: "requiredFunds job -> machine mapping lost -> ALERT manual refund of transferred pack cost" },
    ],
  });
}

// D3b — THE ACP_MACHINE LEGACY BRIDGE TURNS "unmapped" INTO "WRONG MACHINE".
// machineForOffering() falls back to the ACP_MACHINE slug for ANY name that misses the map —
// not just the one legacy pre-format offering it was built for (seller.ts machineForOffering:
// "const legacy = process.env.ACP_MACHINE; if (legacy) ... return m"). While ACP_MACHINE stays
// set (the comment says it is still set on Render), a fixed offering whose name went unmapped
// (D3 reprice, D4 trim/unicode drift) silently routes to the LEGACY machine instead of the
// manual-refund guard:
//   - at QUOTE time: buyer is quoted the REGISTERED priceValue of the offering they chose
//     (e.g. $2,739 for the $2,500 Mythic tier) but the transfer/rip is built from the legacy
//     machine (e.g. pokemon_50, $50). Job "succeeds" — buyer paid $2,739 for a $50 rip.
//   - at FUNDED time (map changed between quote and funded): transfer was sized for the real
//     machine ($2,502.75+) but the worker rips the legacy $50 machine; the difference sits in
//     the provider wallet with the job marked delivered — no ALERT, no refund path fires.
{
  assertSourceLine(sellerSrc, "const legacy = process.env.ACP_MACHINE;", "seller.ts");
  assertSourceLine(sellerSrc, "for (const m of machinesByOffering.values()) if (m.slug === legacy) return m;", "seller.ts");
  const catalogMap = new Map(liveMachines.map((m) => [offeringNameSeller(m), m]));
  const machineForOffering = (name, legacyEnv) => {
    const mapped = catalogMap.get(name);
    if (mapped) return mapped;
    if (legacyEnv) for (const m of catalogMap.values()) if (m.slug === legacyEnv) return m;
    return undefined;
  };
  const mythic = liveMachines.find((m) => m.slug === "pokemon_2500");
  const staleName = offeringNameSeller({ name: mythic.name, priceUsd: mythic.priceUsd + 100 }); // registered before a reprice
  const withoutLegacy = machineForOffering(staleName, undefined);
  const withLegacy = machineForOffering(staleName, "pokemon_50");
  const transferredForReal = costToServeMicro(mythic.priceUsd + 100);
  const depositedForLegacy = withLegacy ? workerCostToFrontMicro(withLegacy.priceUsd) : 0n;
  demos.push({
    id: "D3b ACP_MACHINE fallback misroutes unmapped offerings",
    rows: [
      { scenario: "ACP_MACHINE unset", fundedLookup: staleName, resolvedSlug: String(withoutLegacy?.slug), outcome: "manual-refund ALERT (guarded)" },
      {
        scenario: "ACP_MACHINE=pokemon_50 (still set on Render)",
        fundedLookup: staleName,
        resolvedSlug: String(withLegacy?.slug),
        transferredMicro: String(transferredForReal),
        depositedMicro: String(depositedForLegacy),
        buyerStrandMicro: String(transferredForReal - depositedForLegacy),
        outcome: "SILENT: rips the wrong machine, job submits as delivered",
      },
    ],
  });
}

// D4 — REGISTRATION/RUNTIME NAME DRIFT ON WHITESPACE (trim asymmetry).
// catalog.ts parseMachine TRIMS name; generate-offerings.ts uses the raw JSON name. A machine
// whose /machines name carries leading/trailing whitespace registers under one name and maps
// at runtime under another -> every job on it funds, then hits the manual-refund ALERT path.
{
  const raw = { slug: "pokemon_50", name: "Elite Pokémon Pack ", priceUsd: 50 }; // trailing space
  const registered = offeringNameScript(raw); // script: raw name
  const runtime = offeringNameSeller({ name: raw.name.trim(), priceUsd: raw.priceUsd }); // seller: parseMachine trims
  demos.push({
    id: "D4 trim asymmetry (script raw vs seller trimmed)",
    rows: [{ registered: JSON.stringify(registered), runtimeKey: JSON.stringify(runtime), match: String(registered === runtime) }],
  });
  // NFC/NFD unicode forms are distinct map keys too (both sides treat them verbatim):
  const nfc = offeringNameSeller({ name: "Elite Pokémon Pack", priceUsd: 50 });
  const nfd = offeringNameSeller({ name: "Elite Pokémon Pack", priceUsd: 50 });
  demos.push({ id: "D4b NFC vs NFD offering names", rows: [{ nfcEqualsNfd: String(nfc === nfd), visuallyIdentical: "yes" }] });
}

// D5 — parseUnits INPUT SAFETY: which USD numbers would BRICK a quote (throw) vs round.
// (Sub-1e-7 numbers stringify scientific; parseUnits rejects the 'e'.)
{
  const rows = [];
  for (const v of [1e-7, 1.5e-7, 0.25, 123.4567891]) {
    let out;
    try {
      out = String(parseUnits(v.toString(), 6));
    } catch (e) {
      out = `THROWS (${e.constructor.name})`;
    }
    rows.push({ input: v.toString(), parseUnits6: out });
  }
  demos.push({ id: "D5 parseUnits behavior on hostile numerics", rows });
}

// ---------------------------------------------------------------------------
// REPORT

console.log("\n=== MONEY-MATH PROPERTY SIMULATION ===");
console.log(`catalog source: ${catalogSource} (${liveMachines.length} machines, ${livePrices.length} distinct prices: ${livePrices.join(", ")})`);
console.log(`sweep: every cent $1.00..$3000.00 (${300000 - 100 + 1} prices) + ${ADVERSARIAL.length} adversarial floats + live catalog prices\n`);
console.table(results);

if (violationsDetail.length > 0) {
  console.log("\n--- PROPERTY VIOLATIONS (first 50) ---");
  console.table(violationsDetail);
}

for (const d of demos) {
  console.log(`\n--- DEFECT DEMO ${d.id} ---`);
  console.table(d.rows);
}

const totalViolations = results.reduce((s, r) => s + r.violations, 0);
console.log(`\nTOTAL: ${results.reduce((s, r) => s + r.cases, 0)} cases, ${totalViolations} property violations across ${results.length} properties.`);
if (totalViolations > 0) process.exitCode = 1;
