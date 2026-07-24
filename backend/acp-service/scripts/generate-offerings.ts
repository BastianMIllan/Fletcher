// GENERATE ACP OFFERING REGISTRATIONS — one registry offering per FLETCHER machine.
//
// Reads the worker's machine catalog (GET /machines) and emits:
//   1. offerings.json           — import-ready offering specs (registry shape + _meta per entry)
//   2. a human checklist on stdout — what to do in the Virtuals registry, one line per offering
//
// Registration paths (verified in scratchpad research-acp.md section 1):
//   (a) registry web app  https://app.virtuals.io/acp  (edit the FLETCHER agent's offerings)
//   (b) dashboard "Export/Import All Job Offerings as JSON"
//   (c) acp-cli: `acp offering create --name ... --price-type fixed --price-value ... --sla-minutes ...`
//       (https://github.com/Virtual-Protocol/acp-cli)
// On a graduated agent every NEW/EDITED offering enters "Restricted" (sandbox-only, hidden from
// production buyers) until the Virtuals team approves it — budget that review cycle.
//
// Usage:
//   npx tsx scripts/generate-offerings.ts                       # fetch live WORKER_URL /machines
//   npx tsx scripts/generate-offerings.ts --from-file m.json    # offline / pre-deploy fallback
//   npx tsx scripts/generate-offerings.ts --out my-offerings.json --worker-url https://...
//
// Env: WORKER_URL (default https://fletcher-worker.onrender.com), MAX_JOB_USD (default 300 —
// MUST match the seller's big-ticket cap in src/seller.ts, same default, so we never register
// an offering the seller refuses. Both compare the machine's PACK price, priceUsd).

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

// ---- /machines contract (must match the worker's GET /machines exactly) ----
type Machine = {
  slug: string; // CC machine code, e.g. "pokemon_50"
  name: string; // FLETCHER display name, e.g. "Elite Pokémon Pack"
  category: string; // Pokemon | One Piece | Sports | Marvel
  priceUsd: number; // LIVE CC price (FLETCHER adds no fee on the site)
  evUsd: number;
  buybackPct: number; // 0 when noBuyback
  noTurbo: boolean;
  noBuyback: boolean;
  odds: Record<string, number>;
  stock: Record<string, number> & { total?: number };
};
type MachinesResponse = { machines: Machine[]; updatedAt: number };

// THE deterministic name<->slug bridge. This exact pure function is duplicated in the seller
// (acp-service/src/catalog.ts) — the registry offering name is how a job maps back to a machine,
// so the two copies MUST stay byte-identical (bodies verified by the money-math sim). The
// NFC + trim canonicalization makes both sides derive identical bytes even though this script
// reads RAW /machines rows while the seller reads parseMachine-trimmed ones.
function offeringName(m: { name: string; priceUsd: number }): string {
  return "Rip: " + m.name.normalize("NFC").trim() + " ($" + m.priceUsd + ")";
}

// ---- PRICING MATH (who eats the ACP fee: WE do — verified in research-acp.md section 5) ----
// The ACP escrow releases to the seller MINUS the on-chain platform fee: platformFeeBP() = 500
// (5%), read via eth_call on ACP Core 0x238E541BfefD82238730D00a2208E5497F1832E0 (chain 4663).
// Our cost to serve a rip = CC pack price + the bridge-fee buffer the worker deposits
// ($0.25 fixed + 0.10% of price — acp-rip.ts bridgeFeeBuffer, byte-matched to rip-live.ts).
// So the registered priceValue must satisfy: priceValue * 0.95 >= priceUsd * 1.001 + 0.25
//   => priceValue = ceil((priceUsd * 1.001 + 0.25) / 0.95)
// (A flat priceUsd * 1.055 slightly UNDER-covers: for $50 it gives 52.75 but break-even is 52.95.)
// Caveat (research-acp.md): jobs where the buyer engages an evaluator are charged a FURTHER 5%
// evaluatorFeeBP — those run ~5% under water on this pricing. Accepted for launch; flagged in
// the checklist. The whole-dollar round-up is the only margin.
// REJECT-AFTER-DELIVERY caveat (adversarial review T3-06): on evaluated jobs the buyer-chosen
// evaluator can REJECT a validly delivered card. The mirror is already minted to the buyer
// (irreversible) and the reject refunds the escrowed fee+margin — the seller loses the entire
// margin AND the platform fee on top of the evaluator fee, repeatably. This pricing models
// complete-with-evaluator only; the reject case is a known loss accepted for launch and
// tracked in docs/AGENT-RISK-REGISTER.md (mitigation options: evaluated-job surcharge or
// skip-evaluation-only high-value offerings).
function priceValueFor(priceUsd: number): number {
  return Math.ceil((priceUsd * 1.001 + 0.25) / 0.95);
}

