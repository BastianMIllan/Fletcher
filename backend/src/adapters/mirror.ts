// MirrorCard adapter — mint / escrow / return the on-Base ERC-721 that mirrors
// a real Solana card 1:1 (see contracts/MirrorCard.sol).

import type { CardRef, Hex } from "../orchestrator/types";

export interface MirrorNft {
  mint(input: { to: string; card: CardRef; idemKey: string }): Promise<{ tokenId: bigint; txHash: Hex }>;
  /** Lock the user's mirror so it can't move while we sell the real card. */
  escrow(input: { tokenId: bigint; idemKey: string }): Promise<{ txHash: Hex }>;
  /** Hand the mirror back to the user (sale aborted before the card sold). */
  giveBack(input: { tokenId: bigint; to: string; idemKey: string }): Promise<{ txHash: Hex }>;
  /** Direct owner -> buyer transfer (member-resale settlement). The treasury signs as an
   *  allowlisted mover and additionally needs the OWNER's setApprovalForAll (collected at
   *  list time). No-ops if the buyer already owns it (idempotent retry). */
  transferTo(input: { tokenId: bigint; to: string; idemKey: string }): Promise<{ txHash: Hex }>;
}
