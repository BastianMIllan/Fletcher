// FLETCHPALS — shared constants + minimal ABIs for the /mint page.
//
// The collection is an ERC-721 on Robinhood Chain (chainId 4663): 2,222 Pals, ids 1..2,222,
// with TWO ways to pay — ETH or $FLETCHER. Every held Pal is 1–3 tickets in every hourly
// giveaway (the backend snapshots holders; weighting = tickets by rarity tier, committed
// pre-mint — see PASS_TIERS / PASS_RARITY_PROVENANCE).
//
// PRICES ARE NOT CONSTANTS. Both are owner-settable on-chain at any time, because $FLETCHER
// floats against ETH and the token lane is kept ~20% cheaper. The UI therefore reads
// ethPrice() / fletcherPrice() live and never hardcodes a number — the FALLBACK_* values below
// exist only for the pre-deploy "minting soon" copy, where there is no contract to read.
//
// Same gating pattern as ripLiveConfig: until NEXT_PUBLIC_PASS_ADDRESS is set to the deployed
// contract, passAddr() returns null and the page renders a "minting soon" gate.

/** Fletchpals (ERC-721) on Robinhood Chain. Unset/invalid -> null -> "minting soon". */
export function passAddr(): `0x${string}` | null {
  const a = process.env.NEXT_PUBLIC_PASS_ADDRESS;
  return a && /^0x[0-9a-fA-F]{40}$/.test(a) ? (a as `0x${string}`) : null;
}

/** $FLETCHER ERC-20 on Robinhood Chain (18 decimals) — the token mint currency. */
export const FLETCHER_TOKEN = "0x5f18b02b8320ef1c5b7d7a5a8bad482a767f4716" as const;

export const FLETCHER_DECIMALS = 18;

/** Display-only launch prices for the pre-deploy gate. The live contract is the truth. */
export const FALLBACK_ETH_PRICE = "0.004";
export const FALLBACK_FLETCHER_PRICE = 45_000;

/** Hard cap — token ids 1..2222, sequential, shared by both payment lanes. */
export const PASS_MAX_SUPPLY = 2222;

/** Per-transaction mint bound (contract-enforced; keeps gas sane). No per-wallet cap. */
export const PASS_MAX_PER_TX = 50;

/** The two ways to pay. `key` is what the panel switches on. */
export type PayWith = "eth" | "fletcher";

// ---- rarity tiers ----
// Same mint price for every Pal; rarity is a pre-committed shuffle whose mapping is public from
// so a mint can't be simulated or sniped for rares. Tickets scale 1–3 by tier.

/** The three tiers, rarest last. Counts sum to PASS_MAX_SUPPLY (2,222). */
export const PASS_TIERS = [
  { name: "Common", count: 1555, tickets: 1 },
  { name: "Uncommon", count: 500, tickets: 2 },
  { name: "Mythic", count: 167, tickets: 3 },
] as const;

/** keccak256 commitment to the shuffled rarity manifest + salt, published before mint.
 *  The full mapping and salt are published alongside it; anyone can keccak-check them. */
export const PASS_RARITY_PROVENANCE = "0x8e610cf84f0d6321775147d10e8f6f14f6d2ccbce27cc791edf9ddaaeebcf5be" as const;

// Minimal ERC-20 surface the $FLETCHER lane needs (allowance-check -> approve -> mint).
export const PASS_ERC20_ABI = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "spender", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ type: "bool" }] },
] as const;

// Minimal Fletchpals surface: live supply, both live prices, and the two mints.
// mintWithFletcher's second argument is the highest per-Pal price the minter accepts — the panel
// passes exactly the price it displayed, so a repricing between quote and confirm reverts the tx
// instead of silently charging more against the standing max approval.
export const PASS_ABI = [
  { type: "function", name: "totalSupply", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "ethPrice", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "fletcherPrice", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "mintWithEth", stateMutability: "payable", inputs: [{ name: "qty", type: "uint256" }], outputs: [] },
  {
    type: "function",
    name: "mintWithFletcher",
    stateMutability: "nonpayable",
    inputs: [{ name: "qty", type: "uint256" }, { name: "maxUnitPrice", type: "uint256" }],
    outputs: [],
  },
] as const;
