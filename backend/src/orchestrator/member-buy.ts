// MEMBER-BUY saga — buying a member's resale settles ENTIRELY on Base: the real card never
// moves (its CC listing is cancelled so it can't double-sell externally), the mirror ERC-721
// transfers seller -> buyer, and the seller is paid directly from the buyer's swept deposit.
// No bridge, no CC purchase, no fees — settles in seconds.
//
// Failure honesty:
//   cancel CC fails  -> nothing moved -> refund the buyer (clean abort; member relists)
//   transfer fails   -> CC listing is gone but ownership unchanged -> refund the buyer,
//                       mark the listing delisted (the member relists with one click)
//   payout fails     -> the buyer HAS the mirror; the seller is owed -> manual review
//                       (never auto-reverse a completed transfer)

import type { Command, Hex, MemberBuyContext, MemberBuyEvent, MemberBuyState, Transition } from "./types";
import type { SagaDef, StartResult } from "./runner";

export type MemberBuyInput = {
  id: string;
  buyer: { base: Hex };
  seller: { base: Hex };
  cardMint: string;
  /** bigint in-process; arrives as a decimal STRING over HTTP (JSON has no bigint). */
  mirrorTokenId: bigint | string;
  priceUsdc: bigint | string; // ask = deposit = payout (6-dec base units)
  card?: { name?: string; image?: string };
};

function t(state: MemberBuyState, ctx: MemberBuyContext, commands: Command[] = []): Transition<MemberBuyState, MemberBuyContext> {
  return { state, ctx, commands };
}

export function memberBuyReducer(
  state: MemberBuyState,
  ctx: MemberBuyContext,
  ev: MemberBuyEvent
): Transition<MemberBuyState, MemberBuyContext> {
  switch (state) {
    case "await_deposit":
      if (ev.type === "DEPOSIT_CONFIRMED") {
        return t("cancelling_cc", { ...ctx, deposit: { txHash: ev.txHash } }, [
          { kind: "CANCEL_CC_LISTING", sagaId: ctx.id, cardMint: ctx.cardMint },
        ]);
      }
      break;

    case "cancelling_cc":
      if (ev.type === "CC_LISTING_CANCELLED") {
        return t("transferring", { ...ctx, ccCancelSig: ev.txSig }, [
          { kind: "TRANSFER_MIRROR", sagaId: ctx.id, tokenId: ctx.mirrorTokenId, to: ctx.buyer.base },
        ]);
      }
      // Nothing moved — clean refund (the deposit was swept to the treasury on Base).
      if (ev.type === "STEP_FAILED" && ev.permanent) {
        return t("refunding", { ...ctx, error: `${ev.step}: ${ev.reason}` }, [
          { kind: "REFUND_BUYER", sagaId: ctx.id, to: ctx.buyer.base, amount: ctx.priceUsdc },
        ]);
      }
      break;

    case "transferring":
      if (ev.type === "MIRROR_TRANSFERRED") {
        return t("paying_seller", { ...ctx, transfer: { txHash: ev.txHash } }, [
          { kind: "PAY_SELLER", sagaId: ctx.id, to: ctx.seller.base, amount: ctx.priceUsdc },
        ]);
      }
      // Ownership unchanged (transfer reverted) — refund. The CC listing is already gone;
      // the worker marks the listing delisted so the member can relist.
      if (ev.type === "STEP_FAILED" && ev.permanent) {
        return t("refunding", { ...ctx, error: `${ev.step}: ${ev.reason}` }, [
          { kind: "REFUND_BUYER", sagaId: ctx.id, to: ctx.buyer.base, amount: ctx.priceUsdc },
        ]);
      }
      break;

    case "paying_seller":
      if (ev.type === "SELLER_PAID") {
        return t("completed", { ...ctx, payout: { txHash: ev.txHash } });
      }
      // The buyer HOLDS the mirror — never reverse it; a human pays the seller.
      if (ev.type === "STEP_FAILED" && ev.permanent) {
        return t("manual_review", { ...ctx, error: `${ev.step}: ${ev.reason}` }, [
          { kind: "ALERT_MANUAL", sagaId: ctx.id, reason: `MEMBER-BUY ${ctx.id}: mirror transferred but seller payout stuck (${ctx.seller.base} owed ${ctx.priceUsdc}): ${ev.reason}` },
        ]);
      }
      break;

    case "refunding":
      if (ev.type === "BUYER_REFUNDED") {
        return t("refunded", { ...ctx, refund: { txHash: ev.txHash } });
      }
      if (ev.type === "STEP_FAILED" && ev.permanent) {
        return t("manual_review", { ...ctx, error: `${ev.step}: ${ev.reason}` }, [
          { kind: "ALERT_MANUAL", sagaId: ctx.id, reason: `MEMBER-BUY ${ctx.id}: refund stuck (buyer ${ctx.buyer.base} owed ${ctx.priceUsdc}): ${ev.reason}` },
        ]);
      }
      break;
  }
  return t(state, ctx); // idempotent replay
}

export const memberBuySaga: SagaDef<MemberBuyState, MemberBuyContext, MemberBuyEvent, MemberBuyInput> = {
  kind: "member-buy",

  start(input): StartResult<MemberBuyState, MemberBuyContext> {
    // BOUNDARY COERCION (load-bearing): HTTP delivers strings; payouts/transfers need bigint.
    const ctx: MemberBuyContext = {
      id: input.id,
      buyer: input.buyer,
      seller: input.seller,
      cardMint: input.cardMint,
      mirrorTokenId: BigInt(input.mirrorTokenId),
      priceUsdc: BigInt(input.priceUsdc),
      card: input.card,
      startedAt: Date.now(),
    };
    return { id: input.id, state: "await_deposit", ctx, commands: [{ kind: "WATCH_DEPOSIT", sagaId: input.id }] };
  },

  reduce: memberBuyReducer,

  failEvent: (step, reason, permanent) => ({ type: "STEP_FAILED", step, reason, permanent }),

  resumeCommands(state, ctx): Command[] {
    switch (state) {
      case "await_deposit":
        return [{ kind: "WATCH_DEPOSIT", sagaId: ctx.id }];
      case "cancelling_cc":
        return [{ kind: "CANCEL_CC_LISTING", sagaId: ctx.id, cardMint: ctx.cardMint }];
      case "transferring":
        return [{ kind: "TRANSFER_MIRROR", sagaId: ctx.id, tokenId: ctx.mirrorTokenId, to: ctx.buyer.base }];
      case "paying_seller":
        return [{ kind: "PAY_SELLER", sagaId: ctx.id, to: ctx.seller.base, amount: ctx.priceUsdc }];
      case "refunding":
        return [{ kind: "REFUND_BUYER", sagaId: ctx.id, to: ctx.buyer.base, amount: ctx.priceUsdc }];
      default:
        return [];
    }
  },

  terminal(state) {
    if (state === "completed" || state === "refunded") return "done";
    if (state === "manual_review") return "manual";
    return null;
  },
};
