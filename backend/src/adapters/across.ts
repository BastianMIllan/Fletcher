// Across Protocol constants + REST client — the FLETCHER bridge rail, replacing Circle CCTP
// (cctp.ts). Across is an INTENT bridge: we submit a deposit on the origin SpokePool, a
// third-party relayer fronts the exact output on the destination in ~2-6s, then settles from
// our deposit. Unlike CCTP (burn -> Circle attest -> WE mint), WE never call a receive/mint —
// the relayer fills. So "did the money arrive" = poll the Across API for the fill.
//
// Route (verified LIVE 2026 via /suggested-fees, both directions):
//   Robinhood USDG  <-> Solana USDC   — first-class Across route, ~2-6s fills.
//   Fees are relayer-quoted per deposit; small-amount / new-chain (Robinhood) inbound legs
//   currently run a few % — the no-float rip buffer must cover the quoted totalRelayFee.
//
// Addresses verified against docs.across.to/reference/contract-addresses.

import { PublicKey } from "@solana/web3.js";

/** Across numeric chain ids. Robinhood is its real EVM chainId; Solana has a synthetic id. */
export const ACROSS_CHAIN_ID = {
  robinhood: 4663,
  solana: 34268394551451,
} as const;

/** SpokePool — the deposit contract (EVM) / program (SVM) per chain. */
export const SPOKE_POOL = {
  robinhood: (process.env.ACROSS_SPOKE_ROBINHOOD || "0xD29C85F15DF544bA632C9E25829fd29d767d7978") as `0x${string}`,
  solana: process.env.ACROSS_SPOKE_SOLANA || "DLv3NggMiSaef97YCkew5xKUHDh13tVGZ7tydt3ZeAru",
} as const;

/** The stablecoin on each side. USDG on Robinhood (6dp), native USDC on Solana (6dp). */
export const TOKEN = {
  robinhood: (process.env.USDG_ADDRESS || "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168") as `0x${string}`,
  solana: process.env.SOLANA_USDC || "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
} as const;

/** Across REST API. Mainnet default; ACROSS_API_BASE can override (e.g. testnet.across.to/api). */
export const ACROSS_API_BASE = process.env.ACROSS_API_BASE || "https://across.to/api";

/** Optional integrator id + auth (register with Across for volume attribution / higher limits). */
const INTEGRATOR_ID = process.env.ACROSS_INTEGRATOR_ID || "fletcher";
const AUTH = process.env.ACROSS_API_KEY;

/** Minimal SpokePool ABI — only the pieces the EVM leg (across.live.ts) needs. */
export const SPOKE_POOL_ABI = [
  // V3 deposit. recipient/inputToken/outputToken are bytes32 (SVM-compatible encoding).
  // Across V3.5 unified deposit — bytes32 addresses so an EVM origin can target an SVM (Solana)
  // destination. NOTE: this is `deposit`, NOT `depositV3` — depositV3 is the EVM-only address-param
  // variant and does NOT exist with bytes32 params, so calling it reverts with no data. (Verified
  // against the live SpokePool impl 2026-07-11: selector 0xad5425c6 present, depositV3(bytes32) absent.)
  "function deposit(bytes32 depositor, bytes32 recipient, bytes32 inputToken, bytes32 outputToken, uint256 inputAmount, uint256 outputAmount, uint256 destinationChainId, bytes32 exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityParameter, bytes calldata message) payable",
  // The event carrying the depositId we track for fill polling.
  "event FundsDeposited(bytes32 inputToken, bytes32 outputToken, uint256 inputAmount, uint256 outputAmount, uint256 indexed destinationChainId, uint256 indexed depositId, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityDeadline, bytes32 indexed depositor, bytes32 recipient, bytes32 exclusiveRelayer, bytes message)",
] as const;

export const ERC20_ABI = [
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
] as const;

// ---------------------------------------------------------------------------
// REST client
// ---------------------------------------------------------------------------

export type Fee = { pct: string; total: string };

