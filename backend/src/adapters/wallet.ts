// Treasury wallet — MPC-backed (Turnkey/Privy). Used for Base-side USDC payouts
// (refunds + instant-sell payments). Policy-gated: per-tx / daily caps and an
// allow-list live in the provider, not in this process.

import type { Chain, Hex } from "../orchestrator/types";

export interface TreasuryWallet {
  sendUsdc(input: { chain: Chain; to: string; amount: bigint; idemKey: string }): Promise<{ txHash: Hex }>;
}
