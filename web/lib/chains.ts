// Multichain registry for the RIP FLOW. FLETCHER launched single-chain on Robinhood; this adds
// Base (and later BSC) as parallel rip venues. Each chain is a self-contained deploy: its own
// worker, Intake/vault, and stablecoin. A chain is only OFFERED when its env is fully set, so
// Base stays invisible until its contracts are deployed and NEXT_PUBLIC_BASE_* are configured.
// Robinhood always comes first (the default), so nothing about the live app changes.
//
// Ancillary Robinhood features (FLETCHPALS mint, staking, grail, hyperpacks, CC marketplace,
// the token pay-lanes) remain Robinhood-only; only the core USDC/USDG rip is multichain in Phase 1.

import type { Chain } from "viem";
import { base as viemBase, bsc as viemBsc } from "viem/chains";
import { robinhoodChain } from "./chain";

export type RipChain = {
  chainId: number;
  chain: Chain; //             viem chain object for wagmi
  name: string;
  short: string; //            picker label
  workerUrl: string; //        the deployed worker for THIS chain
  intakeAddress: `0x${string}`;
  usdcAddress: `0x${string}`; // the stablecoin users deposit on this chain
  stablecoinDecimals: number; // 6 for USDG/Base-USDC, 18 for BSC USDT/USDC
  stablecoinSymbol: string;
  vaultRecipient: string; //   our Solana vault (CC altRecipient) — shared across chains
  explorer: string;
  /** Robinhood carries the token pay-lanes (stocks / $AI / $PONS / $FLETCHER) + all the
   *  ancillary features; other chains launch USDC-only. */
  isHome: boolean;
};

const hex = (v: string | undefined): `0x${string}` | undefined =>
  v && /^0x[0-9a-fA-F]{40}$/.test(v) ? (v as `0x${string}`) : undefined;

function robinhood(): RipChain | null {
  const workerUrl = process.env.NEXT_PUBLIC_WORKER_URL;
  const intakeAddress = hex(process.env.NEXT_PUBLIC_INTAKE_ADDRESS);
  const vaultRecipient = process.env.NEXT_PUBLIC_VAULT_RECIPIENT;
  const usdcAddress = hex(process.env.NEXT_PUBLIC_USDC_ADDRESS) ?? ("0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168" as const);
  if (!workerUrl || !intakeAddress || !vaultRecipient) return null;
  return {
    chainId: robinhoodChain.id, chain: robinhoodChain, name: "Robinhood Chain", short: "Robinhood",
    workerUrl, intakeAddress, usdcAddress, stablecoinDecimals: 6, stablecoinSymbol: "USDG",
    vaultRecipient, explorer: "https://robinhoodchain.blockscout.com", isHome: true,
  };
}

/** A second-chain rip venue, offered only when its worker + intake + vault env are all set. */
function envChain(opts: {
  prefix: string; chain: Chain; name: string; short: string;
  defaultUsdc: `0x${string}`; decimals: number; symbol: string; explorer: string;
}): RipChain | null {
  const e = (k: string) => process.env[`NEXT_PUBLIC_${opts.prefix}_${k}`];
  const workerUrl = e("WORKER_URL");
  const intakeAddress = hex(e("INTAKE_ADDRESS"));
  const vaultRecipient = e("VAULT_RECIPIENT");
  const usdcAddress = hex(e("USDC_ADDRESS")) ?? opts.defaultUsdc;
  if (!workerUrl || !intakeAddress || !vaultRecipient) return null;
  return {
    chainId: opts.chain.id, chain: opts.chain, name: opts.name, short: opts.short,
    workerUrl, intakeAddress, usdcAddress, stablecoinDecimals: opts.decimals, stablecoinSymbol: opts.symbol,
    vaultRecipient, explorer: opts.explorer, isHome: false,
  };
}

/** All rip chains this build offers, Robinhood first (the default). Base/BSC appear only when
 *  their env is configured. */
export function ripChains(): RipChain[] {
  return [
    robinhood(),
    envChain({ prefix: "BASE", chain: viemBase, name: "Base", short: "Base",
      defaultUsdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6, symbol: "USDC", explorer: "https://basescan.org" }),
    envChain({ prefix: "BSC", chain: viemBsc, name: "BNB Chain", short: "BSC",
      defaultUsdc: "0x55d398326f99059fF775485246999027B3197955", decimals: 18, symbol: "USDT", explorer: "https://bscscan.com" }),
  ].filter((c): c is RipChain => c !== null);
}

/** The rip config for a given chain id; defaults to the first offered chain (Robinhood). */
export function ripChainFor(chainId?: number): RipChain | null {
  const chains = ripChains();
  return chains.find((c) => c.chainId === chainId) ?? chains[0] ?? null;
}

export const isMultichain = (): boolean => ripChains().length > 1;