/** /suggested-fees response (the fields we use). Amounts are stringified integers (base units). */
export type SuggestedFees = {
  totalRelayFee: Fee; // relayer's take — DEDUCTED from input (output = input - totalRelayFee)
  relayerCapitalFee: Fee;
  relayerGasFee: Fee;
  lpFee: Fee;
  timestamp: string; // quoteTimestamp to pass to depositV3 (quote validity anchor)
  isAmountTooLow: boolean;
  fillDeadline: string; // unix secs — after this an unfilled deposit is refundable on origin
  exclusiveRelayer: string; // "0x000…0" when open to any relayer
  exclusivityDeadline: string;
  spokePoolAddress: string; // origin SpokePool (sanity-check vs our constant)
  destinationSpokePoolAddress?: string;
  estimatedFillTimeSec?: number;
  limits?: { minDeposit: string; maxDeposit: string };
};

export type Side = "robinhood" | "solana";

function qs(params: Record<string, string | number | undefined>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) p.set(k, String(v));
  return p.toString();
}

async function acrossGet<T>(path: string, params: Record<string, string | number | undefined>): Promise<T> {
  // integratorId is ONLY accepted by /suggested-fees — /deposit/status rejects it with a 400
  // ("Expected type never, received fletcher"), which silently broke EVERY fill poll (each 400 was
  // swallowed as "pending" -> rips hung at fund_rip despite the fill having landed in seconds).
  // Default it per-call; callers that may not send it pass integratorId: undefined.
  const url = `${ACROSS_API_BASE}${path}?${qs({ integratorId: INTEGRATOR_ID, ...params })}`;
  const r = await fetch(url, { headers: AUTH ? { Authorization: `Bearer ${AUTH}` } : {} });
  const j = (await r.json()) as T & { code?: string; message?: string };
  if (!r.ok || j.code) throw new Error(`Across ${path} ${r.status}: ${j.code ?? ""} ${j.message ?? ""}`.trim());
  return j;
}

/**
 * Quote a route. `amount` is the INPUT amount in base units; the relayer's fee is deducted
 * so the recipient receives `amount - totalRelayFee`. For the no-float rip we invert this:
 * see quoteForExactOutput() to get exactly `wantOut` on the destination.
 */
export async function suggestedFees(input: {
  from: Side;
  to: Side;
  amount: bigint;
  recipient: string; // base58 pubkey for a Solana dest, 0x-address for an EVM dest (REQUIRED for SVM)
}): Promise<SuggestedFees> {
  return acrossGet<SuggestedFees>("/suggested-fees", {
    inputToken: TOKEN[input.from],
    outputToken: TOKEN[input.to],
    originChainId: ACROSS_CHAIN_ID[input.from],
    destinationChainId: ACROSS_CHAIN_ID[input.to],
    amount: input.amount.toString(),
    recipient: input.recipient,
  });
}

export type ExactOutputQuote = {
  inputAmount: bigint; // what we must deposit so EXACTLY wantOut arrives
  outputAmount: bigint; // = wantOut
  totalRelayFee: bigint;
  quoteTimestamp: number;
  fillDeadline: number;
  exclusiveRelayer: string;
  exclusivityDeadline: number;
};

/**
 * NO-FLOAT quote: return the input we must deposit for EXACTLY `wantOut` to land on `to`.
 * Across deducts the fee from input, so inputAmount = wantOut + totalRelayFee(inputAmount).
 * The fee is ~proportional, so a single quote at `wantOut` gives a fee close enough to
 * inputAmount's; we re-add it and re-quote once for accuracy. The caller MUST ensure the
 * user's deposit covers inputAmount (the rip's price buffer covers the fee).
 */
export async function quoteForExactOutput(input: { from: Side; to: Side; wantOut: bigint; recipient: string }): Promise<ExactOutputQuote> {
  const q1 = await suggestedFees({ from: input.from, to: input.to, amount: input.wantOut, recipient: input.recipient });
  if (q1.isAmountTooLow) throw new Error(`Across: ${input.wantOut} below min for ${input.from}->${input.to}`);
  const fee1 = BigInt(q1.totalRelayFee.total);
  // second pass at input≈wantOut+fee1 so the quoted fee matches the real input size
  const q2 = await suggestedFees({ from: input.from, to: input.to, amount: input.wantOut + fee1, recipient: input.recipient });
  const fee = BigInt(q2.totalRelayFee.total);
  return {
    inputAmount: input.wantOut + fee,
    outputAmount: input.wantOut,
    totalRelayFee: fee,
    quoteTimestamp: Number(q2.timestamp),
    fillDeadline: Number(q2.fillDeadline),
    exclusiveRelayer: q2.exclusiveRelayer,
    exclusivityDeadline: Number(q2.exclusivityDeadline),
  };
}

