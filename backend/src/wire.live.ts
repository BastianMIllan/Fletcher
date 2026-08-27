// Live composition root — build RIP/SELL engines backed by real on-chain
// adapters + a durable file store, plus the live RIP executor (deposits are
// confirmed by the Intake watcher, not synthesized; refunds go through the
// on-chain, idempotent Intake.refund).
//
// Flip from mockDeps() (wire.ts) to liveDeps() here = "going live".

import { Engine, PermanentError } from "./orchestrator/runner";
import type { Executor } from "./orchestrator/runner";
import { ripSaga, type RipInput } from "./orchestrator/rip";
import { sellSaga, type SellInput } from "./orchestrator/sell";
import { offerSaga, type OfferInput } from "./orchestrator/offer";
import { memberBuySaga, type MemberBuyInput } from "./orchestrator/member-buy";
import { FileStore } from "./store/file";
import { makeRipExecutor, makeSellExecutor, makeOfferExecutor, makeMemberBuyExecutor, type Deps } from "./executors";
import { liveMirror } from "./adapters/mirror.live";
import { liveWallet, filePayoutStore, usdcBalance } from "./adapters/wallet.live";
import type { TreasuryWallet } from "./adapters/wallet";
import { liveIntake, type LiveIntake } from "./adapters/intake.live";
import { flFloatFloorUsd } from "./fletcher-lane";
import { mockBridge, mockCc } from "./adapters/mocks";
import { acrossBridge, fileBridgeStore, type BridgeStore } from "./adapters/across.live";
import { acrossSolana } from "./adapters/across.solana";
import { relayBridge, fileRelayStore } from "./adapters/relay.live";
import { relaySolana } from "./adapters/relay.solana";
import { debridgeBridge, fileDebridgeStore } from "./adapters/debridge.live";
import { debridgeSolana } from "./adapters/debridge.solana";
import { fallbackBridge } from "./adapters/bridge.fallback";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import type { Hex, MemberBuyContext, MemberBuyEvent, MemberBuyState, OfferContext, OfferEvent, OfferState, RipContext, RipEvent, RipState, SellContext, SellEvent, SellState } from "./orchestrator/types";
import type { CcAdapter } from "./adapters/cc";
import type { Signer } from "ethers";

export type LiveConfig = {
  evm: { signer: Signer }; // Base treasury/operator signer (ethers, connected to a provider)
  mirror: { address: string; abi: ReadonlyArray<unknown> };
  intake: { address: string; abi: ReadonlyArray<unknown> };
  /** SECOND Intake instance holding $FLETCHER (same contract, token-generic constructor).
   *  Optional — absent = the pay-with-$FLETCHER lane is fully dark. */
  fletcherIntake?: { address: string; abi: ReadonlyArray<unknown> };
  /** $FLETCHER ERC-20 (18dp) — required when fletcherIntake is set (in-kind refunds). */
  fletcherToken?: string;
  usdc: string;
  treasury: string; // Base treasury address (custodies escrowed mirrors + holds the float)
  /** SettlementDesk address — the verified contract users approve for mirror transfers. */
  desk?: string;
  /** CC adapter — pass liveCc() in production; defaults to mock so EVM can be tested in isolation. */
  cc?: CcAdapter;
  /** Real CCTP V2 bridge. Omit to use the mock (EVM-only tests). When set, instant-sell
   *  payouts + treasury rebalance move native USDC Base<->Solana via Circle. */
  bridge?: { solanaRpc: string; solanaTreasurySecret: Uint8Array | number[]; store?: BridgeStore; log?: (m: string) => void };
  /** Where to persist saga state (dir). */
  dataDir: string;
};

export function liveDeps(cfg: LiveConfig): Deps {
  return {
    cc: cfg.cc ?? mockCc(),
    bridge: buildBridge(cfg),
    // Durable payout store by default: exactly-once USDC payouts (turbo credits / refunds /
    // sell payouts) survive a crash via pinned nonces — no double-pay on resume.
    wallet: liveWallet({ signer: cfg.evm.signer, usdc: cfg.usdc, payoutStore: filePayoutStore(`${cfg.dataDir}/payouts.json`) }),
    mirror: liveMirror({ signer: cfg.evm.signer, address: cfg.mirror.address, abi: cfg.mirror.abi, treasury: cfg.treasury, desk: cfg.desk }),
    custody: buildCustody(cfg),
  };
}