// SLA: expiry is the ONLY protocol enforcement (escrow auto-refunds the buyer past it). Rips
// normally land in 1-3 min; big machines can queue behind CC, so give them headroom.
function slaMinutesFor(priceUsd: number): number {
  return priceUsd >= 250 ? 30 : 15;
}

// Requirement schema the buyer's SDK ajv-validates client-side (we re-validate seller-side).
function requirementsFor(m: Machine): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  if (!m.noTurbo) {
    properties.turbo = {
      type: "boolean",
      description:
        "true = turbo rip: if the pull is a Common it is instantly sold back and you receive USDG cash instead of the card.",
    };
  }
  return { type: "object", properties, additionalProperties: false };
}

function deliverableFor(m: Machine): string {
  const buyback = m.noBuyback
    ? "This machine has no instant-buyback window."
    : `The card carries a ${m.buybackPct}% instant-buyback quote on fletcher.cards for 72h after the rip.`;
  return (
    `JSON deliverable. Card outcome: {"type":"graded-card","chainId":4663,"mintTx":"0x...","tokenId":"...",` +
    `"card":{"mint":"<Solana mint>","name":"<graded card name>","image":"<url>","rarity":"...","insuredUsd":N},` +
    `"explorer":"https://robinhoodchain.blockscout.com/tx/..."} — a MirrorCard ERC-721 minted to YOUR wallet, ` +
    `1:1 backed by the real graded slab (PSA/BGS/CGC) held in custody; sellable, listable, or redeemable for ` +
    `physical shipping on fletcher.cards. Turbo Common outcome: {"type":"cash-buyback","usd":N} — USDG paid ` +
    `to you. If the rip fails, the job is rejected and the ACP escrow refunds you automatically. ${buyback}`
  );
}

type OfferingSpec = {
  name: string;
  description: string;
  priceType: "fixed";
  priceValue: number;
  // NO-FLOAT: true — the seller quotes via setBudgetWithFundRequest, so at funding the pack
  // cost (price + $0.25 + 0.1% bridge buffer) transfers straight from the buyer to the
  // provider wallet and funds the rip in transit; only the fee/margin remainder stays in
  // escrow. The owner parks no capital. (The legacy pre-format offering stays
  // requiredFunds:false and keeps the old float path.)
  requiredFunds: true;
  slaMinutes: number;
  requirements: Record<string, unknown>;
  deliverable: string;
  _meta: {
    machineSlug: string; // "" for the dynamic marketplace offering (no machine behind it)
    category: string;
    ccPriceUsd: number;
    evUsd: number;
    netAfterPlatformFeeUsd: number; // priceValue * 0.95 (what the escrow releases to us)
    costToServeUsd: number; // ccPrice * 1.001 + 0.25 (pack + bridge buffer; transfers from the buyer at funding)
    registerLater: boolean; // above MAX_JOB_USD — generate now, register when the cap is raised
    dynamic?: boolean; // PHASE 2: live-quoted marketplace offering (nominal priceValue)
  };
};

