// Pure saga reducers. No I/O, no awaits, no clocks — just
//   (state, ctx, event) -> { state, ctx, commands }.
//
// NO-FLOAT rule (RIP): the user's own USDC is BRIDGED per-rip. The user pays on
// Base -> we sweep + bridge it to Solana (fund_rip) -> buy the pack with it. We
// never front from a pot. (SELL pays the user from CC's buyback proceeds, also
// no float.)
//
// Money-safety invariant:
//   RIP  — clean Intake refunds are possible ONLY before the deposit is swept.
//          Once fund_rip sweeps + bridges, the money is the user's-in-transit on
//          Solana: a later failure escalates to manual_review (retry the buy or
//          bridge-back + refund), NEVER an Intake refund (Intake is now empty).
//          After GACHA_REVEALED a failure escalates (we hold the card).
//   SELL — the user is paid from CC's buyback proceeds, never a float. The
//          return door is open ONLY before CC actually buys the card: if CC
//          declines we hand the mirror back (no charge); but once CC has bought
//          it we can't un-sell, so a stuck payout escalates to a human (we hold
//          CC's money and owe the user) — it never returns an already-sold card.

import type {
  Command,
  RipContext,
  RipEvent,
  RipState,
  SellContext,
  SellEvent,
  SellState,
  Transition,
} from "./types";

function t<S, C>(state: S, ctx: C, commands: Command[] = []): Transition<S, C> {
  return { state, ctx, commands };
}

// ------------------------------- RIP -------------------------------

