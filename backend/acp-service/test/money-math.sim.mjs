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

// --- seller.ts transferMicroFor (FIX ACP-MM-4): member = bare ask, cc = ask + buffer ---
const tmf = extractFnBody(sellerSrc, "transferMicroFor", "seller.ts");
assert.equal(tmf.params[0], "source", "transferMicroFor first param drifted");
const transferMicroFor = new Function("costToServeMicro", `return function transferMicroFor(source, priceUsd) {\n${tmf.body}\n};`)(costToServeMicro);

// --- seller.ts D2 "affordable" inversion (inline expression in fulfillMarketJob) ---
const affordableMatch = sellerSrc.match(/const affordableUsd = ([^;]+);/);
assert.ok(affordableMatch, "EXTRACTION FAILED: affordableUsd expression not found in seller.ts");
const affordable = new Function("transferredMicro", `return (${affordableMatch[1]});`);
// member-path cap: the whole transferred amount is spendable ask (deposit == bare ask):
assertSourceLine(sellerSrc, "const memberAffordableUsd = Number(transferredMicro) / 1_000_000;", "seller.ts");
const memberAffordable = (transferredMicro) => Number(transferredMicro) / 1_000_000;
// and the buyMax composition line, byte-level (source-aware since the ACP-MM-4 fix):
assertSourceLine(sellerSrc, 'const buyMaxUsd = Math.min(maxPriceUsd, Math.max(q.priceUsd, q.source === "member" ? memberAffordableUsd : affordableUsd));', "seller.ts");
const buyMaxUsdOf = (maxPriceUsd, qPriceUsd, affordableUsd) => Math.min(maxPriceUsd, Math.max(qPriceUsd, affordableUsd));
// and the funded-time re-quote cap, byte-level (source-aware since the ACP-MM-4 fix):
assertSourceLine(sellerSrc, "if (transferMicroFor(q.source, q.priceUsd) > transferredMicro) {", "seller.ts");
// and the seller passes the transferred amount to the worker as the hard deposit cap:
assertSourceLine(sellerSrc, "maxDepositMicro: transferredMicro.toString()", "seller.ts");
assertSourceLine(sellerSrc, 'refundTo: recipient, maxDepositMicro: String(transferredMicro)', "seller.ts");
// quote-time coverage guard (FIX ACP-MM-6): priceValue*0.95 must still cover the LIVE cost:
assertSourceLine(sellerSrc, "if ((budgetMicro * 95n) / 100n < costToServeMicro(machine.priceUsd)) {", "seller.ts");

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
// WORKER DEPOSIT CAP (FIX ACP-MM-2 / T3-01): both startFulfill and startMarketBuy refuse to
// deposit more than the buyer transferred — no-float enforced at the last money boundary:
assertSourceLine(acpripSrc, "if (input.maxDepositMicro !== undefined && deposit > input.maxDepositMicro) {", "acp-rip.ts");
assertSourceLine(acpripSrc, 'error: "live pack cost exceeds the funded transfer"', "acp-rip.ts");
assertSourceLine(acpripSrc, 'error: "live cost-to-serve exceeds the funded transfer"', "acp-rip.ts");
// ARM-WITHOUT-DEPOSIT FIX (T3-10): idempotency short-circuits only when the deposit LANDED:
assertSourceLine(acpripSrc, "if (existing.found && alreadyFunded) return { sagaId, started: true };", "acp-rip.ts");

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

// Pb3 — MEMBER-PATH TRANSFER round-trips exactly (FIX ACP-MM-4): the bare-ask transfer the
// seller now quotes for member listings must land exactly round(p*1e6) raw units.
runProperty("Pb3 member transfer AssetToken round-trip exact", "every cent + adversarial + live catalog", function* () {
  for (const c of centPrices()) {
    const p = c / 100;
    const want = transferMicroFor("member", p);
    let raw;
    try {
      raw = AssetToken.usdc(Number(want) / 1_000_000, CHAIN_ID).rawAmount;
    } catch (e) {
      yield { p, error: `AssetToken.usdc THREW: ${String(e).slice(0, 80)}` };
      continue;
    }
    yield raw === want && want === BigInt(c) * 10_000n ? null : { p, raw: String(raw), want: String(want) };
  }
  for (const p of ALL_SPOT) {
    const want = transferMicroFor("member", p);
    let raw;
    try {
      raw = AssetToken.usdc(Number(want) / 1_000_000, CHAIN_ID).rawAmount;
    } catch (e) {
      yield { p, error: `AssetToken.usdc THREW: ${String(e).slice(0, 80)}` };
      continue;
    }
    yield raw === want ? null : { p, raw: String(raw), want: String(want) };
  }
});

