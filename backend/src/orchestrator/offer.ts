// OFFER saga — a user's below-ask bid on a CC-listed card, backed by their own bridged USDC
// in CC's on-chain escrow (no float). Long-lived: `open` persists until the seller accepts
// (the card lands in our custody -> crank fires OFFER_FILLED -> mirror mints) or the user
// cancels (escrow released -> proceeds bridged back -> user refunded).

import type { Command, Hex, OfferContext, OfferEvent, OfferState, Transition } from "./types";
import type { SagaDef, StartResult } from "./runner";

export type OfferInput = {
  id: string;
  user: { base: Hex };
  cardMint: string;
  ccCardId: string;
  priceUsd: number; // the bid in dollars (CC's API unit)
  /** bigint in-process; arrives as a decimal STRING over HTTP (JSON has no bigint). */
  offerUsdc: bigint | string; // deposit = bid + bridge buffer (6-dec base units)
  sellerWallet?: string;
  card?: { name?: string; image?: string; back?: string; insuredUsd?: number };
};

function t(state: OfferState, ctx: OfferContext, commands: Command[] = []): Transition<OfferState, OfferContext> {
  return { state, ctx, commands };
}

export function offerReducer(state: OfferState, ctx: OfferContext, ev: OfferEvent): Transition<OfferState, OfferContext> {
  switch (state) {
    case "await_deposit":
      if (ev.type === "DEPOSIT_CONFIRMED") {
        return t("funding", { ...ctx, deposit: { txHash: ev.txHash } }, [
          { kind: "FUND_OFFER", sagaId: ctx.id, amount: ctx.offerUsdc },
        ]);
      }
      break;

    case "funding":
      if (ev.type === "OFFER_FUNDED") {
        return t("placing", { ...ctx, bridge: { burnRef: ev.burnRef, mintRef: ev.mintRef } }, [
          { kind: "PLACE_OFFER", sagaId: ctx.id, cardMint: ctx.cardMint, ccCardId: ctx.ccCardId, priceUsd: ctx.priceUsd, sellerWallet: ctx.sellerWallet },
        ]);
      }
      // Funds may be mid-bridge — a human resolves; never guess with user money.
      if (ev.type === "STEP_FAILED" && ev.permanent) {
        return t("manual_review", { ...ctx, error: `${ev.step}: ${ev.reason}` }, [
          { kind: "ALERT_MANUAL", sagaId: ctx.id, reason: `OFFER ${ctx.id}: funding failed mid-bridge: ${ev.reason}` },
        ]);
      }
      break;

    case "placing":
      if (ev.type === "OFFER_PLACED") {
        return t("open", { ...ctx, placedSig: ev.txSig }); // crank watches for the fill
      }
      // The user's USDC arrived on Solana but the offer couldn't be placed — send it back.
      if (ev.type === "STEP_FAILED" && ev.permanent) {
        return t("refunding", { ...ctx, error: `${ev.step}: ${ev.reason}` }, [
          { kind: "CREDIT_USER", sagaId: ctx.id, to: ctx.user.base, amount: ctx.offerUsdc },
        ]);
      }
      break;

    case "open":
      if (ev.type === "OFFER_FILLED") {
        // Seller accepted: the card is in our custody. Mint the mirror to the bidder.
        return t("minting_mirror", ctx, [
          {
            kind: "MINT_MIRROR",
            sagaId: ctx.id,
            to: ctx.user.base,
            card: {
              mint: ctx.cardMint,
              name: ctx.card?.name ?? "Graded Card",
              rarity: "Marketplace",
              insuredUsd: ctx.card?.insuredUsd ?? ctx.priceUsd,
              image: ctx.card?.image,
              back: ctx.card?.back,
            },
          },
        ]);
      }
      if (ev.type === "CANCEL_REQUESTED") {
        return t("cancelling", ctx, [{ kind: "CANCEL_CC_OFFER", sagaId: ctx.id, cardMint: ctx.cardMint }]);
      }
      break;

    case "cancelling":
      if (ev.type === "OFFER_CANCELLED") {
        // Escrow released to our Solana wallet -> bridge it back + refund the user.
        return t("refunding", { ...ctx, placedSig: ev.txSig }, [
          { kind: "CREDIT_USER", sagaId: ctx.id, to: ctx.user.base, amount: ctx.offerUsdc },
        ]);
      }
      if (ev.type === "STEP_FAILED" && ev.permanent) {
        return t("manual_review", { ...ctx, error: `${ev.step}: ${ev.reason}` }, [
          { kind: "ALERT_MANUAL", sagaId: ctx.id, reason: `OFFER ${ctx.id}: cancel failed, escrow state unclear: ${ev.reason}` },
        ]);
      }
      break;

    case "refunding":
      if (ev.type === "USER_CREDITED") {
        return t("cancelled", { ...ctx, refund: { txHash: ev.txHash } });
      }
      if (ev.type === "STEP_FAILED" && ev.permanent) {
        return t("manual_review", { ...ctx, error: `${ev.step}: ${ev.reason}` }, [
          { kind: "ALERT_MANUAL", sagaId: ctx.id, reason: `OFFER ${ctx.id}: refund stuck (user is owed ${ctx.offerUsdc}): ${ev.reason}` },
        ]);
      }
      break;

    case "minting_mirror":
      if (ev.type === "MIRROR_MINTED") {
        return t("completed", { ...ctx, mirror: { tokenId: ev.tokenId, txHash: ev.txHash } });
      }
      // The card is OURS and the user paid — never lose it; a human finishes the mint.
      if (ev.type === "STEP_FAILED" && ev.permanent) {
        return t("manual_review", { ...ctx, error: `${ev.step}: ${ev.reason}` }, [
          { kind: "ALERT_MANUAL", sagaId: ctx.id, reason: `OFFER ${ctx.id}: filled but mirror mint stuck: ${ev.reason}` },
        ]);
      }
      break;
  }
  return t(state, ctx); // idempotent replay
}

