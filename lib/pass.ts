// FLETCHER PASS — shared constants + minimal ABIs for the /mint page.
//
// The Pass is an ERC-721 on Robinhood Chain (chainId 4663): 2,222 total, priced at
// 45,000 $FLETCHER each, paid via fletcher.transferFrom inside mint(). Every held Pass
// is 1–3 tickets in every hourly giveaway (the backend snapshots holders; weighting =
// tickets by rarity tier, committed pre-mint — see PASS_TIERS / PASS_RARITY_PROVENANCE).
//
// Same gating pattern as ripLiveConfig: until NEXT_PUBLIC_PASS_ADDRESS is set to the
// deployed contract, passAddr() returns null and the page renders a "minting soon" gate.

/** FletcherPass (ERC-721) on Robinhood Chain. Unset/invalid -> null -> "minting soon". */
export function passAddr(): `0x${string}` | null {
  const a = process.env.NEXT_PUBLIC_PASS_ADDRESS;
  return a && /^0x[0-9a-fA-F]{40}$/.test(a) ? (a as `0x${string}`) : null;
}

/** $FLETCHER ERC-20 on Robinhood Chain (18 decimals) — the mint currency. */
export const FLETCHER_TOKEN = "0x5f18b02b8320ef1c5b7d7a5a8bad482a767f4716" as const;

export const FLETCHER_DECIMALS = 18;

/** Mint price per Pass: 45,000 $FLETCHER in 18-dec base units. */
export const PASS_PRICE = 45_000n * 10n ** 18n;

/** Whole-token price, for display only ("45,000 $FLETCHER"). */
export const PASS_PRICE_TOKENS = 45_000;

/** Hard cap — token ids 1..2222, sequential. */
export const PASS_MAX_SUPPLY = 2222;

/** Per-transaction mint bound (contract-enforced; keeps gas sane). No per-wallet cap. */
export const PASS_MAX_PER_TX = 50;

// ---- rarity tiers ----
// Same mint price for every Pass; rarity is a pre-committed secret shuffle revealed at
// sellout, so a mint can't be simulated or sniped for rares. Tickets scale 1–3 by tier.

/** The three tiers, rarest last. Counts sum to PASS_MAX_SUPPLY (2,222). */
export const PASS_TIERS = [
  { name: "Common", count: 1555, tickets: 1 },
  { name: "Uncommon", count: 500, tickets: 2 },
  { name: "Mythic", count: 167, tickets: 3 },
] as const;

/** keccak256 commitment to the shuffled rarity manifest + salt, published before mint.
 *  Full mapping + salt go public at sellout; anyone can keccak-check them against this. */
export const PASS_RARITY_PROVENANCE = "0x26a1717b8af75089507837f5ee62485909af8c27dad1b711693afdce0becdbcc" as const;

// Minimal ERC-20 surface the mint flow needs (allowance-check -> approve -> mint).
export const PASS_ERC20_ABI = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "spender", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ type: "bool" }] },
] as const;

// Minimal FletcherPass surface: live supply for the progress bar + the multi-mint.
export const PASS_ABI = [
  { type: "function", name: "totalSupply", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "mint", stateMutability: "nonpayable", inputs: [{ name: "qty", type: "uint256" }], outputs: [] },
] as const;