// Pb4 — transferMicroFor("cc", p) must equal costToServeMicro(p) (the cc path is unchanged).
runProperty("Pb4 transferMicroFor cc == costToServeMicro", "every cent", function* () {
  for (const c of centPrices()) {
    const p = c / 100;
    yield transferMicroFor("cc", p) === costToServeMicro(p) ? null : { p };
  }
});

// Pd3 — MEMBER-PATH NO-STRAND + NO-FLOAT (FIX ACP-MM-4): with T = bare-ask transfer, the
// worker's member deposit equals T exactly (zero strand, zero float) at the quoted price, and
// the member affordable cap never lets a repriced ask exceed T.
runProperty("Pd3 member deposit == transferred (no strand, no float)", "every cent + adversarial + live catalog", function* () {
  for (const c of centPrices()) {
    const p = c / 100;
    const T = transferMicroFor("member", p);
    const dep = memberDepositMicro(p);
    if (dep !== T) {
      yield { p, T: String(T), deposit: String(dep), why: "member deposit != transferred" };
      continue;
    }
    const cap = memberAffordable(T);
    yield memberDepositMicro(cap) <= T ? null : { p, T: String(T), cap, why: "member affordable cap leaks float" };
  }
  for (const p of ALL_SPOT) {
    const T = transferMicroFor("member", p);
    yield memberDepositMicro(p) === T ? null : { p, T: String(T), deposit: String(memberDepositMicro(p)) };
  }
});

