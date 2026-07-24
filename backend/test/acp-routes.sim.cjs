// TRACK 2 — HOSTILE HTTP-BOUNDARY SIMULATION for the ACP routes + social-sig probes.
// Originally reproduced 9 defects (F-*); after the fix phase every F-* assertion is inverted:
// it now PROVES the fix holds and guards against regression. Exercises route() directly (no
// port bound, no chain, no CC) with a MOCK AcpProvider whose startFulfill/statusFulfill/
// quoteMarketBuy/startMarketBuy record their inputs and return scripted results, plus
// createHandler() body-parser probes. Pattern mirrors the social-tier harness.
//
// Run:  node test/acp-routes.sim.cjs   (after `npm run build`)
const fs = require("node:fs");
const path = require("node:path");

const DATA = path.join(require("node:os").tmpdir(), "acp-routes-sim-" + Date.now());
fs.mkdirSync(DATA, { recursive: true });
process.env.DATA_DIR = DATA; // before requiring dist modules (social-auth singleton)

const BE = "C:/Users/PC/fletcher-backend";
const { route, createHandler } = require(BE + "/dist/server.js");
const { postStore } = require(BE + "/dist/posts.js");
const { Wallet, id } = require(BE + "/node_modules/ethers");

let pass = 0, fail = 0;
const fixed = [];
function ok(cond, name, extra) {
  if (cond) { pass++; console.log("  ok   " + name); }
  else { fail++; console.log("  FAIL " + name + (extra !== undefined ? " -- " + JSON.stringify(extra) : "")); }
}
// A former finding, now fixed: `cond` = the FIX holds. Failing means the defect regressed.
function fixedOk(cond, id2, name, extra) {
  if (cond) { pass++; fixed.push({ id: id2, name }); console.log("  ok*  [" + id2 + "] " + name + " (fix holds)"); }
  else { fail++; console.log("  FAIL [" + id2 + "] FIX REGRESSED: " + name + (extra !== undefined ? " -- " + JSON.stringify(extra) : "")); }
}

const worker = {}; // ACP routes never touch the worker; the mock provider is the seam.

function makeAcp() {
  const calls = { startFulfill: [], statusFulfill: [], quoteMarketBuy: [], startMarketBuy: [] };
  const armed = new Set();   // simulate acp-rip.ts idempotency (arm once per jobId)
  const armedMb = new Set();
  let script = {};
  const stringifyJob = (j) => (typeof j === "string" ? j : JSON.stringify(j));
  const acp = {
    async startFulfill(input) {
      calls.startFulfill.push(input);
      const key = stringifyJob(input.jobId);
      if (armed.has(key)) return { sagaId: "0xsaga", started: true }; // idempotent replay
      armed.add(key);
      return script.startFulfill ?? { sagaId: "0xsaga", started: true };
    },
    async statusFulfill(jobId) {
      calls.statusFulfill.push(jobId);
      return script.statusFulfill ?? { ok: false, terminal: false, state: "unknown", sagaId: "0xsaga" };
    },
    async quoteMarketBuy(cardMint) {
      calls.quoteMarketBuy.push(cardMint);
      return script.quoteMarketBuy ?? { available: true, priceUsd: 50, source: "cc", name: "Card" };
    },
    async startMarketBuy(input) {
      calls.startMarketBuy.push(input);
      const key = stringifyJob(input.jobId);
      if (armedMb.has(key)) return { sagaId: "0xsaga", started: true, priceUsd: 50 };
      armedMb.add(key);
      return script.startMarketBuy ?? { sagaId: "0xsaga", started: true, priceUsd: 50 };
    },
  };
  return { acp, calls, armed, armedMb, setScript: (s) => (script = s) };
}

