// Live MirrorCard adapter — drives the on-Base ERC-721 via ethers v6.
//
//   mint     -> MirrorCard.mint(to, solanaMint)         (operator-gated)
//   escrow   -> transferFrom(owner -> treasury)          (treasury is a mover)
//   giveBack -> transferFrom(treasury -> user)           (re-syncs owner on Solana)
//
// The contract enforces the gating; this adapter just calls it with the
// treasury signer. Idempotency: mint is naturally idempotent (the contract
// rejects a second mirror of the same Solana mint) — on that revert we recover
// the already-minted tokenId so a post-crash retry returns the same id instead
// of failing. Escrow/giveBack are no-ops if the token is already where we want.

import { Contract, type Signer } from "ethers";
import { PublicKey } from "@solana/web3.js";
import type { CardRef, Hex } from "../orchestrator/types";
import type { MirrorNft } from "./mirror";
import { isMintRedeemed } from "../redeem-guards";

// The slice of MirrorCard we call, typed explicitly so strict mode doesn't trip
// on ethers' dynamic (possibly-undefined) method proxy.
type Tx = { wait(): Promise<{ hash: string }> };
interface MirrorContract {
  tokenOfMint(b32: string): Promise<bigint>;
  ownerOf(id: bigint): Promise<string>;
  mint(to: string, b32: string): Promise<Tx>;
  transferFrom(from: string, to: string, id: bigint): Promise<Tx>;
}

export type MirrorLiveConfig = {
  /** Connected ethers Signer for the MirrorCard OPERATOR (mint) + treasury (transfers). */
  signer: Signer;
  /** Deployed MirrorCard address. */
  address: string;
  /** MirrorCard ABI (from the hardhat artifact). */
  abi: ReadonlyArray<unknown>;
  /** Treasury address that custodies escrowed mirrors (must be a MirrorCard `mover`). */
  treasury: string;
  /** SettlementDesk address — when set, ALL transfers route through desk.move() and users
   *  approve THE DESK (a verified contract), never the treasury EOA. Wallet-security tools
   *  (Blockaid) flag setApprovalForAll to an EOA as a drainer pattern — correctly. */
  desk?: string;
};

/** A raw Solana mint (base58 pubkey) -> 0x-prefixed bytes32 for the contract. */
export function solanaMintToBytes32(mint: string): Hex {
  const raw = new PublicKey(mint).toBytes(); // exactly 32 bytes
  let hex = "0x";
  for (const b of raw) hex += b.toString(16).padStart(2, "0");
  return hex as Hex;
}

