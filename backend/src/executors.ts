// Command executors — translate a saga Command into a real side-effect via the
// adapters, and return the resulting domain event(s). Each side-effect gets a
// deterministic idemKey (sagaId:kind) so re-execution after a crash is safe.
//
// NO FLOAT: FUND_RIP bridges the user's swept USDC Base->Solana (the sweep itself
// is done in makeLiveRipExecutor, which holds the Intake adapter), so BUY_GACHA is
// paid with the user's own dollars — never a pot. PAY_USER bridges CC's proceeds.

import type { Command, Hex, MemberBuyContext, MemberBuyEvent, OfferContext, OfferEvent, RipContext, RipEvent, SellContext, SellEvent } from "./orchestrator/types";
import { PermanentError, type Executor } from "./orchestrator/runner";
import type { CcAdapter } from "./adapters/cc";
import type { BridgeRouter } from "./adapters/bridge";
import type { TreasuryWallet } from "./adapters/wallet";
import type { MirrorNft } from "./adapters/mirror";

export type Deps = {
  cc: CcAdapter;
  bridge: BridgeRouter;
  wallet: TreasuryWallet;
  mirror: MirrorNft;
  /** Optional Solana custody check: does our treasury still hold this card NFT? Used as a
   *  last-line guard before RETURN_MIRROR (never hand back a mirror whose backing card sold). */
  custody?: { holdsCard(mint: string): Promise<boolean> };
};

const idem = (cmd: Command): string => `${cmd.sagaId}:${cmd.kind}`;

export function makeRipExecutor(d: Deps): Executor<RipContext, RipEvent> {
  return async (cmd: Command): Promise<RipEvent[]> => {
    switch (cmd.kind) {
      case "WATCH_DEPOSIT":
        // Mock: deposit already present. Real impl watches the Intake contract
        // and DEPOSIT_CONFIRMED arrives later via engine.dispatch().
        return [{ type: "DEPOSIT_CONFIRMED", txHash: `0x${"d".repeat(64)}` as Hex }];
      case "FUND_RIP": {
        // Bridge the user's (already-swept) USDC Base->Solana. Returns ONLY once the
        // mint on Solana is confirmed — so BUY_GACHA spends real, arrived dollars.
        const r = await d.bridge.fundRip({ amount: cmd.amount, idemKey: idem(cmd) });
        return [{ type: "RIP_FUNDED", burnRef: r.burnRef, mintRef: r.mintRef }];
      }
      case "BUY_GACHA": {
        const card = await d.cc.buyAndOpen({ machineSlug: cmd.machineSlug, altRecipient: cmd.vaultRecipient, idemKey: idem(cmd), turbo: cmd.turbo });
        return [{ type: "GACHA_REVEALED", card }];
      }
      case "BUY_LISTING": {
        // Buy a SPECIFIC CC marketplace card with the bridged USDC. Reveals the same way a pack
        // does (treasury now holds the card) → the mirror-mint tail follows.
        const l = cmd.listing;
        const card = await d.cc.buyListing({
          nftAddress: l.nftAddress,
          priceUsd: l.priceUsd,
          currency: l.currency,
          tokenStandard: l.tokenStandard,
          sellerWallet: l.sellerWallet,
          card: l.card,
          idemKey: idem(cmd),
        });
        return [{ type: "GACHA_REVEALED", card }];
      }
      case "MINT_MIRROR": {
        const m = await d.mirror.mint({ to: cmd.to, card: cmd.card, idemKey: idem(cmd) });
        return [{ type: "MIRROR_MINTED", tokenId: m.tokenId, txHash: m.txHash }];
      }
      case "CREDIT_USER": {
        // Turbo auto-sold a Common: CC's buyback USDC is on our Solana treasury. Bridge it
        // Base-side and pay the user from those exact funds — no float (same as PAY_USER).
        await d.bridge.bridge({ from: "solana", to: "base", amount: cmd.amount, idemKey: `${idem(cmd)}:bridge` });
        const r = await d.wallet.sendUsdc({ chain: "base", to: cmd.to, amount: cmd.amount, idemKey: idem(cmd) });
        return [{ type: "USER_CREDITED", txHash: r.txHash }];
      }
      case "REFUND_USER": {
        const r = await d.wallet.sendUsdc({ chain: "base", to: cmd.to, amount: cmd.amount, idemKey: idem(cmd) });
        return [{ type: "REFUND_CONFIRMED", txHash: r.txHash }];
      }
      case "RESOLVE_BUY_FAILURE": {
        // The buy failed after the user's USDC was bridged to Solana. Bridge that exact amount
        // BACK Solana->Base, then refund the user their full payment from those funds (no float,
        // same rail as CREDIT_USER). If CC had actually charged, the Solana ATA is short and the
        // bridge throws -> the saga escalates to manual_review (the genuine human case).
        await d.bridge.bridge({ from: "solana", to: "base", amount: cmd.bridgeAmount, idemKey: `${cmd.sagaId}:refundbridge` });
        const r = await d.wallet.sendUsdc({ chain: "base", to: cmd.to, amount: cmd.refundAmount, idemKey: idem(cmd) });
        return [{ type: "REFUND_CONFIRMED", txHash: r.txHash }];
      }
      default:
        return []; // ALERT_MANUAL and sell-only commands produce no rip event
    }
  };
}