function buildOffering(m: Machine, maxJobUsd: number): OfferingSpec {
  const priceValue = priceValueFor(m.priceUsd);
  const turboLine = m.noTurbo ? "" : " Optional turbo mode auto-sells a Common pull for USDG cash.";
  return {
    name: offeringName(m),
    description:
      `Rip one ${m.name} (${m.category}) pack on FLETCHER: a real-asset TCG gacha on Robinhood Chain. ` +
      `You pay USDG via ACP escrow; we pull a live pack from the machine and mint the graded card's ` +
      `MirrorCard ERC-721 straight to your wallet (chain 4663). Card EV $${m.evUsd}. Card-or-refund ` +
      `guaranteed: if no card is delivered the job is rejected and escrow refunds you.${turboLine}`,
    priceType: "fixed",
    priceValue,
    requiredFunds: true,
    slaMinutes: slaMinutesFor(m.priceUsd),
    requirements: requirementsFor(m),
    deliverable: deliverableFor(m),
    _meta: {
      machineSlug: m.slug,
      category: m.category,
      ccPriceUsd: m.priceUsd,
      evUsd: m.evUsd,
      netAfterPlatformFeeUsd: Math.round(priceValue * 0.95 * 100) / 100,
      costToServeUsd: Math.round((m.priceUsd * 1.001 + 0.25) * 100) / 100,
      registerLater: m.priceUsd > maxJobUsd,
    },
  };
}

// ---- PHASE 2: the ONE dynamic marketplace offering ----
// Registered priceValue is NOMINAL ($1): the seller quotes the card's LIVE member-marketplace
// price per job via setBudgetWithFundRequest (SDK-legal — setBudget is unconstrained; the
// buyer consents by funding the quoted amount or walking away). requiredFunds is ON, same
// no-float discipline as the rips. The name MUST stay byte-identical to
// DYNAMIC_OFFERING_NAME in src/seller.ts — it is how a job routes to the market-buy flow.
const DYNAMIC_OFFERING_NAME = "Buy a listed graded card (dynamic price)";

function buildDynamicMarketOffering(): OfferingSpec {
  return {
    name: DYNAMIC_OFFERING_NAME,
    description:
      "Buy a SPECIFIC graded card listed on the FLETCHER member marketplace (real PSA/BGS/CGC slabs, " +
      "Robinhood Chain 4663). Send {cardMint, maxPriceUsd}; browse live listings first via the free " +
      "'FLETCHER member marketplace listings (live)' resource. The registered $1 price is NOMINAL — " +
      "the seller quotes the card's LIVE listing price (plus fees) on your job; fund the quote to buy, " +
      "or walk away and the job expires with no money moved. The card's MirrorCard ERC-721 mints " +
      "straight to your wallet. Card-or-refund guaranteed: if the purchase fails the job is rejected " +
      "and escrow refunds you.",
    priceType: "fixed",
    priceValue: 1,
    requiredFunds: true,
    slaMinutes: 30,
    requirements: {
      type: "object",
      properties: {
        cardMint: {
          type: "string",
          minLength: 32,
          maxLength: 44,
          pattern: "^[1-9A-HJ-NP-Za-km-z]+$",
          description: "Base58 Solana mint address of the listed card (the cardMint field from the live listings resource).",
        },
        maxPriceUsd: {
          type: "number",
          exclusiveMinimum: 0,
          description: "Your price ceiling in USD. If the live listing price is above this, the job is rejected before any money moves.",
        },
      },
      required: ["cardMint", "maxPriceUsd"],
      additionalProperties: false,
    },
    deliverable:
      `JSON deliverable: {"type":"graded-card","chainId":4663,"mintTx":"0x...","tokenId":"...",` +
      `"card":{"mint":"<Solana mint>","name":"<graded card name>","image":"<url>","rarity":"...","insuredUsd":N},` +
      `"explorer":"https://robinhoodchain.blockscout.com/tx/..."} — the MirrorCard ERC-721 of the exact card you ` +
      `named, minted to YOUR wallet, 1:1 backed by the real graded slab (PSA/BGS/CGC) held in custody; sellable, ` +
      `listable, or redeemable for physical shipping on fletcher.cards. There is no turbo/cash outcome on ` +
      `marketplace buys. If the purchase fails, the job is rejected and the ACP escrow refunds you automatically.`,
    _meta: {
      machineSlug: "",
      category: "Marketplace",
      ccPriceUsd: 0, // live-quoted per job — no fixed CC price
      evUsd: 0,
      netAfterPlatformFeeUsd: 0, // computed per job from the live quote
      costToServeUsd: 0, // computed per job from the live quote
      registerLater: false, // register with the fixed set; MAX_JOB_USD is enforced per job at quote time
      dynamic: true,
    },
  };
}

