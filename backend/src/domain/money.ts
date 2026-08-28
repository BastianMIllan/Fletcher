// USDC money helpers. All amounts are atomic units (6 decimals) as bigint —
// never floats — so we never lose a cent to rounding in the money path.

export const USDC_DECIMALS = 6;
const UNIT = 1_000_000n;

/** SCALPERS markup — removed. We pass CC's price straight through (no fee). */
export const SCALPERS_FEE_USDC: bigint = 0n;

/** Dollars (number) -> USDC atomic units (bigint). */
export function usdc(dollars: number): bigint {
  return BigInt(Math.round(dollars * 1_000_000));
}

/** Pretty-print atomic USDC as "$1,234.56". */
export function fmtUsdc(atomic: bigint): string {
  const neg = atomic < 0n;
  const a = neg ? -atomic : atomic;
  const whole = (a / UNIT).toString();
  const frac = (a % UNIT).toString().padStart(6, "0").slice(0, 2);
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${neg ? "-" : ""}$${grouped}.${frac}`;
}

/** What the user pays us on Base = CC base price (no markup). */
export function userPriceUsdc(ccBaseUsd: number): bigint {
  return usdc(ccBaseUsd) + SCALPERS_FEE_USDC; // SCALPERS_FEE_USDC is 0 — pass-through
}

/** CC instant buyback is 85% of insured value by default. */
export function buybackQuoteUsdc(insuredUsd: number, pct = 85): bigint {
  return usdc((insuredUsd * pct) / 100);
}

// --- MULTICHAIN decimals ---------------------------------------------------
// All internal accounting is canonical 6-dec (USDC/USDG). Different EVM chains hold the
// stablecoin at different decimals (6 for USDG/Base-USDC, 18 for BSC USDT/USDC), so we convert
// ONLY at the on-chain I/O boundary. factor = 10^(decimals-6): 1 for 6-dec (a perfect no-op, so
// Robinhood/Base are byte-identical to the single-chain build), 1e12 for BSC.

/** 10^(decimals-6). Throws below 6-dec (unsupported — we never lose precision downscaling). */
export function decimalsFactor(decimals: number): bigint {
  if (decimals < 6) throw new Error(`stablecoin decimals ${decimals} < 6 — unsupported`);
  return 10n ** BigInt(decimals - 6);
}

/** Canonical 6-dec amount -> the EVM stablecoin's own units (for deposit/sweep/transfer args). */
export function toChainUnits(canonical6: bigint, decimals: number): bigint {
  return canonical6 * decimalsFactor(decimals);
}

/** An EVM stablecoin amount (in its own decimals) -> canonical 6-dec, truncating any sub-cent
 *  dust toward zero. Truncation is the SAFE direction for the underpayment gate: a deposit that
 *  is a hair under never rounds UP past the declared price. */
export function fromChainUnits(chainAmount: bigint, decimals: number): bigint {
  return chainAmount / decimalsFactor(decimals);
}
