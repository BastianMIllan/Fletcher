// ============================================================
// TOKENIZED STOCKS — pay for a rip, or cash out a sale, in Robinhood Chain
// stock tokens. USDG stays the spine: every saga, the Intake, the bridge and the
// CC purchase remain USDG end to end. Stocks are swapped at the EDGE:
//
//   BUY   stock --(exact-OUTPUT swap)--> exactly N USDG --> Intake.deposit(sagaId, N)
//   SELL  saga pays USDG as today --> optional exact-INPUT swap USDG -> stock
//
// Exact-output on the buy side is load-bearing: the worker matches a deposit by its
// exact amount (price + bridge buffer), so the swap must deliver that number
// precisely. The deposit is byte-identical to a plain USDG rip; nothing downstream
// can tell the difference.
//
// EVERY ADDRESS BELOW WAS VERIFIED ON-CHAIN (2026-08-24), never trusted from a
// symbol search — Robinhood Chain is full of impersonators (loxAAPL, "AAPL Cat",
// 7+ fake "Global Dollar" tokens). Verification trail:
//  · pools: token0/token1/fee/liquidity read from each pool; all from the canonical
//    Uniswap v3 factory 0x1f7d7550B1b028f7571E69A784071F0205FD2EfA.
//  · router: UniversalRouter 0x8876... routes this factory's pools — proven by a
//    settled swap (tx 0xa6158fa5..., WETH/USDG pool, same factory).
//  · quoter: QuoterV2 0x5dEdB1F9... — its .factory() matches; live-tested:
//    exact-out 25.275 USDG cost 0.08126 AAPL (~0.26% over spot, 0 ticks crossed).
//  · Permit2 at the canonical cross-chain address (bytecode present).
// The v4 PoolManager pools for these stocks exist but carry a 90% fee (listing
// artifacts) — never route through them.
// ============================================================

import { ROBINHOOD_CHAIN_ID, ROBINHOOD_USDG } from "./chain";

export const UNIVERSAL_ROUTER = "0x8876789976dEcBfCbBbe364623C63652db8C0904" as const;
export const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3" as const;
export const QUOTER_V2 = "0x5dEdB1F91F5F56177BB4D193aD281b33e4f13098" as const;
export const USDG = ROBINHOOD_USDG;
export const STOCKS_CHAIN_ID = ROBINHOOD_CHAIN_ID;

export type StockToken = {
  symbol: string;
  name: string;
  address: `0x${string}`;
  decimals: number; // all Robinhood stock tokens are 18; USDG is 6
  /** Fee tier of the verified token/USDG v3 pool for a DIRECT single-hop swap.
   *  Ignored when `route` is set (a multi-hop token has no deep direct USDG pool). */
  fee: number;
  /** Per-swap cap in USD. Liquidity guard — above this the UI offers USDG only. */
  maxTradeUsd: number;
  /** Optional MULTI-HOP v3 route to USDG (token -> mid -> USDG) for tokens whose
   *  only deep liquidity is against an intermediate (e.g. WETH), not USDG directly.
   *  Same UniversalRouter V3_SWAP_EXACT_OUT command — just a longer path. */
  route?: { mid: `0x${string}`; feeIn: number; feeOut: number };
  /** Per-token slippage bound (bps). Default DEFAULT_MAX_SLIPPAGE_BPS. Multi-hop /
   *  volatile tokens want more headroom than a single blue-chip hop. */
  slippageBps?: number;
};