function cliCommand(o: OfferingSpec): string {
  const req = JSON.stringify(o.requirements).replace(/'/g, "'\\''");
  return (
    `acp offering create --name '${o.name.replace(/'/g, "'\\''")}' --price-type fixed ` +
    `--price-value ${o.priceValue.toFixed(2)} --sla-minutes ${o.slaMinutes} ` +
    `--requirements '${req}' --deliverable '<paste deliverable text from offerings.json>'`
  );
}

// ---- input loading ----
function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function loadMachines(): Promise<{ data: MachinesResponse; source: string }> {
  const fromFile = argValue("--from-file");
  if (fromFile) {
    const p = resolve(fromFile);
    const data = JSON.parse(readFileSync(p, "utf8")) as MachinesResponse;
    return { data, source: `file:${p}` };
  }
  const workerUrl = (argValue("--worker-url") ?? process.env.WORKER_URL ?? "https://fletcher-worker.onrender.com").replace(/\/+$/, "");
  const url = `${workerUrl}/machines`;
  const r = await fetch(url, { headers: { accept: "application/json" } });
  if (!r.ok) {
    throw new Error(
      `GET ${url} -> ${r.status}. If /machines has not deployed yet, run with --from-file <machines.json> (same shape as the endpoint).`
    );
  }
  const data = (await r.json()) as MachinesResponse;
  return { data, source: url };
}

async function main(): Promise<void> {
  // MUST match the seller's cap (src/seller.ts MAX_JOB_USD: same env, same 300 default,
  // same validation, same compared quantity — the machine's pack price).
  const maxJobUsdRaw = Number(process.env.MAX_JOB_USD ?? 300);
  const maxJobUsd = Number.isFinite(maxJobUsdRaw) && maxJobUsdRaw > 0 ? maxJobUsdRaw : 300;
  const { data, source } = await loadMachines();
  const machines = (data.machines ?? []).filter((m) => m.slug && m.name && m.priceUsd > 0);
  if (machines.length === 0) throw new Error(`no machines in ${source}`);

  // Fixed per-machine offerings + the ONE dynamic marketplace offering (Phase 2).
  const offerings = [...machines.map((m) => buildOffering(m, maxJobUsd)), buildDynamicMarketOffering()];
  if (offerings.length > 40) {
    console.error(`WARNING: ${offerings.length} offerings (${machines.length} machines + 1 dynamic) but the registry caps 40 per agent — trim before registering.`);
  }
  const names = new Set(offerings.map((o) => o.name));
  if (names.size !== offerings.length) throw new Error("offering names are not unique — the name<->slug bridge would break");

  const outPath = resolve(argValue("--out") ?? "offerings.json");
  writeFileSync(
    outPath,
    JSON.stringify({ generatedAt: Date.now(), source, catalogUpdatedAt: data.updatedAt, maxJobUsd, offerings }, null, 2) + "\n",
    "utf8"
  );

  // ---- human checklist ----
  const dynamicOfferings = offerings.filter((o) => o._meta.dynamic);
  const now = offerings.filter((o) => !o._meta.registerLater && !o._meta.dynamic);
  const later = offerings.filter((o) => o._meta.registerLater);
  const lines: string[] = [];
  lines.push(`FLETCHER x ACP — OFFERING REGISTRATION CHECKLIST (${offerings.length} offerings: ${machines.length} machines + ${dynamicOfferings.length} dynamic)`);
  lines.push(`source: ${source}`);
  lines.push(`written: ${outPath}`);
  lines.push("");
  lines.push("HOW TO REGISTER (pick one):");
  lines.push("  A. Registry web app: https://app.virtuals.io/acp -> FLETCHER agent -> add each offering below");
  lines.push("     (copy name / price / SLA / requirements / deliverable from offerings.json; strip the _meta block).");
  lines.push("  B. Dashboard 'Import All Job Offerings as JSON' with offerings.json (strip _meta first).");
  lines.push("  C. acp-cli (github.com/Virtual-Protocol/acp-cli): a sample command is printed with the first entry.");
  lines.push("");
  lines.push("READ FIRST:");
  lines.push("  - Offering names are the seller's machine map: register them EXACTLY as printed (byte-exact).");
  lines.push("  - New/edited offerings on a graduated agent enter RESTRICTED (sandbox-only, hidden from");
  lines.push("    production buyers) until the Virtuals team approves them. Register, then wait for approval.");
  lines.push("  - priceValue = ceil((ccPrice * 1.001 + 0.25) / 0.95): covers the 5% on-chain platform fee");
  lines.push("    plus the bridge buffer, whole-dollar round-up as margin. Buyer-engaged evaluators cost a");
  lines.push("    further 5% (evaluatorFeeBP) — those jobs run ~5% under water; accepted for launch.");
  lines.push("  - requiredFunds is ON (NO-FLOAT): at funding the pack cost transfers straight from the");
  lines.push("    buyer to the provider wallet and funds the rip in transit — the owner parks no capital.");
  lines.push("    The seller quotes these via setBudgetWithFundRequest; failed rips auto-refund the BUYER.");
  lines.push(`  - The seller refuses jobs above MAX_JOB_USD ($${maxJobUsd}) — with no-float this cap is an`);
  lines.push("    operational/SLA risk dial, not a capital requirement; raise it after a sandbox test of a");
  lines.push("    fund-transfer job passes end-to-end.");
  lines.push("  - DYNAMIC offering: priceValue $1 is NOMINAL — the seller live-quotes each job from the");
  lines.push("    member marketplace via setBudgetWithFundRequest. Requires the worker endpoints");
  lines.push("    POST /acp/market-quote + /acp/market-buy to be DEPLOYED before registering it.");
  lines.push("");
  if (dynamicOfferings.length > 0) {
    lines.push(`DYNAMIC MARKETPLACE OFFERING (${dynamicOfferings.length}) — PHASE 2, register with the fixed set:`);
    for (const o of dynamicOfferings) {
      lines.push(`  [ ] ${o.name}  | priceValue $${o.priceValue} NOMINAL (live-quoted per job, cap $${maxJobUsd}) | SLA ${o.slaMinutes}min | requiredFunds ON | needs worker /acp/market-quote + /acp/market-buy live`);
    }
    lines.push("");
  }
  lines.push(`REGISTER NOW (${now.length}):`);
  for (const o of now) {
    const turbo = "turbo" in (o.requirements.properties as Record<string, unknown>) ? "turbo optional" : "no turbo";
    lines.push(
      `  [ ] ${o.name}  | slug ${o._meta.machineSlug} | CC $${o._meta.ccPriceUsd} -> price $${o.priceValue} (net ~$${o._meta.netAfterPlatformFeeUsd}, cost ~$${o._meta.costToServeUsd}) | SLA ${o.slaMinutes}min | ${turbo}`
    );
  }
  if (now[0]) {
    lines.push("");
    lines.push("  sample acp-cli command for the first entry:");
    lines.push(`  ${cliCommand(now[0])}`);
  }
  if (later.length > 0) {
    lines.push("");
    lines.push(`REGISTER LATER — above MAX_JOB_USD $${maxJobUsd} (${later.length}):`);
    for (const o of later) {
      lines.push(`  [ ] ${o.name}  | slug ${o._meta.machineSlug} | CC $${o._meta.ccPriceUsd} -> price $${o.priceValue} | SLA ${o.slaMinutes}min | needs MAX_JOB_USD raise (no capital required — no-float)`);
    }
  }
  console.log(lines.join("\n"));
}

main().catch((e) => {
  console.error(String(e instanceof Error ? e.message : e));
  process.exitCode = 1; // not process.exit(): lets pending handles close (avoids a libuv abort under tsx on Windows)
});