/** Live Solana custody check: is the card NFT's holding token account owned by our treasury?
 *  Powers the RETURN_MIRROR last-line guard (never return a mirror whose backing card sold). */
function buildCustody(cfg: LiveConfig): Deps["custody"] {
  if (!cfg.bridge) return undefined; // no Solana side configured (EVM-isolated tests)
  const connection = new Connection(cfg.bridge.solanaRpc, "confirmed");
  const owner = Keypair.fromSecretKey(Uint8Array.from(cfg.bridge.solanaTreasurySecret)).publicKey.toBase58();
  return {
    async holdsCard(mint: string): Promise<boolean> {
      const largest = await connection.getTokenLargestAccounts(new PublicKey(mint));
      const top = largest.value.find((a) => Number(a.amount) > 0);
      if (!top) return false; // no holder — the NFT left (or burned); treat as not ours
      const info = await connection.getParsedAccountInfo(top.address);
      const data = info.value?.data;
      const holder =
        data && typeof data === "object" && "parsed" in data
          ? (data.parsed as { info?: { owner?: string } }).info?.owner
          : undefined;
      return holder === owner;
    },
  };
}

function buildBridge(cfg: LiveConfig) {
  if (!cfg.bridge) return mockBridge(); // EVM-isolated tests / no Solana side configured
  const connection = new Connection(cfg.bridge.solanaRpc, "confirmed");
  const treasury = Keypair.fromSecretKey(Uint8Array.from(cfg.bridge.solanaTreasurySecret));

  // BRIDGE_PROVIDER selects the rail. Across dropped its Solana routes (2026-07-17), so it's a dead
  // legacy fallback. RELAY is direct but its Solana->Robinhood pool is thin (~$12 when depleted) and
  // its solvers intermittently take-but-don't-fill. deBridge is direct too with a deeper pool ($5k+).
  //   relay (default) | debridge | fallback (recommended) | across (legacy/dead)
  const provider = (process.env.BRIDGE_PROVIDER || "relay").toLowerCase();
  const log = cfg.bridge.log;
  if (provider === "across") {
    return acrossBridge({
      evm: { signer: cfg.evm.signer },
      evmRecipient: cfg.treasury,
      solana: acrossSolana({ connection, treasury, log }),
      store: cfg.bridge.store ?? fileBridgeStore(`${cfg.dataDir}/bridge.json`),
      log,
    });
  }

  const solUsdc = process.env.SOLANA_USDC || "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const mkRelay = () =>
    relayBridge({
      evm: { signer: cfg.evm.signer }, // Robinhood treasury/operator signer
      evmRecipient: cfg.treasury, // treasury Robinhood addr — recipient when bridging INTO Robinhood
      usdgToken: cfg.usdc, // USDG on Robinhood
      solUsdc,
      solana: relaySolana({ connection, treasury, log }),
      // DURABLE: the deposit->fill window must survive a worker crash (double-deposit guard + requestId).
      store: fileRelayStore(`${cfg.dataDir}/relay-bridge.json`),
      log,
    });
  const mkDebridge = () =>
    debridgeBridge({
      evm: { signer: cfg.evm.signer },
      evmRecipient: cfg.treasury,
      usdgToken: cfg.usdc,
      solUsdc,
      solanaOwner: treasury.publicKey.toBase58(),
      solana: debridgeSolana({ connection, treasury, log }),
      store: fileDebridgeStore(`${cfg.dataDir}/debridge-bridge.json`),
      log,
    });

  if (provider === "debridge") return mkDebridge();
  if (provider === "fallback") {
    const relay = { name: "relay", router: mkRelay() };
    const debridge = { name: "debridge", router: mkDebridge() };
    // Rips (Robinhood->Solana, small + frequent): cheap Relay first, deBridge covers a Relay outage.
    // Sells/refunds (Solana->Robinhood, the thin direction): deep deBridge first, Relay as the backstop.
    return fallbackBridge({ fundRipOrder: [relay, debridge], bridgeOrder: [debridge, relay], log });
  }
  return mkRelay(); // default
}

/** Everything the $FLETCHER lane's executor branches need. The lane's iron rule: a
 *  fletcher-paid user is only ever made whole in $FLETCHER, in the exact wei deposited. */