// Pc3 — COVERAGE GUARD never false-rejects a same-epoch quote (FIX ACP-MM-6): with
// priceValue = priceValueFor(p) and the LIVE price still p, the guard must pass — it only
// fires on genuine staleness (live cost drifted past the registered whole-dollar margin).
runProperty("Pc3 coverage guard: no same-epoch false reject", "every cent + adversarial", function* () {
  for (const c of centPrices()) {
    const p = c / 100;
    const budgetMicro = BigInt(Math.round(priceValueFor(p) * 1_000_000));
    yield (budgetMicro * 95n) / 100n >= costToServeMicro(p) ? null : { p, priceValue: priceValueFor(p), why: "guard would reject its own registration price" };
  }
  for (const p of ADVERSARIAL) {
    const budgetMicro = BigInt(Math.round(priceValueFor(p) * 1_000_000));
    yield (budgetMicro * 95n) / 100n >= costToServeMicro(p) ? null : { p, priceValue: priceValueFor(p) };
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
// FIX-VERIFICATION DEMOS — the behavioral money gaps this suite originally REPRODUCED
// (D1-D4) are now fixed; each re-runs its scenario against the shipped source and ASSERTS
// the fixed outcome via runProperty (a regression flips the suite red). Demo tables keep
// printing the concrete numbers, with the pre-fix column for contrast.

const demos = [];

// D1 — MEMBER-PATH STRAND: FIXED (ACP-MM-4). The seller now quotes transferMicroFor(source)
// (member = bare ask), so transfer == deposit and nothing strands. Asserted in Pd3 and here.
{
  const rows = [];
  for (const p of [5, 25, 100, 151.401, 300]) {
    const transferredNow = transferMicroFor("member", p);
    const deposited = memberDepositMicro(p);
    const transferredBefore = costToServeMicro(p); // the pre-fix buffered transfer
    rows.push({ listUsd: p, transferredMicro: String(transferredNow), memberDepositMicro: String(deposited), strandedMicro: String(transferredNow - deposited), preFixStrandMicro: String(transferredBefore - deposited) });
  }
  demos.push({ id: "D1 member-path strand: FIXED (strand now 0; pre-fix column for contrast)", rows });
}
runProperty("D1fix member transfer == member deposit", "spot + live catalog prices", function* () {
  for (const p of [5, 25, 100, 151.401, 300, ...livePrices]) {
    yield transferMicroFor("member", p) === memberDepositMicro(p) ? null : { p };
  }
});

// D2 — FIXED-RIP PRICE-INPUT DRIFT: GUARDED (ACP-MM-2 / T3-01). The seller now sends the
// transferred amount as maxDepositMicro and the worker refuses any deposit above it (cap
// lines asserted at the top). Upward drift -> loud started:false into the seller's
// manual-refund ALERT path, never a silent front. Downward drift deposits less and leaves a
// house-kept residual (documented: register T3-08).
{
  const capRefuses = (transferred, deposit) => deposit > transferred; // the worker's cap predicate
  const rows = [];
  for (const [catalogP, liveP, why] of [
    [50, 52, "CC repriced +$2 -> worker REFUSES (no float)"],
    [50, 49, "CC repriced -$1 -> deposits less; residual documented (T3-08)"],
    [80, 80, "no drift (control) -> deposits exactly"],
    [151, 151.99, "sub-dollar rise -> worker REFUSES"],
    [2500, 2650, "the $150-float tabletop scenario -> worker REFUSES"],
  ]) {
    const transferred = costToServeMicro(catalogP);
    const liveCost = workerCostToFrontMicro(liveP);
    rows.push({ catalogUsd: catalogP, liveUsd: liveP, transferredMicro: String(transferred), liveCostMicro: String(liveCost), outcome: capRefuses(transferred, liveCost) ? "REFUSED (loud manual path)" : "deposited (<= transferred)", note: why });
  }
  demos.push({ id: "D2 fixed-rip drift: GUARDED by maxDepositMicro", rows });
}
runProperty("D2fix worker cap trips on ANY up-drift", "every cent, +1 cent live rise", function* () {
  for (const c of centPrices()) {
    const transferred = costToServeMicro(c / 100);
    const rose = workerCostToFrontMicro((c + 1) / 100);
    yield rose > transferred ? null : { p: c / 100, why: "1-cent rise did not exceed the transfer (cap could front)" };
  }
});

// D3 — PRICE-EMBEDDED NAMES: FIXED (ACP-MM-3). machineForOffering now resolves current-format
// names by their price-stripped prefix, so a CC reprice no longer unmaps a quoted/funded job;
// the LIVE price then drives the money under the coverage guard + worker deposit cap. The
// shipped resolution logic is asserted line-by-line and mirrored below.
assertSourceLine(sellerSrc, 'const RIP_NAME_PREFIX = "Rip: ";', "seller.ts");
assertSourceLine(sellerSrc, "if (name.startsWith(RIP_NAME_PREFIX)) {", "seller.ts");
assertSourceLine(sellerSrc, "return hits.length === 1 ? hits[0] : undefined;", "seller.ts");
// legacy bridge still present but HARD-GATED away from current-format names (ACP-MM-1):
assertSourceLine(sellerSrc, "const legacy = process.env.ACP_MACHINE;", "seller.ts");
assertSourceLine(sellerSrc, "const legacyName = process.env.ACP_LEGACY_OFFERING;", "seller.ts");
assertSourceLine(sellerSrc, "if (legacy && (!legacyName || name === legacyName)) {", "seller.ts");
assertSourceLine(sellerSrc, "for (const m of machinesByOffering.values()) if (m.slug === legacy) return m;", "seller.ts");
const stripPriceSuffix = (n) => n.replace(/ \(\$[0-9.]+\)$/, "");
const mirrorMachineForOffering = (catalogMap, name, legacyEnv, legacyNameEnv) => {
  if (!name) return undefined;
  const mapped = catalogMap.get(name);
  if (mapped) return mapped;
  if (name.startsWith("Rip: ")) {
    const base = stripPriceSuffix(name);
    const hits = [...catalogMap.entries()].filter(([k]) => stripPriceSuffix(k) === base).map(([, m]) => m);
    return hits.length === 1 ? hits[0] : undefined;
  }
  if (legacyEnv && (!legacyNameEnv || name === legacyNameEnv)) {
    for (const m of catalogMap.values()) if (m.slug === legacyEnv) return m;
  }
  return undefined;
};
runProperty("D3fix reprice keeps the name<->machine bridge", "quote epoch t0 ($50) vs funded epoch t1 ($52)", function* () {
  const nameAt50 = offeringNameSeller({ name: "Elite Pack X", priceUsd: 50 }); // registered pre-reprice
  const t1 = new Map([[offeringNameSeller({ name: "Elite Pack X", priceUsd: 52 }), { slug: "pokemon_50", priceUsd: 52 }]]);
  const resolved = mirrorMachineForOffering(t1, nameAt50, undefined, undefined);
  yield resolved?.slug === "pokemon_50" ? null : { nameAt50, resolved: String(resolved?.slug), why: "stale-price name no longer resolves" };
});

// D3b — ACP_MACHINE MISROUTE: FIXED (ACP-MM-1). A stale CURRENT-format name resolves to its
// TRUE machine via the prefix (never the legacy machine); only a genuine pre-format legacy
// name (optionally pinned by ACP_LEGACY_OFFERING) may use the bridge; ambiguity fails closed.
runProperty("D3bfix legacy bridge cannot capture current-format names", "live catalog + stale names", function* () {
  const catalogMap = new Map(liveMachines.map((m) => [offeringNameSeller(m), m]));
  const mythic = liveMachines.find((m) => m.slug === "pokemon_2500") ?? liveMachines[0];
  const staleName = offeringNameSeller({ name: mythic.name, priceUsd: mythic.priceUsd + 100 });
  const got = mirrorMachineForOffering(catalogMap, staleName, "pokemon_50", undefined);
  yield got?.slug === mythic.slug ? null : { staleName, resolved: String(got?.slug), want: mythic.slug, why: "stale Rip-name misrouted" };
  const legacyGot = mirrorMachineForOffering(catalogMap, "Rip a graded-card pack", "pokemon_50", undefined);
  yield legacyGot?.slug === "pokemon_50" ? null : { resolved: String(legacyGot?.slug), why: "legacy bridge broken for pre-format names" };
  const pinned = mirrorMachineForOffering(catalogMap, "Some other offering", "pokemon_50", "Rip a graded-card pack");
  yield pinned === undefined ? null : { resolved: String(pinned?.slug), why: "ACP_LEGACY_OFFERING pin did not gate the bridge" };
  const dupMap = new Map([
    [offeringNameSeller({ name: "Twin Pack", priceUsd: 50 }), { slug: "twin_a", priceUsd: 50 }],
    [offeringNameSeller({ name: "Twin Pack", priceUsd: 100 }), { slug: "twin_b", priceUsd: 100 }],
  ]);
  const ambiguous = mirrorMachineForOffering(dupMap, offeringNameSeller({ name: "Twin Pack", priceUsd: 75 }), "pokemon_50", undefined);
  yield ambiguous === undefined ? null : { resolved: String(ambiguous?.slug), why: "ambiguous base name guessed a machine" };
});

// D4 — REGISTRATION/RUNTIME NAME HYGIENE: FIXED (ACP-MM-5). offeringName canonicalizes
// (NFC + trim) in BOTH byte-identical copies, so raw-vs-trimmed inputs and NFC-vs-NFD
// accent forms derive the same registered bytes.
runProperty("D4fix offeringName canonicalization (trim + NFC)", "whitespace + unicode drift", function* () {
  const rawName = "Elite Pack Y "; // trailing space, as a hostile /machines row could carry
  const registered = offeringNameScript({ slug: "pokemon_50", name: rawName, priceUsd: 50 }); // script: raw in
  const runtime = offeringNameSeller({ name: rawName.trim(), priceUsd: 50 }); // seller: parseMachine-trimmed in
  yield registered === runtime ? null : { registered, runtime, why: "trim drift" };
  const accented = "Elite Pokémon Pack"; // e-acute base name
  const nfc = offeringNameSeller({ name: accented.normalize("NFC"), priceUsd: 50 });
  const nfd = offeringNameSeller({ name: accented.normalize("NFD"), priceUsd: 50 }); // combining-accent form
  yield nfc === nfd ? null : { nfc: JSON.stringify(nfc), nfd: JSON.stringify(nfd), why: "unicode form drift" };
});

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
