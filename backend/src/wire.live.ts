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
import { liveWallet, filePayoutStore } from "./adapters/wallet.live";
import { liveIntake, type LiveIntake } from "./adapters/intake.live";
import { mockBridge, mockCc } from "./adapters/mocks";
import { acrossBridge, fileBridgeStore, type BridgeStore } from "./adapters/across.live";
import { acrossSolana } from "./adapters/across.solana";
import { relayBridge, fileRelayStore } from "./adapters/relay.live";
import { relaySolana } from "./adapters/relay.solana";
import { debridgeBridge, fileDebridgeStore } from "./adapters/debridge.live";
import { debridgeSolana } from "./adapters/debridge.solana";
import { fallbackBridge } from "./adapters/bridge.fallback";
import { toChainUnits } from "./domain/money";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import type { Hex, MemberBuyContext, MemberBuyEvent, MemberBuyState, OfferContext, OfferEvent, OfferState, RipContext, RipEvent, RipState, SellContext, SellEvent, SellState } from "./orchestrator/types";
import type { CcAdapter } from "./adapters/cc";
import type { Signer } from "ethers";

export type LiveConfig = {
  evm: { signer: Signer }; // EVM treasury/operator signer (ethers, connected to a provider)
  /** The EVM chain this worker settles on: 4663 Robinhood (default), 8453 Base, 56 BSC. Threaded
   *  into the bridge (origin/dest chain id) and GET /config. Defaults to Robinhood everywhere. */
  evmChainId?: number;
  /** Decimals of the EVM stablecoin (6 for USDG/Base-USDC, 18 for BSC USDT/USDC). Defaults to 6.
   *  The Solana leg is always 6-dec USDC; this only affects the EVM-side deposit/sweep math. */
  stablecoinDecimals?: number;
  mirror: { address: string; abi: ReadonlyArray<unknown> };
  intake: { address: string; abi: ReadonlyArray<unknown> };
  usdc: string;
  treasury: string; // Base treasury address (custodies escrowed mirrors + holds the float)
  /** SettlementDesk address — the verified contract users approve for mirror transfers. */
  desk?: string;
  /** TradableMirror ("FLETCHER Vault Card") — the OpenSea-tradable ERC-721 twin wrapper.
   *  While a mirror is wrapped, THIS CONTRACT is its on-chain owner, so every ownership read
   *  in the backend would otherwise attribute the slab to the wrapper and the real holder's
   *  card would vanish from inventory / PnL / holders / posts. Where the true holder matters
   *  we resolve it through TradableMirror.ownerOf(tokenId) — the twin's owner IS the holder.
   *  UNSET (nothing deployed) => every wrapper-aware path is a no-op and the worker behaves
   *  exactly as it did before the wrapper existed. */
  mirrorWrapper?: string;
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
    wallet: liveWallet({ signer: cfg.evm.signer, usdc: cfg.usdc, decimals: cfg.stablecoinDecimals ?? 6, payoutStore: filePayoutStore(`${cfg.dataDir}/payouts.json`) }),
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
  const evmChainId = cfg.evmChainId ?? 4663;
  const evmDecimals = cfg.stablecoinDecimals ?? 6; // 18 on BSC; the EVM leg's amount is scaled from 6-dec
  const mkRelay = () =>
    relayBridge({
      evm: { signer: cfg.evm.signer }, // EVM treasury/operator signer
      evmChainId,
      evmDecimals,
      evmRecipient: cfg.treasury, // treasury EVM addr — recipient when bridging INTO the EVM chain
      usdgToken: cfg.usdc, // the EVM stablecoin
      solUsdc,
      solana: relaySolana({ connection, treasury, log }),
      // DURABLE: the deposit->fill window must survive a worker crash (double-deposit guard + requestId).
      store: fileRelayStore(`${cfg.dataDir}/relay-bridge.json`),
      log,
    });
  const mkDebridge = () =>
    debridgeBridge({
      evm: { signer: cfg.evm.signer },
      evmChainId,
      evmDecimals,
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

/** RIP executor for live ops: the Intake watcher confirms deposits (WATCH_DEPOSIT
 * is a no-op here) and refunds use the on-chain, idempotent Intake.refund.
 * `evmDecimals` is the Intake stablecoin's decimals (6 default, 18 on BSC): the sweep fee is
 * computed in canonical 6-dec and scaled to token units here — so 6-dec chains are a no-op. */
export function makeLiveRipExecutor(deps: Deps, intake: LiveIntake, treasury: string, evmDecimals = 6): Executor<RipContext, RipEvent> {
  const base = makeRipExecutor(deps);
  return async (cmd, ctx) => {
    if (cmd.kind === "WATCH_DEPOSIT") return []; // the watcher drives DEPOSIT_CONFIRMED
    if (cmd.kind === "REFUND_USER") {
      const r = await intake.refund(cmd.sagaId as Hex);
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
          const r = await intake.refund(cmd.sagaId as Hex);
          throw new PermanentError(
            `machine ${ctx.machineSlug} unavailable at CC (${String(probeErr instanceof Error ? probeErr.message : probeErr).slice(0, 140)}) — deposit auto-refunded (${r.txHash})`
          );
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
      const markup = ctx.pricePaidUsdc - ctx.gachaCostUsdc;
      const fee = toChainUnits(markup > 0n ? markup : 0n, evmDecimals); // canonical 6-dec -> Intake token units
      try {
        await intake.sweep(cmd.sagaId as Hex, treasury, fee);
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
  deps: Deps;
};

export function buildLiveEngines(cfg: LiveConfig, onAudit?: (l: string) => void): LiveEngines {
  const deps = liveDeps(cfg);
  const intake = liveIntake({ signer: cfg.evm.signer, address: cfg.intake.address, abi: cfg.intake.abi });
  const ripStore = new FileStore<RipState, RipContext>(`${cfg.dataDir}/rip.json`);
  const sellStore = new FileStore<SellState, SellContext>(`${cfg.dataDir}/sell.json`);
  const offerStore = new FileStore<OfferState, OfferContext>(`${cfg.dataDir}/offer.json`);
  const memberBuyStore = new FileStore<MemberBuyState, MemberBuyContext>(`${cfg.dataDir}/member-buy.json`);
  const opts = { maxAttempts: 3, onAudit };
  const rip = new Engine(ripSaga, ripStore, makeLiveRipExecutor(deps, intake, cfg.treasury, cfg.stablecoinDecimals ?? 6), opts);
  const sell = new Engine(sellSaga, sellStore, makeSellExecutor(deps), opts);
  const offer = new Engine(offerSaga, offerStore, makeLiveOfferExecutor(deps, intake, cfg.treasury), opts);
  const memberBuy = new Engine(memberBuySaga, memberBuyStore, makeLiveMemberBuyExecutor(deps, intake, cfg.treasury), opts);
  return { rip, sell, offer, memberBuy, ripStore, sellStore, offerStore, memberBuyStore, intake, deps };
}
