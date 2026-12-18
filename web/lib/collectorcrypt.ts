// ============================================================
// Collector Crypt Gacha API client.
// Gacha host:  https://gacha.collectorcrypt.com  (devnet: dev-gacha.collectorcrypt.com)
// FLETCHER resells the real public Pokémon machines with a flat fee.
// Base prices, odds, stock, EV and pack outcomes all come from CC;
// we add SCALPERS_FEE_USD on top:  user pays = ccBase + $5.
//
// Mock-first: with no API key / offline we fall back to local MACHINES
// (already fee-adjusted) and local openPack so the UI runs. Live = drop-in.
// ============================================================
import type { Machine, MachineOdds, PackResult, Rarity } from "./types";
import { MACHINES, packFeeUsd, openPack } from "./engine";

export const CC_GACHA = process.env.NEXT_PUBLIC_CC_GACHA ?? "https://gacha.collectorcrypt.com";
export const CC_GACHA_DEV = "https://dev-gacha.collectorcrypt.com";
const CC_API_KEY = process.env.CC_API_KEY ?? ""; // x-api-key (required for gacha writes)

// --- READ: GET /api/machines (no auth) → live odds/EV/price/buyback ----------
// Overlays CC's CURRENT numbers onto OUR curated catalog (order, names, art and
// category stay ours; machines CC doesn't list keep their static fallback). This
// is what keeps the gacha page honest: EV moves as cards get pulled/restocked,
// and CC's instant-buyback % differs per machine (85 / 90 / 93) — hardcoded
// copies drifted within days of being written.
// CC marks creator-owned machines `public:false` — hidden from CC's own storefront, but still
// sold keylessly to any address (generatePack returns a real tx; verified live). They must be
// named here or the overlay below skips them and serves the frozen fallback numbers forever.
// pokemon_151 ("151 & Friends"), ev90s_500 (Vintage 90s) and the three $50 sports machines
// are also public:false on CC (verified live) — they sell keylessly like the rest, just
// hidden from CC's own storefront. (soccer_50 and every $100/$250 sport are public.)
const PRIVATE_MACHINES = new Set(["espider_25", "espider_50", "pokemon_151", "ev90s_500", "echarizard_250", "football_50", "baseball_50", "basketball_50"]);

export async function listMachines(): Promise<Machine[]> {
  if (typeof window !== "undefined") return MACHINES; // client renders preloaded
  try {
    const res = await fetch(`${CC_GACHA}/api/machines`, { next: { revalidate: 30 } });
    if (!res.ok) throw new Error(`CC /api/machines ${res.status}`);
    const rows = ((await res.json()) as { machines?: Record<string, any>[] })?.machines;
    if (!Array.isArray(rows)) return MACHINES;
    const live = new Map(rows.filter((r) => r.public || PRIVATE_MACHINES.has(String(r.code))).map((r) => [String(r.code), r]));
    return MACHINES.map((m) => overlayLive(m, live.get(m.slug)));
  } catch {
    return MACHINES; // offline / CC down → static fallback
  }
}

function pct(n: unknown): number {
  return +(((Number(n) || 0) * 100).toFixed(1));
}

// CC machine fields: code, name, price, ev, public, instantBuyback,
//   odds {common,uncommon,rare,epic} (fractions), stock {common,uncommon,rare,epic}
function overlayLive(m: Machine, r: Record<string, any> | undefined): Machine {
  if (!r) return m;
  const base = Number(r.price) || m.basePriceUsd;
  const o = r.odds ?? {};
  const odds: MachineOdds[] = [
    { rarity: "Common", pct: pct(o.common) },
    { rarity: "Uncommon", pct: pct(o.uncommon) },
    { rarity: "Rare", pct: pct(o.rare) },
    { rarity: "Epic", pct: pct(o.epic) },
  ];
  const stockObj = r.stock ?? {};
  const stock = ["common", "uncommon", "rare", "epic"].reduce((s, k) => s + (Number(stockObj[k]) || 0), 0);
  return {
    ...m,
    basePriceUsd: base,
    feeUsd: packFeeUsd(m.slug),
    priceUsd: base + packFeeUsd(m.slug),
    evUsd: Math.round(Number(r.ev) || m.evUsd),
    // A noBuyback machine stays 0% no matter what CC's metadata claims — ev90s_500 reports
    // instantBuyback:90 but its vintage cards are not buyback-eligible; advertising 90% here
    // would promise a payout the sell flow can't deliver.
    buybackPct: m.noBuyback ? 0 : Number(r.instantBuyback) || m.buybackPct,
    stock: stock || m.stock,
    odds: odds.some((x) => x.pct > 0) ? odds : m.odds,
  };
}

// --- WRITE: buy a pack from CC and route the pull to the buyer ---------------
// Live flow (server-side, treasury keypair signs):
//   1) POST {CC_GACHA}/api/generatePack { playerAddress: TREASURY, packType, altPlayerAddress: BUYER }
//        → { memo, transaction }                 // we pay CC the BASE price
//   2) sign(transaction) → POST /api/submitTransaction { signedTransaction }
//   3) POST /api/openPack { memo }               → { rarity, roll, nftWon, points }
//   The card NFT lands in BUYER's wallet (altRecipient). We collected base + $5.
export async function buyAndOpen(machine: Machine, buyerAddress: string): Promise<PackResult> {
  if (!CC_API_KEY) return openPack(machine); // mock — identical shape to /api/openPack
  const gen = await fetch(`${CC_GACHA}/api/generatePack`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": CC_API_KEY },
    body: JSON.stringify({ playerAddress: TREASURY_ADDRESS, packType: machine.slug, altPlayerAddress: buyerAddress }),
  }).then((r) => r.json());
  // ...sign gen.transaction with treasury key, POST /api/submitTransaction, then:
  return (await fetch(`${CC_GACHA}/api/openPack`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": CC_API_KEY },
    body: JSON.stringify({ memo: gen.memo }),
  }).then((r) => r.json())) as PackResult;
}

// CC instant buyback ≈ 85% of insured value (POST /api/buyback)
export function buybackQuote(valueUsd: number, pctOfValue = 0.85): number {
  return +(valueUsd * pctOfValue).toFixed(2);
}

export const TREASURY_ADDRESS = process.env.SCALPERS_TREASURY ?? "ScaLPtReaSuRyWaLLeT1111111111111111111111111";
export { packFeeUsd };