export function makeSellExecutor(d: Deps): Executor<SellContext, SellEvent> {
  return async (cmd: Command): Promise<SellEvent[]> => {
    switch (cmd.kind) {
      case "ESCROW_MIRROR": {
        const r = await d.mirror.escrow({ tokenId: cmd.tokenId, idemKey: idem(cmd) });
        return [{ type: "MIRROR_ESCROWED", txHash: r.txHash }];
      }
      case "BUYBACK_CC": {
        // Sell the real card back to Collector Crypt. CC pays USDC on Solana — this
        // is the money the user's payout is funded from (no float).
        const r = await d.cc.instantBuyback({ cardMint: cmd.cardMint, idemKey: idem(cmd) });
        return [{ type: "BUYBACK_DONE", grossUsdc: r.grossUsdc, sig: r.txHash }];
      }
      case "PAY_USER": {
        // No float: bridge CC's proceeds Solana->Base (backend, invisible to the
        // user), then pay out on Base from those exact funds.
        await d.bridge.bridge({ from: "solana", to: "base", amount: cmd.amount, idemKey: `${idem(cmd)}:bridge` });
        const r = await d.wallet.sendUsdc({ chain: "base", to: cmd.to, amount: cmd.amount, idemKey: idem(cmd) });
        return [{ type: "PAYOUT_CONFIRMED", txHash: r.txHash }];
      }
      case "RETURN_MIRROR": {
        // LAST-LINE GUARD: a buyback whose confirmation timed out can still have LANDED at CC.
        // If the real card already left our Solana custody, returning the mirror would hand the
        // user an NFT backed by nothing while CC's payment sits with us — a human reconciles
        // instead. (Transient RPC errors throw plain Error -> retried; only a confirmed
        // "card is gone" is permanent.)
        if (d.custody && cmd.cardMint) {
          const held = await d.custody.holdsCard(cmd.cardMint);
          if (!held) {
            throw new PermanentError(
              `real card ${cmd.cardMint} is no longer in our custody — the buyback likely landed; do NOT return the mirror, reconcile manually`
            );
          }
        }
        const r = await d.mirror.giveBack({ tokenId: cmd.tokenId, to: cmd.to, idemKey: idem(cmd) });
        return [{ type: "MIRROR_RETURNED", txHash: r.txHash }];
      }
      default:
        return []; // ALERT_MANUAL and rip-only commands produce no sell event
    }
  };
}

export function makeOfferExecutor(d: Deps): Executor<OfferContext, OfferEvent> {
  return async (cmd: Command): Promise<OfferEvent[]> => {
    switch (cmd.kind) {
      case "FUND_OFFER": {
        // Same no-float rail as FUND_RIP: bridge the user's swept USDC Base->Solana (the
        // sweep itself is done in the live wrapper, which holds the Intake adapter).
        const r = await d.bridge.fundRip({ amount: cmd.amount, idemKey: idem(cmd) });
        return [{ type: "OFFER_FUNDED", burnRef: r.burnRef, mintRef: r.mintRef }];
      }
      case "PLACE_OFFER": {
        const r = await d.cc.makeOffer({
          nftAddress: cmd.cardMint,
          ccCardId: cmd.ccCardId,
          priceUsd: cmd.priceUsd,
          sellerWallet: cmd.sellerWallet,
          idemKey: idem(cmd),
        });
        return [{ type: "OFFER_PLACED", txSig: r.txSig }];
      }
      case "CANCEL_CC_OFFER": {
        const r = await d.cc.cancelOffer({ nftAddress: cmd.cardMint, idemKey: idem(cmd) });
        return [{ type: "OFFER_CANCELLED", txSig: r.txSig }];
      }
      case "CREDIT_USER": {
        // Refund leg: bridge the released escrow Solana->Base, pay the user from THOSE funds.
        await d.bridge.bridge({ from: "solana", to: "base", amount: cmd.amount, idemKey: `${idem(cmd)}:bridge` });
        const r = await d.wallet.sendUsdc({ chain: "base", to: cmd.to, amount: cmd.amount, idemKey: idem(cmd) });
        return [{ type: "USER_CREDITED", txHash: r.txHash }];
      }
      case "MINT_MIRROR": {
        const m = await d.mirror.mint({ to: cmd.to, card: cmd.card, idemKey: idem(cmd) });
        return [{ type: "MIRROR_MINTED", tokenId: m.tokenId, txHash: m.txHash }];
      }
      default:
        return []; // WATCH_DEPOSIT (watcher-driven) and ALERT_MANUAL produce no offer event
    }
  };
}

export function makeMemberBuyExecutor(d: Deps): Executor<MemberBuyContext, MemberBuyEvent> {
  return async (cmd: Command): Promise<MemberBuyEvent[]> => {
    switch (cmd.kind) {
      case "CANCEL_CC_LISTING": {
        // FIRST money-affecting step: pull the card off CC's marketplace so an external buyer
        // can't double-buy it while we settle internally. Failure here = nothing moved.
        const r = await d.cc.delistCard({ nftAddress: cmd.cardMint, idemKey: idem(cmd) });
        return [{ type: "CC_LISTING_CANCELLED", txSig: r.txSig }];
      }
      case "TRANSFER_MIRROR": {
        const r = await d.mirror.transferTo({ tokenId: cmd.tokenId, to: cmd.to, idemKey: idem(cmd) });
        return [{ type: "MIRROR_TRANSFERRED", txHash: r.txHash }];
      }
      case "PAY_SELLER": {
        // Base-only: the seller is paid from the buyer's swept deposit. Exactly-once via the
        // pinned-nonce payout store.
        const r = await d.wallet.sendUsdc({ chain: "base", to: cmd.to, amount: cmd.amount, idemKey: idem(cmd) });
        return [{ type: "SELLER_PAID", txHash: r.txHash }];
      }
      case "REFUND_BUYER": {
        const r = await d.wallet.sendUsdc({ chain: "base", to: cmd.to, amount: cmd.amount, idemKey: idem(cmd) });
        return [{ type: "BUYER_REFUNDED", txHash: r.txHash }];
      }
      default:
        return []; // WATCH_DEPOSIT (watcher-driven) and ALERT_MANUAL produce no event
    }
  };
}
