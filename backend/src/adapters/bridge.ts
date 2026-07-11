// Bridge router — USDC Base<->Solana. Tries an intent bridge (Across/deBridge,
// 1-5s) first and auto-falls back to CCTP V2 (8-20s, Circle-native) so a solver
// outage degrades to "slower", never "stuck". The route taken is reported back.

import type { BridgeRoute, Chain } from "../orchestrator/types";

export interface BridgeRouter {
  bridge(input: { from: Chain; to: Chain; amount: bigint; idemKey: string }): Promise<{ route: BridgeRoute; ref: string }>;
  /** NO-FLOAT rip funding (Base->Solana): burn the user's swept USDC on Base, wait for the
   *  CCTP mint on Solana, and resolve ONLY once the dollars are confirmed on the treasury's
   *  Solana ATA. Distinct from bridge() (which returns at burn) so a caller can't spend on
   *  Solana before the mint lands. Idempotent on idemKey — never double-burns a sagaId. */
  fundRip(input: { amount: bigint; idemKey: string }): Promise<{ route: BridgeRoute; burnRef: string; mintRef: string; available: true }>;
}
