// Circle CCTP V2 — shared constants, address helpers, and the attestation client.
// Solana<->Base native USDC by burn-and-mint. V2 ONLY (Solana is V2-only; V1<->V2 are
// not interoperable — see CONTRACTS-REVIEW.md). Verified addresses 2026-06-04.
//
// Flow (either direction): depositForBurn on the SOURCE chain -> poll Circle's V2
// attestation service -> receiveMessage on the DEST chain mints native USDC. The mint
// recipient is fixed in the burn, so a relayer cannot redirect it.

import type { Chain } from "../orchestrator/types";

/** CCTP domain ids (same on mainnet + testnet). */
export const DOMAIN: Record<Chain, number> = { solana: 5, base: 6 };

/** Native USDC (mainnet). */
export const USDC: Record<Chain, string> = {
  solana: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  base: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
};

/** CCTP V2 program/contract addresses (mainnet). */
export const CCTP_V2 = {
  solana: {
    tokenMessengerMinter: "CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe",
    messageTransmitter: "CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC",
  },
  base: {
    tokenMessenger: "0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d",
    messageTransmitter: "0x81D40F21F12A8F0E3252Bccb954D722d4c464B64",
    tokenMinter: "0xfd78EE919681417d192449715b2594ab58f5D002",
  },
} as const;

/** V2 finality thresholds: 2000 = finalized (standard, no fee, ~minutes), 1000 = fast
 *  (soft finality, ~seconds, charges a small relayer fee). The user-facing rip uses FAST so
 *  it feels ~30s; the fee is tiny and passed through to the customer (no float). */
export const FINALITY_FINALIZED = 2000;
export const MAX_FEE_FINALIZED = 0n; // a finalized transfer pays no relayer fast-fee
export const FINALITY_FAST = 1000;
/** maxFee ceiling for a fast transfer: 0.1% + 1 unit. Circle's actual fast fee (~1bp) is well
 *  under it, and the rip's fee buffer (rip-live.ts bridgeFeeBuffer = price/999 + 2) covers it by
 *  construction — so the FULL pack price always survives the bridge. If a route's fee ever
 *  exceeded the cap, CCTP degrades the transfer to FINALIZED (slower) — never a short mint. */
export const maxFeeFast = (amount: bigint): bigint => amount / 1000n + 1n;

/** Circle V2 attestation (iris) API. */
const IRIS_BASE = "https://iris-api.circle.com";

export type Attestation = { message: string; attestation: string };

/** Right-align a 20-byte EVM address into a 32-byte CCTP mintRecipient (hex). */
export function evmToBytes32(addr: string): string {
  const clean = addr.replace(/^0x/, "").toLowerCase().padStart(40, "0");
  return "0x" + "0".repeat(24) + clean;
}

/**
 * Poll Circle's V2 attestation service for a burn tx until the attestation is `complete`.
 * `sourceDomain` is the domain the burn happened on; `txHash` is that burn's tx signature
 * (base58 for Solana, 0x-hex for EVM). Returns the `{ message, attestation }` to submit to
 * `receiveMessage` on the destination chain.
 */
export async function attest(
  sourceDomain: number,
  txHash: string,
  opts: { fetchImpl?: typeof fetch; pollMs?: number; timeoutMs?: number } = {}
): Promise<Attestation> {
  const f = opts.fetchImpl ?? fetch;
  const pollMs = opts.pollMs ?? 3000;
  const timeoutMs = opts.timeoutMs ?? 20 * 60 * 1000; // V2 finalized can take minutes
  const url = `${IRIS_BASE}/v2/messages/${sourceDomain}?transactionHash=${txHash}`;
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    const res = await f(url);
    if (res.ok) {
      const j = (await res.json()) as { messages?: { status?: string; message?: string; attestation?: string }[] };
      const m = j.messages?.[0];
      if (m && m.status === "complete" && m.message && m.attestation && m.attestation !== "PENDING") {
        return { message: m.message, attestation: m.attestation };
      }
    }
    // 404 = Circle hasn't indexed the burn yet; keep polling.
    if (Date.now() > deadline) throw new Error(`CCTP attestation timed out for ${txHash} (domain ${sourceDomain})`);
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/** Minimal ABIs for the EVM (Base) CCTP V2 legs. */
export const TOKEN_MESSENGER_V2_ABI = [
  // depositForBurn(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold)
  "function depositForBurn(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold) external returns (uint64 nonce)",
];
export const MESSAGE_TRANSMITTER_V2_ABI = [
  "function receiveMessage(bytes calldata message, bytes calldata attestation) external returns (bool)",
];
export const ERC20_ABI = [
  "function approve(address spender, uint256 amount) external returns (bool)",
  "function allowance(address owner, address spender) external view returns (uint256)",
  "function balanceOf(address) external view returns (uint256)",
];