export function ripReducer(
  state: RipState,
  ctx: RipContext,
  ev: RipEvent
): Transition<RipState, RipContext> {
  switch (state) {
    case "await_deposit":
      // OPERATOR abandoned-deposit refund: the deposit landed ON-CHAIN but the worker missed
      // the confirmation (crash between the event and the dispatch), so the saga slept forever
      // while Intake held the money. The worker enforces an AGE gate (>24h) plus the on-chain
      // held(sagaId) check before dispatching this; the refund has already confirmed on-chain.
      if (ev.type === "INTAKE_REFUNDED" && !ctx.funded && !ctx.card && !ctx.mirror && !ctx.refund) {
        return t("refunded", { ...ctx, refund: { txHash: ev.txHash }, error: undefined });
      }
      if (ev.type === "DEPOSIT_CONFIRMED") {
        // GIFT: the payer funded it, but the pack must not open until the recipient does. Park
        // at awaiting_open with NO commands — nothing is swept or bought until REDEEM. The card
        // is genuinely undetermined until the friend opens it.
        if (ctx.gift) {
          return t("awaiting_open", { ...ctx, deposit: { txHash: ev.txHash } });
        }
        // Paid on Base -> sweep + BRIDGE the user's USDC to Solana (no float).
        return t("fund_rip", { ...ctx, deposit: { txHash: ev.txHash } }, [
          { kind: "FUND_RIP", sagaId: ctx.id, amount: ctx.gachaCostUsdc },
        ]);
      }
      break;

    case "awaiting_open":
      // The recipient opens the gift: NOW the rip runs, and the mirror mints to THEM (user.base
      // becomes the recipient). From here the flow is identical to a normal rip.
      if (ev.type === "REDEEM") {
        return t("fund_rip", { ...ctx, user: { base: ev.recipient } }, [
          { kind: "FUND_RIP", sagaId: ctx.id, amount: ctx.gachaCostUsdc },
        ]);
      }
      // Unopened gift reclaimed (e.g. expiry): the deposit is still intact in Intake (never
      // swept), so refund the payer cleanly. user.base is still the payer here (pre-REDEEM).
      if (ev.type === "GIFT_RECLAIM") {
        return t("refunding", ctx, [{ kind: "REFUND_USER", sagaId: ctx.id, to: ctx.user.base, amount: ctx.pricePaidUsdc }]);
      }
      break;

    case "fund_rip":
      if (ev.type === "RIP_FUNDED") {
        // The user's USDC is now MINTED on Solana -> acquire the card with it. A marketplace
        // listing buys THAT specific card; otherwise rip a random pack. Both reveal a card the
        // treasury now holds, so the downstream (mirror-mint) tail is identical.
        return t("gacha_purchasing", { ...ctx, funded: true, bridge: { burnRef: ev.burnRef, mintRef: ev.mintRef } }, [
          ctx.listing
            ? { kind: "BUY_LISTING", sagaId: ctx.id, listing: ctx.listing }
            : { kind: "BUY_GACHA", sagaId: ctx.id, machineSlug: ctx.machineSlug, vaultRecipient: ctx.vaultRecipient, turbo: ctx.turbo },
        ]);
      }
      // Pre-sweep availability probe failed AND the executor already refunded the intact
      // deposit on-chain — this is a clean, fully-settled outcome, not a human's problem.
      if (ev.type === "STEP_FAILED" && ev.permanent && ev.reason.includes("deposit auto-refunded")) {
        return t("refunded", { ...ctx, error: ev.reason });
      }
      // Sweep/bridge failed. We can't know cleanly whether the deposit was already
      // swept, and a burned-but-pending transfer is resumable (relay crank), never
      // refundable from Base. Escalate; do NOT auto-refund (that would assume the
      // deposit is still in Intake — it may not be).
      if (ev.type === "STEP_FAILED" && ev.permanent) {
        return t("manual_review", { ...ctx, error: ev.reason }, [
          {
            kind: "ALERT_MANUAL",
            sagaId: ctx.id,
            reason: `fund_rip failed for ${ctx.id}: ${ev.reason}. Check Intake (refund if deposit still held) vs the treasury Solana USDC ATA (bridge already minted -> resume buy or bridge-back).`,
          },
        ]);
      }
      break;

    case "gacha_purchasing":
      if (ev.type === "GACHA_REVEALED") {
        // TURBO AUTO-SELL: a Common was instantly sold for cash — NO card to mirror. Key off
        // the authoritative `autoSold` flag, never the dollar amount, so a malformed/zero
        // buyback can never fall through and mint a mirror of a card we don't hold.
        if (ev.card.autoSold) {
          const amount = ev.card.autoSoldUsd ? BigInt(Math.round(ev.card.autoSoldUsd * 1_000_000)) : 0n;
          if (amount > 0n) {
            // Bridge the buyback back to the user on Base (no float; same path as a sell payout).
            return t("crediting_user", { ...ctx, card: ev.card }, [
              { kind: "CREDIT_USER", sagaId: ctx.id, to: ctx.user.base, amount },
            ]);
          }
          // Auto-sold but CC reported no amount — money is in our treasury but we can't size the
          // credit. Escalate (do NOT mint a mirror of a sold card, do NOT credit a guessed sum).
          return t("manual_review", { ...ctx, card: ev.card, error: "turbo buyback with no amount" }, [
            {
              kind: "ALERT_MANUAL",
              sagaId: ctx.id,
              reason: `turbo auto-sold ${ev.card.mint} but CC returned no buyback amount — reconcile the credit owed to the user manually (do NOT mint a mirror).`,
            },
          ]);
        }
        return t("minting_mirror", { ...ctx, card: ev.card }, [
          { kind: "MINT_MIRROR", sagaId: ctx.id, to: ctx.user.base, card: ev.card },
        ]);
      }
      // Buy failed AFTER funding (e.g. CC "Machine is empty" — the machine emptied between the
      // availability probe and the buy). The user's USDC is bridged to our Solana ATA, NOT in
      // Intake, so an Intake refund is impossible. AUTO-REFUND: bridge that exact USDC back
      // Solana->Base and refund the user their full payment — no human, no waiting. (If CC had
      // actually CHARGED, the Solana ATA is short and the bridge fails -> manual_review, the one
      // genuine human case: a card stuck in limbo at CC.)
      if (ev.type === "STEP_FAILED" && ev.permanent) {
        return t("refunding_swept", { ...ctx, error: ev.reason }, [
          { kind: "RESOLVE_BUY_FAILURE", sagaId: ctx.id, to: ctx.giftPayer ?? ctx.user.base, bridgeAmount: ctx.gachaCostUsdc, refundAmount: ctx.pricePaidUsdc },
        ]);
      }
      break;

    case "refunding_swept":
      if (ev.type === "REFUND_CONFIRMED") {
        return t("refunded", { ...ctx, refund: { txHash: ev.txHash } });
      }
      // The bridge-back or the refund payout itself failed permanently. This is the rare
      // genuine human case (CC may have charged -> Solana ATA short -> bridge can't cover it,
      // i.e. a card stuck in limbo). Escalate with the amount owed so it can be reconciled.
      if (ev.type === "STEP_FAILED" && ev.permanent) {
        return t("manual_review", { ...ctx, error: ev.reason }, [
          {
            kind: "ALERT_MANUAL",
            sagaId: ctx.id,
            reason: `auto-refund failed for ${ctx.id}: ${ev.reason}. User paid $${(Number(ctx.pricePaidUsdc) / 1e6).toFixed(2)} and got no card — check the treasury Solana ATA (if CC charged, a card is in limbo) and refund manually.`,
          },
        ]);
      }
      break;

    case "crediting_user":
      if (ev.type === "USER_CREDITED") {
        return t("auto_sold", { ...ctx, refund: { txHash: ev.txHash } });
      }
      // Buyback is in our treasury (Solana) but the credit bridge/pay failed. Money is safe;
      // a human bridges + pays the owed buyback. NEVER strand the user silently.
      if (ev.type === "STEP_FAILED" && ev.permanent) {
        return t("manual_review", { ...ctx, error: ev.reason }, [
          {
            kind: "ALERT_MANUAL",
            sagaId: ctx.id,
            reason: `turbo buyback credit stuck for ${ctx.id}: ${ev.reason}. CC paid ~$${ctx.card?.autoSoldUsd ?? "?"} to the treasury Solana ATA — bridge + pay the user manually.`,
          },
        ]);
      }
      break;

    case "minting_mirror":
      if (ev.type === "MIRROR_MINTED") {
        return t("completed", { ...ctx, mirror: { tokenId: ev.tokenId, txHash: ev.txHash } });
      }
      // CARD ALREADY BOUGHT. Never auto-refund — we hold the real card. Retry
      // the mint; a human can mint manually or sell+settle.
      if (ev.type === "STEP_FAILED" && ev.permanent) {
        return t("manual_review", { ...ctx, error: ev.reason }, [
          {
            kind: "ALERT_MANUAL",
            sagaId: ctx.id,
            reason: `mint failed, real card ${ctx.card?.mint ?? "?"} held in vault: ${ev.reason}`,
          },
        ]);
      }
      break;

    case "refunding":
      if (ev.type === "REFUND_CONFIRMED") {
        return t("refunded", { ...ctx, refund: { txHash: ev.txHash } });
      }
      break;

    case "manual_review":
      // AUTO-HEAL / operator retry: re-attempt the mirror mint once the underlying cause is
      // fixed (e.g. recycled-stock conflict — see mirror.live mint()). Valid ONLY for a
      // mint-stage escalation: we hold a real, un-sold card, no mirror exists, nothing was
      // refunded. We hold the card, so this NEVER refunds.
      if (ev.type === "RETRY_MINT" && ctx.card && !ctx.card.autoSold && !ctx.mirror && !ctx.refund) {
        return t("minting_mirror", { ...ctx, error: undefined }, [
          { kind: "MINT_MIRROR", sagaId: ctx.id, to: ctx.user.base, card: ctx.card },
        ]);
      }
      // AUTO-HEAL a funded-but-no-card escalation (a buy that failed after funding before this
      // auto-refund path existed, or one whose bridge-back failed transiently): bridge the swept
      // USDC back + refund the user. Only when funds were bridged, no card was obtained, and no
      // refund has gone out yet.
      if (ev.type === "AUTO_REFUND" && ctx.funded && !ctx.card && !ctx.mirror && !ctx.refund) {
        return t("refunding_swept", { ...ctx, error: undefined }, [
          { kind: "RESOLVE_BUY_FAILURE", sagaId: ctx.id, to: ctx.giftPayer ?? ctx.user.base, bridgeAmount: ctx.gachaCostUsdc, refundAmount: ctx.pricePaidUsdc },
        ]);
      }
      // AUTO-HEAL a fund-stage escalation FORWARD: FUND_RIP failed at the sweep or (more
      // often) the bridge leg — e.g. the treasury float was momentarily too thin to cover
      // deBridge's margin (2026-08-26 incident). Nothing was funded, no card, no mirror,
      // no refund: re-driving FUND_RIP is safe because the executor's sweep leg is
      // idempotent (an already-swept saga skips straight to the idempotent bridge) and the
      // deBridge adapter resumes a created order rather than double-depositing.
      if (ev.type === "RETRY_FUND" && !ctx.funded && !ctx.card && !ctx.mirror && !ctx.refund) {
        return t("fund_rip", { ...ctx, error: undefined }, [
          { kind: "FUND_RIP", sagaId: ctx.id, amount: ctx.gachaCostUsdc },
        ]);
      }
      // OPERATOR fund-stage refund: FUND_RIP escalated before the sweep executed, so the
      // deposit verifiably never left Intake (the worker checks held(sagaId) > 0 ON-CHAIN
      // before refunding and only dispatches this event AFTER the refund tx confirmed).
      // Strictly the mirror image of AUTO_REFUND: nothing funded, no card, no mirror, no
      // prior refund. The money movement already happened on-chain; this records it.
      if (ev.type === "INTAKE_REFUNDED" && !ctx.funded && !ctx.card && !ctx.mirror && !ctx.refund) {
        return t("refunded", { ...ctx, refund: { txHash: ev.txHash }, error: undefined });
      }
      break;
  }

  return t(state, ctx); // unknown/duplicate event in this state -> no-op (idempotent replay)
}