export type FletcherLaneDeps = {
  intake: LiveIntake; // the FletcherIntake instance (token deposits)
  wallet: TreasuryWallet; // liveWallet over the $FLETCHER token (post-sweep in-kind refunds)
  signer: Signer; // for the treasury USDG float read
  usdgAddr: string;
  floatFloorBase: () => bigint; // USDG (6dp) the treasury must keep after fronting a bridge leg
};

/** RIP executor for live ops: the Intake watcher confirms deposits (WATCH_DEPOSIT
 * is a no-op here) and refunds use the on-chain, idempotent Intake.refund.
 * ctx.payLane === "fletcher" branches EXPLICITLY to the FletcherIntake — a fletcher saga
 * must never touch the USDG Intake (its sweep's "nothing" swallow would silently bridge
 * treasury funds with no deposit behind them). */
export function makeLiveRipExecutor(deps: Deps, intake: LiveIntake, treasury: string, fletcher?: FletcherLaneDeps): Executor<RipContext, RipEvent> {
  const base = makeRipExecutor(deps);
  const laneIntake = (ctx: RipContext): LiveIntake => {
    if (ctx.payLane !== "fletcher") return intake;
    if (!fletcher) throw new PermanentError(`saga ${ctx.id} pays in $FLETCHER but FLETCHER_INTAKE_ADDR is not configured — do not touch the USDG intake`);
    return fletcher.intake;
  };
  return async (cmd, ctx) => {
    if (cmd.kind === "WATCH_DEPOSIT") return []; // the watcher drives DEPOSIT_CONFIRMED
    if (cmd.kind === "REFUND_USER") {
      const r = await laneIntake(ctx).refund(cmd.sagaId as Hex);
      return [{ type: "REFUND_CONFIRMED", txHash: r.txHash }];
    }
    if (cmd.kind === "RESOLVE_BUY_FAILURE" && ctx.payLane === "fletcher") {
      // Post-sweep failure on the token lane: the USDG the treasury fronted comes back over the
      // bridge (replenishing the float), and the user is refunded their EXACT $FLETCHER deposit
      // from the treasury's token custody. Same idemKeys as the base path so a saga that crashed
      // mid-refund before/after a code deploy can never double-move either leg.
      if (!fletcher) throw new PermanentError(`saga ${ctx.id}: fletcher refund needs FLETCHER_INTAKE_ADDR configured`);
      if (ctx.fletcherAmountWei === undefined) throw new PermanentError(`saga ${ctx.id}: fletcher saga has no fletcherAmountWei — refund manually`);
      await deps.bridge.bridge({ from: "solana", to: "base", amount: cmd.bridgeAmount, idemKey: `${cmd.sagaId}:refundbridge` });
      const r = await fletcher.wallet.sendUsdc({ chain: "base", to: cmd.to, amount: BigInt(ctx.fletcherAmountWei), idemKey: `${cmd.sagaId}:RESOLVE_BUY_FAILURE` });
      return [{ type: "REFUND_CONFIRMED", txHash: r.txHash }];
    }
    if (cmd.kind === "FUND_RIP") {
      // AVAILABILITY PROBE before ANY money moves: CC machines can be dead ("empty"/"off")
      // even when their public stock says otherwise. At this point the deposit is still
      // sitting intact in Intake — a dead machine refunds it on the spot, instead of
      // bridging the money into a dead end and stranding the rip in manual review.
      // A marketplace BUY has no gacha machine to probe — its availability (listing still live
      // at the price) is enforced by CC's /marketplace/buy itself, which fails closed and hits
      // the same refund path. Only probe for real pack rips.
      if (deps.cc.probeAvailability && !ctx.listing) {
        try {
          await deps.cc.probeAvailability(ctx.machineSlug, ctx.turbo);
        } catch (probeErr) {
          const r = await laneIntake(ctx).refund(cmd.sagaId as Hex);
          throw new PermanentError(
            `machine ${ctx.machineSlug} unavailable at CC (${String(probeErr instanceof Error ? probeErr.message : probeErr).slice(0, 140)}) — deposit auto-refunded (${r.txHash})`
          );
        }
      }
      // $FLETCHER LANE FLOAT FLOOR: the deposit is tokens, so the USDG bridge leg is fronted
      // from the treasury float. Refuse (and refund the tokens — deposit still intact in the
      // FletcherIntake) rather than drain the float below what concurrent USDG rips/refunds
      // need. "deposit auto-refunded" in the message settles the saga to refunded cleanly.
      if (ctx.payLane === "fletcher") {
        if (!fletcher) throw new PermanentError(`saga ${ctx.id} pays in $FLETCHER but the lane is not configured`);
        const bal = await usdcBalance(fletcher.signer, fletcher.usdgAddr, treasury);
        if (bal < ctx.gachaCostUsdc + fletcher.floatFloorBase()) {
          try {
            const r = await fletcher.intake.refund(cmd.sagaId as Hex);
            throw new PermanentError(
              `🚨 FLETCHER LANE: treasury USDG float ${bal} cannot front ${ctx.gachaCostUsdc} + floor ${fletcher.floatFloorBase()} for ${ctx.id} — deposit auto-refunded (${r.txHash}). Top up the float or lower FL caps.`
            );
          } catch (e) {
            if (e instanceof PermanentError) throw e;
            // "nothing" = the deposit was already swept by a PRIOR attempt of this command —
            // refusing now would strand a rip whose tokens the treasury already took. Fall
            // through and finish it (the float dip is one gachaCost, already committed).
            if (!/nothing/i.test(String(e))) throw e;
          }
        }
      }
      // NO FLOAT: sweep the USER's deposit Intake->treasury, THEN let the base executor bridge
      // that exact swept USDC Base->Solana. The treasury never fronts capital.
      // Guard: a malformed input where the bridge amount exceeds what the user paid would make
      // the treasury cover the difference (= float). Refuse permanently -> manual_review.
      if (ctx.pricePaidUsdc < ctx.gachaCostUsdc) {
        throw new PermanentError(
          `FUND_RIP ${ctx.id}: gachaCost ${ctx.gachaCostUsdc} > pricePaid ${ctx.pricePaidUsdc} — refusing to bridge more than the user deposited`
        );
      }
      // $FLETCHER lane: sweep the WHOLE token deposit to treasury custody with fee=0 — the
      // (discounted) margin is embedded in the token amount and accounted off-chain from the
      // quote; the USDG intake's fee math never applies to token deposits.
      const markup = ctx.pricePaidUsdc - ctx.gachaCostUsdc;
      const fee = ctx.payLane === "fletcher" ? 0n : markup > 0n ? markup : 0n;
      try {
        await laneIntake(ctx).sweep(cmd.sagaId as Hex, treasury, fee);
      } catch (e) {
        // Idempotent on retry: Intake reverts "nothing" once already swept. The funds are
        // already in the treasury — swallow and proceed to (idempotent) bridge.
        if (!/nothing|swept|saga used/i.test(String(e))) throw e;
      }
      // OPERATOR override: the USDC for this saga is ALREADY on the Solana vault (e.g. a
      // sibling saga's re-driven bridge delivered funds whose own buy can no longer run —
      // 2026-08-26). Skip the bridge and attest the funding; BUY_GACHA spends the vault
      // balance that is verifiably there. Never set this without confirming the balance.
      const prebridged = new Set(
        (process.env.FUND_PREBRIDGED_IDS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
      );
      if (prebridged.has(String(cmd.sagaId).toLowerCase())) {
        return [{ type: "RIP_FUNDED", burnRef: "operator:prebridged", mintRef: "operator:prebridged" }];
      }
      return base(cmd, ctx); // base FUND_RIP -> bridge.fundRip(amount = gachaCostUsdc)
    }
    return base(cmd, ctx);
  };
}

/** OFFER executor for live ops: deposits are watcher-driven, and FUND_OFFER sweeps the
 *  user's Intake deposit before bridging — the same no-float rail as FUND_RIP, minus the
 *  gacha availability probe (an offer has no machine; CC validates the offer itself). */
export function makeLiveOfferExecutor(deps: Deps, intake: LiveIntake, treasury: string): Executor<OfferContext, OfferEvent> {
  const base = makeOfferExecutor(deps);
  return async (cmd, ctx) => {
    if (cmd.kind === "WATCH_DEPOSIT") return []; // the watcher drives DEPOSIT_CONFIRMED
    if (cmd.kind === "FUND_OFFER") {
      try {
        await intake.sweep(cmd.sagaId as Hex, treasury, 0n); // no fee — the full deposit bridges
      } catch (e) {
        if (!/nothing|swept|saga used/i.test(String(e))) throw e; // idempotent retry
      }
      return base(cmd, ctx);
    }
    return base(cmd, ctx);
  };
}

/** MEMBER-BUY executor for live ops: deposits are watcher-driven; the buyer's Intake deposit
 *  is swept to the Base treasury on the FIRST money step (everything settles on Base — the
 *  seller payout and any refund are paid from this exact swept deposit). */
export function makeLiveMemberBuyExecutor(deps: Deps, intake: LiveIntake, treasury: string): Executor<MemberBuyContext, MemberBuyEvent> {
  const base = makeMemberBuyExecutor(deps);
  return async (cmd, ctx) => {
    if (cmd.kind === "WATCH_DEPOSIT") return []; // the watcher drives DEPOSIT_CONFIRMED
    if (cmd.kind === "CANCEL_CC_LISTING") {
      try {
        await intake.sweep(cmd.sagaId as Hex, treasury, 0n); // no fee — full deposit settles
      } catch (e) {
        if (!/nothing|swept|saga used/i.test(String(e))) throw e; // idempotent retry
      }
      return base(cmd, ctx);
    }
    return base(cmd, ctx);
  };
}

export type LiveEngines = {
  rip: Engine<RipState, RipContext, RipEvent, RipInput>;
  sell: Engine<SellState, SellContext, SellEvent, SellInput>;
  offer: Engine<OfferState, OfferContext, OfferEvent, OfferInput>;
  memberBuy: Engine<MemberBuyState, MemberBuyContext, MemberBuyEvent, MemberBuyInput>;
  ripStore: FileStore<RipState, RipContext>;
  sellStore: FileStore<SellState, SellContext>;
  offerStore: FileStore<OfferState, OfferContext>;
  memberBuyStore: FileStore<MemberBuyState, MemberBuyContext>;
  intake: LiveIntake;
  /** The $FLETCHER Intake instance — present only when the lane is configured. */
  fletcherIntake?: LiveIntake;
  deps: Deps;
};

export function buildLiveEngines(cfg: LiveConfig, onAudit?: (l: string) => void): LiveEngines {
  const deps = liveDeps(cfg);
  const intake = liveIntake({ signer: cfg.evm.signer, address: cfg.intake.address, abi: cfg.intake.abi });
  // $FLETCHER lane plumbing — same audited Intake bytecode holding the token, plus a second
  // liveWallet over the token (own durable payout store) for post-sweep in-kind refunds.
  const fletcherIntake = cfg.fletcherIntake
    ? liveIntake({ signer: cfg.evm.signer, address: cfg.fletcherIntake.address, abi: cfg.fletcherIntake.abi })
    : undefined;
  const fletcher =
    fletcherIntake && cfg.fletcherToken
      ? {
          intake: fletcherIntake,
          wallet: liveWallet({ signer: cfg.evm.signer, usdc: cfg.fletcherToken, payoutStore: filePayoutStore(`${cfg.dataDir}/fletcher-payouts.json`) }) as TreasuryWallet,
          signer: cfg.evm.signer,
          usdgAddr: cfg.usdc,
          floatFloorBase: () => BigInt(Math.round(flFloatFloorUsd() * 1_000_000)),
        }
      : undefined;
  const ripStore = new FileStore<RipState, RipContext>(`${cfg.dataDir}/rip.json`);
  const sellStore = new FileStore<SellState, SellContext>(`${cfg.dataDir}/sell.json`);
  const offerStore = new FileStore<OfferState, OfferContext>(`${cfg.dataDir}/offer.json`);
  const memberBuyStore = new FileStore<MemberBuyState, MemberBuyContext>(`${cfg.dataDir}/member-buy.json`);
  const opts = { maxAttempts: 3, onAudit };
  const rip = new Engine(ripSaga, ripStore, makeLiveRipExecutor(deps, intake, cfg.treasury, fletcher), opts);
  const sell = new Engine(sellSaga, sellStore, makeSellExecutor(deps), opts);
  const offer = new Engine(offerSaga, offerStore, makeLiveOfferExecutor(deps, intake, cfg.treasury), opts);
  const memberBuy = new Engine(memberBuySaga, memberBuyStore, makeLiveMemberBuyExecutor(deps, intake, cfg.treasury), opts);
  return { rip, sell, offer, memberBuy, ripStore, sellStore, offerStore, memberBuyStore, intake, fletcherIntake, deps };
}
