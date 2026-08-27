// RIP saga definition — wires the pure ripReducer into the durable engine.
// NO FLOAT: after the deposit confirms, fund_rip SWEEPS + BRIDGES the user's USDC
// Base->Solana (CCTP V2), then the pack is bought with the arrived dollars.

import type { Command, Hex, ListingBuy, RipContext, RipEvent, RipState } from "./types";
import { ripReducer } from "./saga";
import type { SagaDef, StartResult } from "./runner";

export type RipInput = {
  id: string;
  user: { base: Hex };
  machineSlug: string;
  /** bigint in-process; arrives as a decimal STRING over HTTP (JSON has no bigint). */
  pricePaidUsdc: bigint | string;
  gachaCostUsdc: bigint | string;
  vaultRecipient: string; // our Solana vault (CC altRecipient)
  turbo?: boolean; // user's per-rip turbo choice (auto-sell a Common for cash)
  listing?: ListingBuy; // set => buy this specific CC marketplace card instead of a random pack
  via?: string; // rip source tag — "x" when started by the X bot (for the activity feed)
  gift?: boolean; // set => deposit parks at awaiting_open until the recipient opens (gift pack)
  giftPayer?: Hex; // the buyer — refunds always go here, never to the (later) recipient
  referrer?: Hex; // referral gacha: pay this creator 1% of the pack price on completion
  referralFeeUsdc?: bigint | string; // that 1%, in 6-dec base units (arrives as a string over HTTP)
  payLane?: "fletcher"; // set by the SERVER (never trusted from the client) after quote validation
  fletcherAmountWei?: bigint | string; // quoted $FLETCHER deposit, 18-dec wei (string over HTTP)
  fletcherQuoteId?: string;
};

export const ripSaga: SagaDef<RipState, RipContext, RipEvent, RipInput> = {
  kind: "rip",

  start(input): StartResult<RipState, RipContext> {
    // BOUNDARY COERCION (load-bearing): the frontend posts amounts as JSON strings; every
    // downstream consumer (sweep fee math, maxFeeFast, depositForBurn) requires bigint.
    // A string sneaking through here crashed the first mainnet rip with
    // "Cannot mix BigInt and other types".
    const ctx: RipContext = {
      id: input.id,
      user: input.user,
      machineSlug: input.machineSlug,
      pricePaidUsdc: BigInt(input.pricePaidUsdc),
      gachaCostUsdc: BigInt(input.gachaCostUsdc),
      vaultRecipient: input.vaultRecipient,
      turbo: input.turbo,
      listing: input.listing,
      via: input.via,
      gift: input.gift,
      giftPayer: input.giftPayer,
      referrer: input.referrer,
      referralFeeUsdc: input.referralFeeUsdc !== undefined ? BigInt(input.referralFeeUsdc) : undefined,
      payLane: input.payLane === "fletcher" ? "fletcher" : undefined,
      fletcherAmountWei: input.fletcherAmountWei !== undefined ? BigInt(input.fletcherAmountWei) : undefined,
      fletcherQuoteId: input.fletcherQuoteId,
      startedAt: Date.now(),
    };
    return { id: input.id, state: "await_deposit", ctx, commands: [{ kind: "WATCH_DEPOSIT", sagaId: input.id }] };
  },

  reduce: ripReducer,

  failEvent: (step, reason, permanent) => ({ type: "STEP_FAILED", step, reason, permanent }),

  resumeCommands(state, ctx): Command[] {
    switch (state) {
      case "await_deposit":
        return [{ kind: "WATCH_DEPOSIT", sagaId: ctx.id }];
      case "awaiting_open":
        return []; // a gift parked until the recipient opens it — driven by an external REDEEM
      case "fund_rip":
        return [{ kind: "FUND_RIP", sagaId: ctx.id, amount: ctx.gachaCostUsdc }];
      case "gacha_purchasing":
        return [
          ctx.listing
            ? { kind: "BUY_LISTING", sagaId: ctx.id, listing: ctx.listing }
            : { kind: "BUY_GACHA", sagaId: ctx.id, machineSlug: ctx.machineSlug, vaultRecipient: ctx.vaultRecipient, turbo: ctx.turbo },
        ];
      case "minting_mirror":
        return ctx.card ? [{ kind: "MINT_MIRROR", sagaId: ctx.id, to: ctx.user.base, card: ctx.card }] : [];
      case "crediting_user":
        return ctx.card?.autoSoldUsd
          ? [{ kind: "CREDIT_USER", sagaId: ctx.id, to: ctx.user.base, amount: BigInt(Math.round(ctx.card.autoSoldUsd * 1_000_000)) }]
          : [];
      case "refunding":
        return [{ kind: "REFUND_USER", sagaId: ctx.id, to: ctx.user.base, amount: ctx.pricePaidUsdc }];
      case "refunding_swept":
        return [{ kind: "RESOLVE_BUY_FAILURE", sagaId: ctx.id, to: ctx.giftPayer ?? ctx.user.base, bridgeAmount: ctx.gachaCostUsdc, refundAmount: ctx.pricePaidUsdc }];
      default:
        return [];
    }
  },

  terminal(state) {
    if (state === "completed" || state === "refunded" || state === "auto_sold") return "done";
    if (state === "manual_review") return "manual";
    return null;
  },
};