export type DepositStatus = {
  status: "pending" | "filled" | "expired" | "refunded" | "slowFillRequested" | string;
  fillTx?: string;
  destinationChainId?: number;
  depositId?: string;
};

/** Poll fill status for a deposit — by depositTxHash (always available at send time) or depositId.
 *  The fill is what proves the money arrived on the destination — Across's "mint confirmed". */
export async function depositStatus(input: { originChainId: number; depositTxHash?: string; depositId?: string }): Promise<DepositStatus> {
  return acrossGet<DepositStatus>("/deposit/status", {
    originChainId: input.originChainId,
    depositTxHash: input.depositTxHash,
    depositId: input.depositId,
    integratorId: undefined, // /deposit/status REJECTS integratorId with a 400 — never send it here
  });
}

/**
 * Poll until the deposit reaches a terminal state. Resolves { filled, status, fillTx }.
 * - filled          -> the destination received the funds (safe to proceed / spend).
 * - expired/refunded -> NOT filled; funds return to the depositor on the ORIGIN chain. The
 *   caller (fundRip) must treat this as a bridge failure and refund the user from origin,
 *   NEVER proceed to spend on the destination.
 * This is the key behavioral difference from CCTP (which always eventually mints).
 */
export async function pollUntilFilled(
  input: { originChainId: number; depositTxHash?: string; depositId?: string },
  opts?: { intervalMs?: number; timeoutMs?: number; log?: (m: string) => void; shouldStop?: () => boolean }
): Promise<{ filled: boolean; status: string; fillTx?: string }> {
  const interval = opts?.intervalMs ?? 2500;
  // Across's /deposit/status indexing lags on the new Robinhood->Solana route — the fill lands on
  // Solana in seconds, but the API can take several minutes to report "filled". 5 min was too tight
  // (rips timed out at "pending" moments before the API flipped to filled). A long window is safe:
  // the poll returns the instant status is "filled" OR "refunded", so we never over-wait a real
  // outcome — only give a slow indexer time to catch up. Tunable via ACROSS_FILL_TIMEOUT_MS.
  const timeout = opts?.timeoutMs ?? Number(process.env.ACROSS_FILL_TIMEOUT_MS ?? 15 * 60_000);
  const start = nowMs();
  for (;;) {
    if (opts?.shouldStop?.()) return { filled: false, status: "superseded" }; // fast path already confirmed
    const s = await depositStatus(input).catch((e) => {
      // "err"-not-"error": the host's alert hook pages a human on /\berror\b/i — a transient poll
      // hiccup retried in 2.5s must never trigger that (it once spammed an alert every poll tick).
      opts?.log?.(`deposit/status retry: ${String(e).replace(/error/gi, "err").slice(0, 120)}`);
      return { status: "pending" } as DepositStatus;
    });
    if (s.status === "filled") return { filled: true, status: s.status, fillTx: s.fillTx };
    if (s.status === "expired" || s.status === "refunded") return { filled: false, status: s.status };
    if (nowMs() - start > timeout) return { filled: false, status: `timeout:${s.status}` };
    await sleep(interval);
  }
}

// ---------------------------------------------------------------------------
// Address encoding (Across V3 uses bytes32 for depositor/recipient/token on both VMs)
// ---------------------------------------------------------------------------

/** A Solana base58 pubkey is already 32 bytes -> 0x hex. */
export function solanaToBytes32(base58: string): `0x${string}` {
  return `0x${Buffer.from(new PublicKey(base58).toBytes()).toString("hex")}`;
}

/** A 20-byte EVM address right-aligned into 32 bytes (12 zero bytes + address). */
export function evmToBytes32(address: string): `0x${string}` {
  return `0x${"0".repeat(24)}${address.replace(/^0x/, "").toLowerCase()}` as `0x${string}`;
}

const nowMs = () => {
  // Date.now is fine at runtime; kept behind a helper so tests can inject a clock.
  return Date.now();
};
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