// route() positional call — acp lives at arg 11.
function R(method, p, body, acp, search) {
  return route(
    worker,     // 1  worker
    method,     // 2  method
    p,          // 3  path
    body,       // 4  body
    undefined,  // 5  offers
    undefined,  // 6  grail
    undefined,  // 7  hyper
    undefined,  // 8  slabz
    undefined,  // 9  xlinks
    undefined,  // 10 giveaway
    acp,        // 11 acp
    undefined,  // 12 profiles
    undefined,  // 13 stakeRaffle
    search,     // 14 search
    undefined,  // 15 posts
    undefined,  // 16 follows
    undefined   // 17 notifs
  );
}

const TOKEN = "s3cr3t-acp-token";
const GOOD_RECIP = "0x" + "a".repeat(40);
const GOOD_RECIP_CHECKSUM = "0xAbC0000000000000000000000000000000000001";
const ZERO = "0x" + "0".repeat(40);
const GOOD_MINT = "So11111111111111111111111111111111111111112"; // 43-char base58

(async () => {
  // ================= AUTH (fail-closed) =================
  {
    process.env.ACP_FULFILL_TOKEN = TOKEN;
    const { acp } = makeAcp();
    // no token
    let r = await R("POST", "/acp/fulfill", { jobId: "j1", recipient: GOOD_RECIP, machineSlug: "pokemon_25" }, acp);
    ok(r.status === 401, "fulfill no-token -> 401", r.status);
    // wrong token
    r = await R("POST", "/acp/fulfill", { token: "nope", jobId: "j1", recipient: GOOD_RECIP, machineSlug: "pokemon_25" }, acp);
    ok(r.status === 401, "fulfill wrong-token -> 401", r.status);
    // empty-string token
    r = await R("POST", "/acp/fulfill", { token: "", jobId: "j1", recipient: GOOD_RECIP, machineSlug: "pokemon_25" }, acp);
    ok(r.status === 401, "fulfill empty-string token -> 401", r.status);
    // token in query, not body
    r = await R("POST", "/acp/fulfill", { jobId: "j1", recipient: GOOD_RECIP, machineSlug: "pokemon_25" }, acp, "token=" + TOKEN);
    ok(r.status === 401, "fulfill token-in-query (not body) -> 401", r.status);
    // same auth wall on the other three
    r = await R("POST", "/acp/status", { jobId: "j1" }, acp);
    ok(r.status === 401, "status no-token -> 401", r.status);
    r = await R("POST", "/acp/market-quote", { cardMint: GOOD_MINT }, acp);
    ok(r.status === 401, "market-quote no-token -> 401", r.status);
    r = await R("POST", "/acp/market-buy", { jobId: "j1", recipient: GOOD_RECIP, cardMint: GOOD_MINT, maxPriceUsd: 50 }, acp);
    ok(r.status === 401, "market-buy no-token -> 401", r.status);
  }
  {
    // ACP_FULFILL_TOKEN UNSET -> every acp route must fail closed (!expected)
    delete process.env.ACP_FULFILL_TOKEN;
    const { acp } = makeAcp();
    let r = await R("POST", "/acp/fulfill", { token: "anything", jobId: "j1", recipient: GOOD_RECIP, machineSlug: "pokemon_25" }, acp);
    ok(r.status === 401, "fulfill fails CLOSED when ACP_FULFILL_TOKEN unset -> 401", r.status);
    r = await R("POST", "/acp/fulfill", { jobId: "j1", recipient: GOOD_RECIP, machineSlug: "pokemon_25" }, acp);
    ok(r.status === 401, "fulfill (no token field) fails CLOSED when env unset -> 401", r.status);
    r = await R("POST", "/acp/market-buy", { token: "anything", jobId: "j", recipient: GOOD_RECIP, cardMint: GOOD_MINT, maxPriceUsd: 5 }, acp);
    ok(r.status === 401, "market-buy fails CLOSED when env unset -> 401", r.status);
    process.env.ACP_FULFILL_TOKEN = TOKEN;
  }

  // ================= INPUT — /acp/fulfill =================
  {
    const { acp, calls } = makeAcp();
    // recipient variants
    let r = await R("POST", "/acp/fulfill", { token: TOKEN, jobId: "jc", recipient: GOOD_RECIP_CHECKSUM, machineSlug: "pokemon_25" }, acp);
    ok(r.status === 200, "fulfill checksummed recipient accepted -> 200", r.status);
    r = await R("POST", "/acp/fulfill", { token: TOKEN, jobId: "jl", recipient: GOOD_RECIP, machineSlug: "pokemon_25" }, acp);
    ok(r.status === 200, "fulfill lowercase recipient accepted -> 200", r.status);
    r = await R("POST", "/acp/fulfill", { token: TOKEN, jobId: "j39", recipient: "0x" + "a".repeat(39), machineSlug: "pokemon_25" }, acp);
    ok(r.status === 400, "fulfill 39-char recipient -> 400", r.status);
    r = await R("POST", "/acp/fulfill", { token: TOKEN, jobId: "j41", recipient: "0x" + "a".repeat(41), machineSlug: "pokemon_25" }, acp);
    ok(r.status === 400, "fulfill 41-char recipient -> 400", r.status);

    // FIXED: zero-address recipient rejected up front (was: accepted, burned a bridge round-trip)
    r = await R("POST", "/acp/fulfill", { token: TOKEN, jobId: "jz", recipient: ZERO, machineSlug: "pokemon_25" }, acp);
    fixedOk(r.status === 400 && !calls.startFulfill.some((c) => c.recipient === ZERO),
      "F-ZERO-RECIP", "recipient 0x000..0 -> 400, never reaches startFulfill", r.status);

    // FIXED: machineSlug now charset/length-validated like /machine-stock/ (^[a-z0-9_]{1,40}$)
    const evilSlug = "../../../etc/passwd";
    r = await R("POST", "/acp/fulfill", { token: TOKEN, jobId: "jslug", recipient: GOOD_RECIP, machineSlug: evilSlug }, acp);
    fixedOk(r.status === 400 && !calls.startFulfill.some((c) => c.machineSlug === evilSlug),
      "F-SLUG", "path-traversal machineSlug -> 400", r.status);
    const bigSlug = "p".repeat(5000);
    r = await R("POST", "/acp/fulfill", { token: TOKEN, jobId: "jbigslug", recipient: GOOD_RECIP, machineSlug: bigSlug }, acp);
    fixedOk(r.status === 400, "F-SLUG", "5kb machineSlug -> 400 (length cap)", r.status);

    // FIXED: turbo must be a real boolean (string "false" used to flow through and force turbo)
    r = await R("POST", "/acp/fulfill", { token: TOKEN, jobId: "jturbo", recipient: GOOD_RECIP, machineSlug: "pokemon_25", turbo: "false" }, acp);
    fixedOk(r.status === 400 && !calls.startFulfill.some((c) => c.jobId === "jturbo"),
      "F-TURBO", 'turbo:"false" (string) -> 400, never forwarded', r.status);
    r = await R("POST", "/acp/fulfill", { token: TOKEN, jobId: "jturbo2", recipient: GOOD_RECIP, machineSlug: "pokemon_25", turbo: true }, acp);
    ok(r.status === 200 && calls.startFulfill.some((c) => c.jobId === "jturbo2" && c.turbo === true), "turbo:true (boolean) -> 200, forwarded", r.status);
    r = await R("POST", "/acp/fulfill", { token: TOKEN, jobId: "jturbo3", recipient: GOOD_RECIP, machineSlug: "pokemon_25", turbo: false }, acp);
    ok(r.status === 200 && calls.startFulfill.some((c) => c.jobId === "jturbo3" && c.turbo === false), "turbo:false (boolean) -> 200, forwarded", r.status);
    r = await R("POST", "/acp/fulfill", { token: TOKEN, jobId: "jturbo4", recipient: GOOD_RECIP, machineSlug: "pokemon_25" }, acp);
    ok(r.status === 200 && calls.startFulfill.some((c) => c.jobId === "jturbo4" && c.turbo === undefined), "turbo absent -> 200, undefined preserved (default applies downstream)", r.status);

    // FIXED: non-string jobId rejected (arrays/objects used to collapse to one shared sagaId)
    r = await R("POST", "/acp/fulfill", { token: TOKEN, jobId: [], recipient: GOOD_RECIP, machineSlug: "pokemon_25" }, acp);
    fixedOk(r.status === 400 && !calls.startFulfill.some((c) => Array.isArray(c.jobId)),
      "F-JOBID-TYPE", "jobId=[] -> 400, never forwarded", r.status);
    r = await R("POST", "/acp/fulfill", { token: TOKEN, jobId: {}, recipient: GOOD_RECIP, machineSlug: "pokemon_25" }, acp);
    fixedOk(r.status === 400, "F-JOBID-TYPE", "jobId={} -> 400", r.status);
    r = await R("POST", "/acp/fulfill", { token: TOKEN, jobId: "j".repeat(10240), recipient: GOOD_RECIP, machineSlug: "pokemon_25" }, acp);
    fixedOk(r.status === 400, "F-JOBID-TYPE", "10kb jobId -> 400 (256-char cap)", r.status);
    r = await R("POST", "/acp/fulfill", { token: TOKEN, jobId: "j".repeat(256), recipient: GOOD_RECIP, machineSlug: "pokemon_25" }, acp);
    ok(r.status === 200, "256-char jobId (boundary) -> 200", r.status);

    // empty jobId is correctly rejected
    r = await R("POST", "/acp/fulfill", { token: TOKEN, jobId: "", recipient: GOOD_RECIP, machineSlug: "pokemon_25" }, acp);
    ok(r.status === 400, "fulfill empty jobId -> 400", r.status);
    // missing machineSlug rejected
    r = await R("POST", "/acp/fulfill", { token: TOKEN, jobId: "jm", recipient: GOOD_RECIP }, acp);
    ok(r.status === 400, "fulfill missing machineSlug -> 400", r.status);

    // refundTo validation: bad -> 400, zero-address -> 400 (FIXED: used to route refunds to the burn address)
    r = await R("POST", "/acp/fulfill", { token: TOKEN, jobId: "jrf", recipient: GOOD_RECIP, machineSlug: "pokemon_25", refundTo: "0xdead" }, acp);
    ok(r.status === 400, "fulfill malformed refundTo -> 400", r.status);
    r = await R("POST", "/acp/fulfill", { token: TOKEN, jobId: "jrfz", recipient: GOOD_RECIP, machineSlug: "pokemon_25", refundTo: ZERO }, acp);
    fixedOk(r.status === 400 && !calls.startFulfill.some((c) => c.jobId === "jrfz"),
      "F-ZERO-REFUND", "refundTo 0x000..0 -> 400 (buyer refunds can never burn)", r.status);

    // NEW: maxDepositMicro (the no-float deposit cap) — decimal string in, BigInt forwarded
    r = await R("POST", "/acp/fulfill", { token: TOKEN, jobId: "jmd", recipient: GOOD_RECIP, machineSlug: "pokemon_25", refundTo: GOOD_RECIP, maxDepositMicro: "50300000" }, acp);
    const mdCall = calls.startFulfill.find((c) => c.jobId === "jmd");
    ok(r.status === 200 && mdCall && mdCall.maxDepositMicro === 50300000n, "maxDepositMicro '50300000' -> 200, forwarded as BigInt", r.status);
    r = await R("POST", "/acp/fulfill", { token: TOKEN, jobId: "jmd2", recipient: GOOD_RECIP, machineSlug: "pokemon_25", maxDepositMicro: "1e9" }, acp);
    ok(r.status === 400, "maxDepositMicro '1e9' (non-decimal) -> 400", r.status);
    r = await R("POST", "/acp/fulfill", { token: TOKEN, jobId: "jmd3", recipient: GOOD_RECIP, machineSlug: "pokemon_25", maxDepositMicro: 50300000 }, acp);
    ok(r.status === 400, "maxDepositMicro as a number -> 400 (string-only contract)", r.status);
  }

  // ================= INPUT — /acp/market-buy (maxPriceUsd boundary) =================
  {
    const { acp, calls } = makeAcp();
    const base = { token: TOKEN, recipient: GOOD_RECIP, cardMint: GOOD_MINT };
    let r = await R("POST", "/acp/market-buy", { ...base, jobId: "mb0", maxPriceUsd: 0 }, acp);
    ok(r.status === 400, "market-buy maxPriceUsd 0 -> 400", r.status);
    r = await R("POST", "/acp/market-buy", { ...base, jobId: "mbneg", maxPriceUsd: -5 }, acp);
    ok(r.status === 400, "market-buy maxPriceUsd -5 -> 400", r.status);
    r = await R("POST", "/acp/market-buy", { ...base, jobId: "mbnan", maxPriceUsd: NaN }, acp);
    ok(r.status === 400, "market-buy maxPriceUsd NaN -> 400", r.status);
    r = await R("POST", "/acp/market-buy", { ...base, jobId: "mbstr", maxPriceUsd: "50" }, acp);
    ok(r.status === 200, 'market-buy maxPriceUsd "50" (string) coerced -> 200', r.status);
    r = await R("POST", "/acp/market-buy", { ...base, jobId: "mbsmall", maxPriceUsd: 0.001 }, acp);
    ok(r.status === 200, "market-buy maxPriceUsd 0.001 accepted -> 200", r.status);
    r = await R("POST", "/acp/market-buy", { ...base, jobId: "mbe308", maxPriceUsd: 1e308 }, acp);
    ok(r.status === 200, "market-buy maxPriceUsd 1e308 (finite, buyer's own ceiling) -> 200", r.status);

    // FIXED: Infinity rejected (JSON 1e309 parses to Infinity and used to disable the price-cap rail)
    r = await R("POST", "/acp/market-buy", { ...base, jobId: "mbinf", maxPriceUsd: Infinity }, acp);
    fixedOk(r.status === 400 && !calls.startMarketBuy.some((c) => c.jobId === "mbinf"),
      "F-INF-MAXPRICE", "maxPriceUsd Infinity -> 400, never reaches startMarketBuy", r.status);
    ok(JSON.parse('{"v":1e309}').v === Infinity, "1e309 is valid JSON parsing to Infinity (why the guard matters)");
    // zero-address guards on market-buy too
    r = await R("POST", "/acp/market-buy", { ...base, jobId: "mbz", maxPriceUsd: 50, refundTo: ZERO }, acp);
    fixedOk(r.status === 400, "F-ZERO-REFUND", "market-buy refundTo 0x000..0 -> 400", r.status);
    r = await R("POST", "/acp/market-buy", { token: TOKEN, jobId: "mbzr", recipient: ZERO, cardMint: GOOD_MINT, maxPriceUsd: 50 }, acp);
    fixedOk(r.status === 400, "F-ZERO-RECIP", "market-buy recipient 0x000..0 -> 400", r.status);
    // jobId typing on market-buy too
    r = await R("POST", "/acp/market-buy", { ...base, jobId: [null], maxPriceUsd: 50 }, acp);
    fixedOk(r.status === 400, "F-JOBID-TYPE", "market-buy jobId=[null] -> 400", r.status);
    // maxDepositMicro forwarded on market-buy
    r = await R("POST", "/acp/market-buy", { ...base, jobId: "mbmd", maxPriceUsd: 50, maxDepositMicro: "264510000" }, acp);
    const mbmd = calls.startMarketBuy.find((c) => c.jobId === "mbmd");
    ok(r.status === 200 && mbmd && mbmd.maxDepositMicro === 264510000n, "market-buy maxDepositMicro forwarded as BigInt", r.status);
  }

  // ================= INPUT — cardMint validation (market-quote / market-buy) =================
  {
    const { acp } = makeAcp();
    const bad = [
      ["31-char", "1".repeat(31)],
      ["45-char", "1".repeat(45)],
      ["base58 0OIl", "0OIl" + "1".repeat(38)],
      ["SQL-ish", "'; DROP TABLE cards;--"],
      ["path-traversal", "../../secret"],
      ["unicode", "So1111111111111111111111111111111111111111é"],
    ];
    for (const [label, mint] of bad) {
      let r = await R("POST", "/acp/market-quote", { token: TOKEN, cardMint: mint }, acp);
      ok(r.status === 400, "market-quote rejects " + label + " cardMint -> 400", r.status);
      r = await R("POST", "/acp/market-buy", { token: TOKEN, jobId: "x", recipient: GOOD_RECIP, cardMint: mint, maxPriceUsd: 50 }, acp);
      ok(r.status === 400, "market-buy rejects " + label + " cardMint -> 400", r.status);
    }
    let r = await R("POST", "/acp/market-quote", { token: TOKEN, cardMint: GOOD_MINT }, acp);
    ok(r.status === 200, "market-quote valid base58 cardMint -> 200", r.status);
  }

  // ================= SEMANTICS =================
  {
    const m = makeAcp();
    m.setScript({ startMarketBuy: { sagaId: "0xsaga", started: false, priceUsd: 999, error: "price moved above your max" } });
    let r = await R("POST", "/acp/market-buy", { token: TOKEN, jobId: "sf", recipient: GOOD_RECIP, cardMint: GOOD_MINT, maxPriceUsd: 50 }, m.acp);
    ok(r.status === 400, "market-buy provider started:false -> route 400 (not 200)", r.status);
    ok(r.body && r.body.started === false, "market-buy 400 echoes started:false body", r.body);

    const m2 = makeAcp();
    m2.setScript({ startFulfill: { sagaId: "0xsaga", started: false, error: "acp provider wallet underfunded" } });
    r = await R("POST", "/acp/fulfill", { token: TOKEN, jobId: "sf2", recipient: GOOD_RECIP, machineSlug: "pokemon_25" }, m2.acp);
    ok(r.status === 400, "fulfill provider started:false -> route 400", r.status);
    // the new no-float refusal surfaces the same way
    const m3 = makeAcp();
    m3.setScript({ startFulfill: { sagaId: "0xsaga", started: false, error: "live pack cost exceeds the funded transfer" } });
    r = await R("POST", "/acp/fulfill", { token: TOKEN, jobId: "sf3", recipient: GOOD_RECIP, machineSlug: "pokemon_25", refundTo: GOOD_RECIP, maxDepositMicro: "50300000" }, m3.acp);
    ok(r.status === 400 && /exceeds the funded transfer/.test(String(r.body.error)), "fulfill deposit-cap refusal -> 400 with explicit error", r.body);
  }
  {
    // /acp/status unknown jobId -> route returns 200 with ok:false (poll semantics)
    const m = makeAcp();
    m.setScript({ statusFulfill: { ok: false, terminal: false, state: "unknown", sagaId: "0xsaga" } });
    let r = await R("POST", "/acp/status", { token: TOKEN, jobId: "ghost" }, m.acp);
    ok(r.status === 200 && r.body.state === "unknown", "status unknown jobId -> 200 {ok:false,state:unknown}", r.body);
    r = await R("POST", "/acp/status", { token: TOKEN }, m.acp);
    ok(r.status === 400, "status missing jobId -> 400", r.status);
    r = await R("POST", "/acp/status", { token: TOKEN, jobId: { evil: true } }, m.acp);
    fixedOk(r.status === 400, "F-JOBID-TYPE", "status non-string jobId -> 400", r.status);
  }
  {
    // double-call /acp/fulfill same jobId: route delegates twice, provider arms exactly once
    const m = makeAcp();
    const body = { token: TOKEN, jobId: "dup", recipient: GOOD_RECIP, machineSlug: "pokemon_25" };
    let r1 = await R("POST", "/acp/fulfill", body, m.acp);
    let r2 = await R("POST", "/acp/fulfill", body, m.acp);
    ok(r1.status === 200 && r2.status === 200, "fulfill double-call both 200", [r1.status, r2.status]);
    ok(m.calls.startFulfill.length === 2, "route delegated to startFulfill twice (no route-level dedupe)", m.calls.startFulfill.length);
    ok(m.armed.size === 1, "provider armed exactly once for the duplicate jobId (idempotency preserved)", [...m.armed]);
  }
  {
    // acp not configured
    let r = await R("POST", "/acp/fulfill", { token: TOKEN, jobId: "j", recipient: GOOD_RECIP, machineSlug: "pokemon_25" }, undefined);
    ok(r.status === 400 && /acp not configured/.test(r.body.error), "fulfill with acp undefined -> 400 acp-not-configured", r.body);
    // older provider missing market fns
    const partial = { startFulfill: async () => ({ sagaId: "0x", started: true }), statusFulfill: async () => ({}) };
    r = await R("POST", "/acp/market-buy", { token: TOKEN, jobId: "j", recipient: GOOD_RECIP, cardMint: GOOD_MINT, maxPriceUsd: 5 }, partial);
    ok(r.status === 400 && /market buys not configured/.test(r.body.error), "market-buy on legacy provider (no startMarketBuy) -> 400", r.body);
  }

  // ================= SOCIAL SIG TIER =================
  {
    const posts = postStore(DATA);
    const socialR = (method, p, body, search) =>
      route(worker, method, p, body, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, search, posts, undefined, undefined);
    const key = new Wallet("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
    const W = key.address.toLowerCase();
    const other = new Wallet("0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba");

    // (a) signature REPLAY with a different body -> content-hash binding rejects
    let ts = Date.now();
    const sigForHello = await key.signMessage(`FLETCHER: post ${id("hello")} ts ${ts}`);
    let r = await socialR("POST", "/post", { wallet: W, text: "hello", ts, sig: sigForHello });
    ok(r.status === 200 && r.body.post.verified === true, "social: signed post 'hello' -> verified 200", r.status);
    // replay the SAME sig+ts but change text
    r = await socialR("POST", "/post", { wallet: W, text: "goodbye", ts, sig: sigForHello });
    ok(r.status === 401, "social: replay sig over different body -> 401 (content-hash bound)", r.status);

    // (b) sig from a DIFFERENT wallet than the claimed wallet -> 401
    ts = Date.now();
    const foreignSig = await other.signMessage(`FLETCHER: post ${id("x")} ts ${ts}`);
    r = await socialR("POST", "/post", { wallet: W, text: "x", ts, sig: foreignSig });
    ok(r.status === 401, "social: sig from a different wallet than claimed -> 401", r.status);

    // (c) ts window: just-inside accepted, just-outside rejected
    const fresh = postStore(path.join(DATA, "b")); fs.mkdirSync(path.join(DATA, "b"), { recursive: true });
    const socialR2 = (method, p, body) =>
      route(worker, method, p, body, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "", fresh, undefined, undefined);
    let tIn = Date.now() - (10 * 60_000 - 3000); // 9m57s ago (inside +-10m)
    r = await socialR2("POST", "/post", { wallet: W, text: "inwin", ts: tIn, sig: await key.signMessage(`FLETCHER: post ${id("inwin")} ts ${tIn}`) });
    ok(r.status === 200, "social: ts 9m57s old (inside window) -> 200", r.status);
    let tOut = Date.now() - (10 * 60_000 + 3000); // 10m03s ago (outside)
    r = await socialR2("POST", "/post", { wallet: W, text: "outwin", ts: tOut, sig: await key.signMessage(`FLETCHER: post ${id("outwin")} ts ${tOut}`) });
    ok(r.status === 401, "social: ts 10m03s old (outside window) -> 401", r.status);

    // (d) FIXED: a signed post whose text sanitization would ALTER is rejected — the verified
    // badge only ever attests to the exact displayed bytes (was: stored 'a b', signed 'a   b').
    const cw = postStore(path.join(DATA, "c")); fs.mkdirSync(path.join(DATA, "c"), { recursive: true });
    const socialR3 = (method, p, body) =>
      route(worker, method, p, body, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "", cw, undefined, undefined);
    const raw = "a   b"; // 3 spaces -> cleanPostText collapses to "a b"
    ts = Date.now();
    r = await socialR3("POST", "/post", { wallet: W, text: raw, ts, sig: await key.signMessage(`FLETCHER: post ${id(raw)} ts ${ts}`) });
    fixedOk(r.status === 400 && id(raw) !== id("a b"),
      "F-SIG-RAWTEXT", "signed post with sanitization-altering text -> 400 (badge attests displayed bytes only)", r.status);
    // clean text signs and verifies; stored text === signed text
    ts = Date.now();
    r = await socialR3("POST", "/post", { wallet: W, text: "a b", ts, sig: await key.signMessage(`FLETCHER: post ${id("a b")} ts ${ts}`) });
    fixedOk(r.status === 200 && r.body.post.verified === true && r.body.post.text === "a b",
      "F-SIG-RAWTEXT", "pre-sanitized signed post -> verified:true with stored text === signed text", r.body && r.body.post);
    // unsigned posts keep the frictionless clean-up (no signature, sanitization allowed)
    r = await socialR3("POST", "/post", { wallet: other.address.toLowerCase(), text: "u   v" });
    ok(r.status === 200 && r.body.post.text === "u v" && !r.body.post.verified, "unsigned post still sanitized silently (wallet-claim tier untouched)", r.body && r.body.post);
  }

  // ================= BODY PARSER — size caps (createHandler probes) =================
  {
    process.env.ACP_FULFILL_TOKEN = TOKEN;
    const handler = createHandler(worker, () => {});
    const probe = (url, bodyStr, extraHeaders) =>
      new Promise((resolve) => {
        const req = {
          method: "POST",
          url,
          headers: { "content-type": "application/json", ...(extraHeaders ?? {}) },
          async *[Symbol.asyncIterator]() { yield Buffer.from(bodyStr); },
        };
        const res = {
          writeHead(status, headers) { this._status = status; this._headers = headers; },
          end(payload) { resolve({ status: this._status, body: payload }); },
        };
        handler(req, res);
      });

    // FIXED: a 2MB body is refused with 413 before any handler runs (was: fully buffered + parsed)
    const twoMB = "a".repeat(2 * 1024 * 1024);
    let result = await probe("/acp/fulfill", JSON.stringify({ token: "wrong", filler: twoMB }));
    fixedOk(result.status === 413, "F-NO-BODY-CAP", "2MB body -> 413 (was buffered then 401)", result.status);
    // content-length gate refuses before reading a byte
    result = await probe("/acp/fulfill", "{}", { "content-length": String(10 * 1024 * 1024) });
    fixedOk(result.status === 413, "F-NO-BODY-CAP", "declared 10MB content-length -> 413 up front", result.status);
    // normal small bodies still parse (401 = auth wall reached, parser fine)
    result = await probe("/acp/fulfill", JSON.stringify({ token: "wrong" }));
    ok(result.status === 401, "small body still parses -> 401 auth wall", result.status);
    // /profile-media keeps its larger media cap: 1MB body passes the parser (503/4xx from the route, not 413)
    result = await probe("/profile-media", JSON.stringify({ data: "b".repeat(1024 * 1024) }));
    ok(result.status !== 413, "/profile-media 1MB body not blocked by the default cap", result.status);
    // ...but even /profile-media refuses at its 8MB cap
    result = await probe("/profile-media", JSON.stringify({ data: "b".repeat(9 * 1024 * 1024) }));
    fixedOk(result.status === 413, "F-NO-BODY-CAP", "/profile-media 9MB body -> 413 (media cap)", result.status);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  console.log(`\n${fixed.length} fix-holds assertions (formerly reproduced defects):`);
  const seen = new Set();
  for (const f of fixed) { const k = f.id + " " + f.name; if (!seen.has(k)) { seen.add(k); console.log("  - [" + f.id + "] " + f.name); } }
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
