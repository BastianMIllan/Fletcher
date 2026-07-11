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
