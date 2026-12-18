// SELL saga definition — wires the pure sellReducer into the durable engine.
// No bridge step: the user is paid from our Base float instantly; selling the
// real card + bridging back is a background treasury job.

import type { Command, Hex, SellContext, SellEvent, SellState } from "./types";
import { sellReducer } from "./saga";
import type { SagaDef, StartResult } from "./runner";

export type SellInput = {
  id: string;
  user: { base: Hex };
  /** bigint in-process; arrives as a decimal STRING over HTTP (JSON has no bigint). */
  mirrorTokenId: bigint | string;
  cardMint: string;
  quoteUsdc: bigint | string; // payout to the user
  cardName?: string; // for the activity feed
};

export const sellSaga: SagaDef<SellState, SellContext, SellEvent, SellInput> = {
  kind: "sell",

  start(input): StartResult<SellState, SellContext> {
    // BOUNDARY COERCION (load-bearing) — same as ripSaga.start: HTTP delivers strings,
    // everything downstream (escrow tokenId, payout math, bridge) requires bigint.
    const mirrorTokenId = BigInt(input.mirrorTokenId);
    const ctx: SellContext = {
      id: input.id,
      user: input.user,
      mirrorTokenId,
      cardMint: input.cardMint,
      quoteUsdc: BigInt(input.quoteUsdc),
      cardName: input.cardName,
      startedAt: Date.now(),
    };
    return {
      id: input.id,
      state: "escrowing_mirror",
      ctx,
      commands: [{ kind: "ESCROW_MIRROR", sagaId: input.id, tokenId: mirrorTokenId }],
    };
  },

  reduce: sellReducer,

  failEvent: (step, reason, permanent) => ({ type: "STEP_FAILED", step, reason, permanent }),

  resumeCommands(state, ctx): Command[] {
    switch (state) {
      case "escrowing_mirror":
        return [{ kind: "ESCROW_MIRROR", sagaId: ctx.id, tokenId: ctx.mirrorTokenId }];
      case "buying_back":
        return [{ kind: "BUYBACK_CC", sagaId: ctx.id, cardMint: ctx.cardMint }];
      case "paying_user":
        return [{ kind: "PAY_USER", sagaId: ctx.id, to: ctx.user.base, amount: ctx.quoteUsdc }];
      case "returning_mirror":
        return [{ kind: "RETURN_MIRROR", sagaId: ctx.id, tokenId: ctx.mirrorTokenId, to: ctx.user.base, cardMint: ctx.cardMint }];
      default:
        return [];
    }
  },

  terminal(state) {
    if (state === "completed" || state === "aborted") return "done";
    if (state === "manual_review") return "manual";
    return null;
  },
};