export function liveMirror(cfg: MirrorLiveConfig): MirrorNft {
  const mc = new Contract(cfg.address, cfg.abi as never, cfg.signer) as unknown as MirrorContract;
  // SettlementDesk (when configured): the verified contract users approve; the treasury
  // operator asks IT to move tokens instead of calling transferFrom as a raw EOA.
  const desk = cfg.desk
    ? (new Contract(cfg.desk, ["function move(uint256 tokenId, address to)"], cfg.signer) as unknown as {
        move(tokenId: bigint, to: string): Promise<Tx>;
      })
    : undefined;

  /** Move a token to `to` via the desk when configured, else direct transferFrom. */
  async function moveToken(tokenId: bigint, from: string, to: string): Promise<{ hash: string }> {
    const tx = desk ? await desk.move(tokenId, to) : await mc.transferFrom(from, to, tokenId);
    return tx.wait();
  }

  async function tokenIdOf(card: CardRef): Promise<bigint> {
    const b32 = solanaMintToBytes32(card.mint);
    return (await mc.tokenOfMint(b32)) as bigint;
  }

  return {
    async mint({ to, card }) {
      const b32 = solanaMintToBytes32(card.mint);
      // Idempotent recovery: if this mint already landed (crash after send),
      // the contract reverts "already mirrored" — return the existing token.
      const existing = (await mc.tokenOfMint(b32)) as bigint;

      // ---- REDEMPTION GUARD — runs BEFORE anything, whether or not a prior mirror exists ----
      // This check used to live inside the `existing !== 0n` treasury branch, which silently
      // disarmed it: settling a redemption BURNS the mirror, and the burn clears
      // MirrorCard.tokenOfMint (the reverse map), so a redeemed card reads back as
      // existing == 0n — the "never mirrored" path — and would be freshly minted to the next
      // ripper. The slab is physically in the first person's mailbox; a fresh mirror hands a
      // second person a tradeable claim on it. `redeemedMints` is written at ESCROW (before
      // anything ships) and is independent of chain state, so it is the only thing that still
      // knows the truth after the token is gone. Fail into manual review: a stuck rip is
      // recoverable, a double-claim is not.
      if (isMintRedeemed(card.mint)) {
        const where = existing !== 0n ? `mirror #${existing} still live` : "prior mirror burned (tokenOfMint cleared)";
        throw new Error(
          `mint conflict: ${card.mint} was physically redeemed (${where}) — CC should not have re-dealt it; do NOT mint or recycle, reconcile manually`
        );
      }

      if (existing !== 0n) {
        const owner = (await mc.ownerOf(existing)) as string;
        if (owner.toLowerCase() === to.toLowerCase()) {
          return { tokenId: existing, txHash: `0x${"0".repeat(64)}` as Hex };
        }
        if (owner.toLowerCase() === cfg.treasury.toLowerCase()) {
          // NOT recyclable if the slab was physically redeemed — that case already threw above,
          // in the unconditional redemption guard. Recycling assumes the card went BACK to CC
          // (instant-sell) and can legitimately be re-dealt; a redeemed card was burned at CC and
          // posted to someone's house, so it can never be re-dealt. Reaching here means the mint
          // is NOT in `redeemedMints` and the parked mirror really is our inventory.
          //
          // RECYCLED STOCK: the card was instant-sold (its mirror escrowed to the treasury —
          // burns need the ack relay) and CC re-dealt the same card from the machine. The
          // parked mirror is OUR inventory: hand it to the new ripper instead of failing the
          // rip. Direct transferFrom — the treasury owns the token and is a mover (bypasses
          // the state lock), so no desk routing or approval is involved.
          const tx = await mc.transferFrom(cfg.treasury, to, existing);
          const rcpt = await tx.wait();
          return { tokenId: existing, txHash: rcpt.hash as Hex };
        }
        // A real user owns the mirror — a genuine double-mint conflict. Never take it.
        throw new Error(`mint conflict: ${card.mint} already mirrored as #${existing} owned by ${owner}`);
      }
      const tx = await mc.mint(to, b32);
      const rcpt = await tx.wait();
      // Read back the freshly-minted tokenId — but Robinhood RPC nodes can lag the very block they
      // just confirmed (the eth_blockNumber vs block.number skew), so a naive read here can return 0
      // and poison the rip record with a bogus mirror #0, which then reads as "gone" and HIDES the
      // card in the owner's inventory. Retry until the view catches up; NEVER persist a 0 for a mint
      // that landed. If it never resolves, fail into manual_review (recoverable via RETRY_MINT once
      // the node catches up — the on-chain mint is real either way).
      let tokenId = 0n;
      for (let i = 0; i < 10; i++) {
        tokenId = (await mc.tokenOfMint(b32)) as bigint;
        if (tokenId !== 0n) break;
        await new Promise((res) => setTimeout(res, 600));
      }
      if (tokenId === 0n) throw new Error(`mint landed (${rcpt.hash}) but tokenOfMint(${card.mint}) still 0 after retries — RPC lag; will retry`);
      return { tokenId, txHash: rcpt.hash as Hex };
    },

    async escrow({ tokenId }) {
      const owner = (await mc.ownerOf(tokenId)) as string;
      if (owner.toLowerCase() === cfg.treasury.toLowerCase()) {
        return { txHash: `0x${"0".repeat(64)}` as Hex }; // already escrowed
      }
      const rcpt = await moveToken(tokenId, owner, cfg.treasury);
      return { txHash: rcpt.hash as Hex };
    },

    async giveBack({ tokenId, to }) {
      const owner = (await mc.ownerOf(tokenId)) as string;
      if (owner.toLowerCase() === to.toLowerCase()) {
        return { txHash: `0x${"0".repeat(64)}` as Hex }; // already returned
      }
      const rcpt = await moveToken(tokenId, cfg.treasury, to);
      return { txHash: rcpt.hash as Hex };
    },

    async transferTo({ tokenId, to }) {
      // Member-resale settlement: mirror moves owner -> buyer directly (treasury signs as a
      // mover; needs the owner's list-time approval). Reads the owner fresh so a crash-retry
      // after success no-ops instead of reverting.
      const owner = (await mc.ownerOf(tokenId)) as string;
      if (owner.toLowerCase() === to.toLowerCase()) {
        return { txHash: `0x${"0".repeat(64)}` as Hex }; // already with the buyer
      }
      const rcpt = await moveToken(tokenId, owner, to);
      return { txHash: rcpt.hash as Hex };
    },
  };
}