export const offerSaga: SagaDef<OfferState, OfferContext, OfferEvent, OfferInput> = {
  kind: "offer",

  start(input): StartResult<OfferState, OfferContext> {
    // BOUNDARY COERCION (load-bearing): HTTP delivers strings; the bridge needs bigint.
    const ctx: OfferContext = {
      id: input.id,
      user: input.user,
      cardMint: input.cardMint,
      ccCardId: input.ccCardId,
      priceUsd: Number(input.priceUsd),
      offerUsdc: BigInt(input.offerUsdc),
      sellerWallet: input.sellerWallet,
      card: input.card,
      startedAt: Date.now(),
    };
    return { id: input.id, state: "await_deposit", ctx, commands: [{ kind: "WATCH_DEPOSIT", sagaId: input.id }] };
  },

  reduce: offerReducer,

  failEvent: (step, reason, permanent) => ({ type: "STEP_FAILED", step, reason, permanent }),

  resumeCommands(state, ctx): Command[] {
    switch (state) {
      case "await_deposit":
        return [{ kind: "WATCH_DEPOSIT", sagaId: ctx.id }];
      case "funding":
        return [{ kind: "FUND_OFFER", sagaId: ctx.id, amount: ctx.offerUsdc }];
      case "placing":
        return [{ kind: "PLACE_OFFER", sagaId: ctx.id, cardMint: ctx.cardMint, ccCardId: ctx.ccCardId, priceUsd: ctx.priceUsd, sellerWallet: ctx.sellerWallet }];
      case "open":
        return []; // the maintenance crank watches for the fill
      case "cancelling":
        return [{ kind: "CANCEL_CC_OFFER", sagaId: ctx.id, cardMint: ctx.cardMint }];
      case "refunding":
        return [{ kind: "CREDIT_USER", sagaId: ctx.id, to: ctx.user.base, amount: ctx.offerUsdc }];
      case "minting_mirror":
        return [
          {
            kind: "MINT_MIRROR",
            sagaId: ctx.id,
            to: ctx.user.base,
            card: {
              mint: ctx.cardMint,
              name: ctx.card?.name ?? "Graded Card",
              rarity: "Marketplace",
              insuredUsd: ctx.card?.insuredUsd ?? ctx.priceUsd,
              image: ctx.card?.image,
              back: ctx.card?.back,
            },
          },
        ];
      default:
        return [];
    }
  },

  terminal(state) {
    if (state === "completed" || state === "cancelled") return "done";
    if (state === "manual_review") return "manual";
    return null;
  },
};