// ------------------------------- SELL -------------------------------

export function sellReducer(
  state: SellState,
  ctx: SellContext,
  ev: SellEvent
): Transition<SellState, SellContext> {
  switch (state) {
    case "escrowing_mirror":
      if (ev.type === "MIRROR_ESCROWED") {
        // Mirror is locked -> sell the real card back to CC. CC is the counterparty
        // that pays; we front nothing.
        return t("buying_back", { ...ctx, escrow: { txHash: ev.txHash } }, [
          { kind: "BUYBACK_CC", sagaId: ctx.id, cardMint: ctx.cardMint },
        ]);
      }
      // Nothing moved yet (mirror still the user's) -> clean abort. Tag the failing step so
      // the frontend can tell an ESCROW failure apart from a genuine CC buyback decline.
      if (ev.type === "STEP_FAILED" && ev.permanent) {
        return t("aborted", { ...ctx, error: `${ev.step}: ${ev.reason}` });
      }
      break;

    case "buying_back":
      if (ev.type === "BUYBACK_DONE") {
        // NO-FLOAT SAFETY: we pay the user from CC's proceeds only. If CC paid us LESS
        // than the quoted payout, paying the full quote would require house float — which
        // we don't have. Escalate instead of overpaying. (Card is already sold to CC here,
        // so we hold the proceeds and a human reconciles — never overpay, never strand.)
        if (ev.grossUsdc < ctx.quoteUsdc) {
          return t("manual_review", { ...ctx, proceeds: { sig: ev.sig, grossUsdc: ev.grossUsdc }, error: "proceeds < quote" }, [
            { kind: "ALERT_MANUAL", sagaId: ctx.id, reason: `SELL ${ctx.cardMint}: CC proceeds ${ev.grossUsdc} < quoted payout ${ctx.quoteUsdc} — do NOT pay from float, reconcile manually` },
          ]);
        }
        // CC paid us (proceeds on Solana). Bridge them to Base + pay the user from
        // THOSE funds — no float. PAY_USER's executor does the (backend) bridge.
        return t("paying_user", { ...ctx, proceeds: { sig: ev.sig, grossUsdc: ev.grossUsdc } }, [
          { kind: "PAY_USER", sagaId: ctx.id, to: ctx.user.base, amount: ctx.quoteUsdc },
        ]);
      }
      // CC declined / card ineligible — nothing sold yet, so hand the mirror back.
      if (ev.type === "STEP_FAILED" && ev.permanent) {
        return t("returning_mirror", { ...ctx, error: `${ev.step}: ${ev.reason}` }, [
          { kind: "RETURN_MIRROR", sagaId: ctx.id, tokenId: ctx.mirrorTokenId, to: ctx.user.base, cardMint: ctx.cardMint },
        ]);
      }
      break;

    case "paying_user":
      if (ev.type === "PAYOUT_CONFIRMED") {
        return t("completed", { ...ctx, payout: { txHash: ev.txHash } });
      }
      // CC ALREADY bought the card — we can't un-sell it. We hold CC's proceeds and
      // owe the user: escalate to a human. NEVER return a card that's already sold.
      if (ev.type === "STEP_FAILED" && ev.permanent) {
        return t("manual_review", { ...ctx, error: ev.reason }, [
          { kind: "ALERT_MANUAL", sagaId: ctx.id, reason: `CC bought back ${ctx.cardMint}, payout stuck: ${ev.reason}` },
        ]);
      }
      break;

    case "returning_mirror":
      if (ev.type === "MIRROR_RETURNED") {
        return t("aborted", { ...ctx, returned: { txHash: ev.txHash } });
      }
      // The mirror return itself failed permanently — do NOT loop forever. No money is
      // at risk (CC never bought the card, the user was never charged); a human just
      // needs to unstick the escrowed NFT.
      if (ev.type === "STEP_FAILED" && ev.permanent) {
        return t("manual_review", { ...ctx, error: ev.reason }, [
          { kind: "ALERT_MANUAL", sagaId: ctx.id, reason: `SELL ${ctx.cardMint}: mirror return stuck (no sale, user not charged): ${ev.reason}` },
        ]);
      }
      break;

    case "manual_review":
      // OPERATOR RE-DRIVE of a payout-stuck sell: CC already bought the card (proceeds held on
      // Solana) but the bridge-back/pay failed (e.g. the relay Solana hex-decode bug). Re-issue
      // PAY_USER. Guard: only when we hold proceeds and have NOT already paid — never re-pay, and
      // never touch a sale that failed before buyback (no proceeds; handled as abort/return).
      if (ev.type === "RETRY_PAYOUT" && ctx.proceeds && !ctx.payout) {
        return t("paying_user", { ...ctx, error: undefined }, [
          { kind: "PAY_USER", sagaId: ctx.id, to: ctx.user.base, amount: ctx.quoteUsdc },
        ]);
      }
      // OPERATOR RE-DRIVE of a buyback-stuck sell: the mirror is escrowed but CC's buyback
      // failed (e.g. CC's Solana RPC 503), so no proceeds exist and the user was never paid.
      // Re-issue BUYBACK_CC. Guard: escrowed, CC never bought (no proceeds), never paid, and
      // the mirror was not already handed back — so we never double-buy or strand the card.
      if (ev.type === "RETRY_BUYBACK" && ctx.escrow && !ctx.proceeds && !ctx.payout && !ctx.returned) {
        return t("buying_back", { ...ctx, error: undefined }, [
          { kind: "BUYBACK_CC", sagaId: ctx.id, cardMint: ctx.cardMint },
        ]);
      }
      break;
  }

  return t(state, ctx); // idempotent replay
}