/** THE WHITELIST — genuine "<Company> • Robinhood Token" contracts only. */
export const STOCKS: StockToken[] = [
  // pool 0xAae0d815 USDG/AAPL fee 500 (also 0x783C9bbB fee 3000)
  { symbol: "AAPL", name: "Apple",       address: "0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9", decimals: 18, fee: 500,  maxTradeUsd: 2500 },
  // pool 0xf4ACdAEE TSLA/USDG fee 3000
  { symbol: "TSLA", name: "Tesla",       address: "0x322F0929c4625eD5bAd873c95208D54E1c003b2d", decimals: 18, fee: 3000, maxTradeUsd: 2500 },
  // pool 0xd4EB2120 USDG/NVDA fee 500 — the deepest of the five
  { symbol: "NVDA", name: "NVIDIA",      address: "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC", decimals: 18, fee: 500,  maxTradeUsd: 2500 },
  // pool 0xeb60bCD1 USDG/MSFT fee 3000 — thinnest; watch slippage on big tickets
  { symbol: "MSFT", name: "Microsoft",   address: "0xe93237C50D904957Cf27E7B1133b510C669c2e74", decimals: 18, fee: 3000, maxTradeUsd: 1000 },
  // pool 0xa7Bb1AC6 SPY/USDG fee 500
  { symbol: "SPY",  name: "S&P 500 ETF", address: "0x117cc2133c37B721F49dE2A7a74833232B3B4C0C", decimals: 18, fee: 500,  maxTradeUsd: 2500 },
  // ---- added 2026-08-26, same verification bar as the originals ----
  // SPCX — "Space Exploration Technologies Corp. Class A" (Robinhood's tokenized SpaceX;
  // found under its LEGAL name — every token literally named "SpaceX" on this chain is a fake).
  // fee-500 USDG pool holds ~608k USDG; live-quoted $25–$500 exact-out at a flat $138.24/share,
  // 1 tick, ~10 bps buy/sell spread — deeper than AAPL. The only private-markets name on-chain
  // (OpenAI is NOT issued; all "OpenAI" tokens are impersonators — do not add one).
  { symbol: "SPCX", name: "SpaceX",      address: "0x4a0e65a3eccec6dbe60ae065f2e7bb85fae35eea", decimals: 18, fee: 500,  maxTradeUsd: 2500 },
  // AMZN — fee-3000 USDG pool ~36k deep; live-quoted flat ~$260/share $25–$500 both directions.
  { symbol: "AMZN", name: "Amazon",      address: "0x12f190a9f9d7d37a250758b26824b97ce941bf54", decimals: 18, fee: 3000, maxTradeUsd: 2500 },
  // ---- added 2026-08-27, verified on-chain the same way ----
  // AI — "Artificial Inu" (memecoin, $7.5M/day vol, plain 18-dec ERC-20, NO transfer tax —
  // v3 exact-out quotes succeed, which fee-on-transfer tokens can't). Its direct AI/USDG v3
  // pools are near-empty (deep AI/USDG liquidity sits in v4, which we don't route), so it goes
  // AI --1%--> WETH --0.05%--> USDG: both hops deep v3, live-quoted a FLAT ~0.93% over spot
  // from $25 to $250 (near-zero impact at pack sizes). 300 bps slippage for the 2-hop + memecoin
  // volatility. WETH (native wrapper) 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73.
  { symbol: "AI", name: "Artificial Inu", address: "0x2e8c31162b855a2ffa90f6f8634643ad6f111e18", decimals: 18, fee: 0, maxTradeUsd: 2500,
    route: { mid: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73", feeIn: 10000, feeOut: 500 }, slippageBps: 300 },
  // PONS — "Pons" (Robinhood Chain memecoin, ~$5M/day vol, clean 18-dec ERC-20, NO transfer tax:
  // v3 exact-out multihop quotes succeed with a flat ~1.15% overhead $25-$250). Deep PONS/USDG
  // liquidity is v4 (unrouted), so it goes PONS --1%--> WETH --0.05%--> USDG, both hops deep v3.
  { symbol: "PONS", name: "Pons", address: "0x39dbed3a2bd333467115de45665cc57f813c4571", decimals: 18, fee: 0, maxTradeUsd: 2500,
    route: { mid: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73", feeIn: 10000, feeOut: 500 }, slippageBps: 300 },
];

export const stockBySymbol = (sym?: string | null): StockToken | undefined =>
  sym ? STOCKS.find((s) => s.symbol === sym.toUpperCase()) : undefined;

export function canPayWithStock(stock: StockToken, usd: number): boolean {
  return usd > 0 && usd <= stock.maxTradeUsd;
}

/** Slippage bound. On the buy side this caps the INPUT (max stock spent to mint the
 *  exact USDG); on the sell side it floors the OUTPUT. 150 bps default — the live
 *  AAPL quote ran ~26 bps over spot, so 150 clears normal spread with room, and the
 *  swap reverts rather than filling badly, which is the safe failure. */
export const DEFAULT_MAX_SLIPPAGE_BPS = 150;
