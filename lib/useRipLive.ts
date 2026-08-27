"use client";

// The real rip, driven from the browser: approve + deposit USDG on Robinhood Chain (tagged by a sagaId),
// tell the worker, then poll until the mirror is minted. Activates only when the deploy env is
// present (ripLiveConfig != null); otherwise the UI stays gated.

import { useCallback } from "react";
import { useAccount, usePublicClient, useWriteContract, useWalletClient } from "wagmi";
import { ROBINHOOD_CHAIN_ID } from "@/lib/chain";
import {
  ripLiveConfig,
  buildRip,
  resolveReferralWallet,
  buildBuy,
  buildGift,
  buildOffer,
  buildMemberBuy,
  postRip,
  postRipFunding,
  postGiftCreate,
  postGiftOpen,
  postOffer,
  postMemberBuy,
  postRedeem,
  fetchRedeemStatus,
  redeemMessage,
  redeemStatusMessage,
  postBattleJoin,
  battleJoinMessage,
  genSagaId,
  toUsdcBase,
  waitForRip,
  waitForOfferPlacement,
  waitForMemberBuy,
  workerHealth,
  UPDATING_MESSAGE,
  ERC20_APPROVE_ABI,
  INTAKE_DEPOSIT_ABI,
  type RipStatus,
  type OfferStatus,
  type MemberBuyStatus,
  type RedeemShip,
  type RedeemQuote,
  type RedeemStatus,
} from "./rip-live";
import { stockBySymbol, canPayWithStock, type StockToken } from "./stocks";
import { swapStockToExactUsdg } from "./stock-swap";
import { fetchFletcherLane, fetchFletcherQuote } from "./fletcher-pay";

/** What a rip can be paid with: USDG (undefined), a whitelisted stock, or $FLETCHER. */
export type RipPayWith = StockToken | "fletcher";

export type RipLivePhase = "swapping" | "approving" | "depositing" | "processing" | "done" | "manual" | "error";

export type BuyListingArg = {
  nftAddress: string;
  priceUsd: number;
  buyUsd: number;
  currency?: string;
  tokenStandard?: string;
  sellerWallet?: string;
  card?: { name?: string; rarity?: string; image?: string; back?: string; insuredUsd?: number };
};

export function useRipLive() {
  const { address } = useAccount();
  const publicClient = usePublicClient({ chainId: ROBINHOOD_CHAIN_ID });
  const { writeContractAsync } = useWriteContract();
  const { data: walletClient } = useWalletClient();

  const ready = !!ripLiveConfig() && !!address;

  const ripLive = useCallback(
    async (
      machine: { slug: string; priceUsd: number },
      turbo = false,
      onPhase?: (p: RipLivePhase, s?: RipStatus) => void,
      payWith?: RipPayWith
    ): Promise<RipStatus & { paidUsd?: number }> => {
      const cfg = ripLiveConfig();
      if (!cfg) throw new Error("rip-live not configured (deploy addresses missing)");
      if (!address) throw new Error("connect your wallet");
      if (!publicClient) throw new Error("no Robinhood RPC client");

      // MAINTENANCE GATE: never start a deposit flow while the worker is mid-deploy. The backend
      // catch-up would still recover a stray deposit, but stopping here means the user gets a clear
      // "we're updating" message instead of a confusing error — and no money moves at all.
      if (!(await workerHealth(cfg.workerUrl))) throw new Error(UPDATING_MESSAGE);

      // 0) PRE-RIP AVAILABILITY GATE: catch a low/empty machine BEFORE any wallet interaction,
      // so the user never deposits into a pack CC can't fulfill. (CC stock fluctuates by the
      // minute.) Checked with the SAME turbo the buy uses — turbo-on accepts a low machine
      // (commons auto-sell). A soft failure (our own network blip) lets the rip proceed.
      try {
        const a = await fetch(`/api/available?slug=${encodeURIComponent(machine.slug)}&turbo=${turbo ? "1" : "0"}`, { cache: "no-store" });
        const av = (await a.json()) as { available: boolean; reason?: string };
        if (!av.available) throw new Error(av.reason ?? "This pack isn’t available right now.");
      } catch (e) {
        if (e instanceof Error && /pack|available|inventory|turbo|right now|minutes/i.test(e.message)) throw e;
        /* network error reaching our own route — don't block; worker probe still guards funds */
      }

      // PAY WITH $FLETCHER: a fully separate deposit rail — server-quoted token amount into the
      // FletcherIntake, pack fee waived. The quote is single-use with a hard TTL: past it the
      // worker refunds the tokens in-kind instead of pricing stale, so the flow NEVER deposits
      // against an expired quote (fresh quote per click; TTL re-checked right before deposit).
      // All token math is bigint 18dp (the MintPanel pattern) — never the 6dp float rail below.
      // No referral on this lane (worker rejects it) and it never touches the USDG approve path.
      if (payWith === "fletcher") {
        const lane = await fetchFletcherLane(cfg.workerUrl);
        if (!lane?.enabled || !lane.fletcherIntake || !lane.fletcherToken) {
          throw new Error("the $FLETCHER lane just closed — pay with USDG instead");
        }
        const quote = await fetchFletcherQuote(cfg.workerUrl, machine.slug, turbo);
        const fletcherBase = BigInt(quote.fletcherBase);
        const bal = (await publicClient.readContract({
          address: lane.fletcherToken,
          abi: ERC20_APPROVE_ABI,
          functionName: "balanceOf",
          args: [address],
        })) as bigint;
        if (bal < fletcherBase) throw new Error("not enough $FLETCHER for this pack — top up or pay USDG");

        // Arm the worker FIRST (Intake-watcher-before-money, same as the USDG rail). The worker
        // re-validates the quote and assigns the lane server-side.
        const input = {
          id: genSagaId(),
          user: { base: address },
          machineSlug: machine.slug,
          pricePaidUsdc: quote.usdTotal,
          gachaCostUsdc: quote.gachaCostUsdc,
          vaultRecipient: cfg.vaultRecipient,
          turbo,
          payFletcher: { quoteId: quote.quoteId },
        };
        await postRip(cfg.workerUrl, input);

        // Approve $FLETCHER -> FletcherIntake (one-time infinite; the stale-node re-poll THROWS
        // if the allowance never reflects — never fall through to a guaranteed-revert deposit).
        onPhase?.("approving");
        const readAllowance = async () =>
          (await publicClient.readContract({
            address: lane.fletcherToken!,
            abi: ERC20_APPROVE_ABI,
            functionName: "allowance",
            args: [address, lane.fletcherIntake!],
          })) as bigint;
        if ((await readAllowance()) < fletcherBase) {
          const approveHash = await writeContractAsync({
            address: lane.fletcherToken,
            abi: ERC20_APPROVE_ABI,
            functionName: "approve",
            args: [lane.fletcherIntake, (1n << 256n) - 1n],
            chainId: ROBINHOOD_CHAIN_ID,
          });
          await publicClient.waitForTransactionReceipt({ hash: approveHash });
          let reflected = false;
          for (let i = 0; i < 15 && !reflected; i++) {
            reflected = (await readAllowance()) >= fletcherBase;
            if (!reflected) await new Promise((r) => setTimeout(r, 1500));
          }
          if (!reflected) throw new Error("the approval hasn’t propagated yet — press open again in a few seconds (no need to re-approve)");
        }

        // TTL guard (LOCAL deadline — clock-skew safe): never send a deposit the worker would
        // refund as expired. The user re-clicks for a fresh quote instead (nothing has moved —
        // the saga just never gets funded).
        if (Date.now() >= quote.localDeadline) {
          throw new Error("the $FLETCHER quote expired while approving — press open again for a fresh one (nothing was charged)");
        }

        onPhase?.("depositing");
        let depositHash: `0x${string}` | undefined;
        let alreadyDeposited = false;
        let lastErr: unknown;
        for (let i = 0; i < 3 && !depositHash && !alreadyDeposited; i++) {
          try {
            depositHash = await writeContractAsync({
              address: lane.fletcherIntake,
              abi: INTAKE_DEPOSIT_ABI,
              functionName: "deposit",
              args: [input.id, fletcherBase],
              chainId: ROBINHOOD_CHAIN_ID,
            });
          } catch (e) {
            lastErr = e;
            const msg = e instanceof Error ? e.message : String(e);
            if (/user rejected|user denied|rejected the request/i.test(msg)) throw e;
            // "saga used": a prior attempt actually BROADCAST (wallet/RPC raced the error) —
            // the deposit is on-chain. Not a failure: fall through to polling the rip.
            if (/saga used/i.test(msg)) {
              alreadyDeposited = true;
              break;
            }
            await new Promise((r) => setTimeout(r, 2500)); // stale node — give it a beat, retry
          }
        }
        if (!depositHash && !alreadyDeposited) throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
        if (depositHash) await publicClient.waitForTransactionReceipt({ hash: depositHash });

        onPhase?.("processing");
        const final = await waitForRip(cfg.workerUrl, input.id, { onUpdate: (s) => onPhase?.("processing", s) });
        onPhase?.(final.status === "done" ? "done" : final.status === "manual" ? "manual" : "error", final);
        if (final.status === "done" && final.card?.mint) {
          void postRipFunding(cfg.workerUrl, final.card.mint, "FLETCHER", Number(BigInt(quote.usdTotal)) / 1e6, "pay");
        }
        // paidUsd 0: no USDG left the wallet — the USD display ledger must not be debited.
        return { ...final, paidUsd: 0 };
      }

      // REFERRAL GACHA: if opened through a ?ref=<handle> link, resolve the creator wallet. A valid ref
      // adds +1% to the deposit (undisplayed) which is wired to that creator after the rip.
      const ref = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("ref") : null;
      const referral = await resolveReferralWallet(cfg.workerUrl, ref);
      const { input, depositBase } = await buildRip(cfg, machine, address, turbo, referral); // live CC price + fee buffer

      // PAY WITH A STOCK (optional): swap the chosen Robinhood stock token for EXACTLY
      // depositBase USDG first, then the normal approve+deposit below runs unchanged —
      // the Intake sees a byte-identical deposit and no saga learns stocks exist.
      // Exact-output puts the price variance on the stock side (the user's own asset);
      // the swap reverts above the slippage cap rather than filling badly.
      if (payWith) {
        if (!walletClient) throw new Error("wallet not ready for the stock swap — try again");
        if (!canPayWithStock(payWith, Number(depositBase) / 1e6)) {
          throw new Error("this ticket is above the " + payWith.symbol + " per-swap cap — pay in USDG instead");
        }
        onPhase?.("swapping");
        await swapStockToExactUsdg(walletClient, publicClient, payWith, depositBase, address);
      }

      // 1) Tell the worker FIRST, so its Intake watcher is armed before the deposit lands.
      await postRip(cfg.workerUrl, input);

      // 2) Approve USDC -> Intake (skip if allowance already covers it). ONE-TIME infinite
      // approval: future rips skip this popup entirely — and it removes the approve->deposit
      // stale-node race for good after the first rip.
      onPhase?.("approving");
      const readAllowance = async () =>
        (await publicClient.readContract({
          address: cfg.usdcAddress,
          abi: ERC20_APPROVE_ABI,
          functionName: "allowance",
          args: [address, cfg.intakeAddress],
        })) as bigint;
      if ((await readAllowance()) < depositBase) {
        const approveHash = await writeContractAsync({
          address: cfg.usdcAddress,
          abi: ERC20_APPROVE_ABI,
          functionName: "approve",
          args: [cfg.intakeAddress, (1n << 256n) - 1n],
          chainId: ROBINHOOD_CHAIN_ID,
        });
        await publicClient.waitForTransactionReceipt({ hash: approveHash });
        // Load-balanced RPCs can serve a node that hasn't seen the approve yet (it spuriously
        // reverted a real deposit) — poll until the allowance actually reflects.
        for (let i = 0; i < 15 && (await readAllowance()) < depositBase; i++) {
          await new Promise((r) => setTimeout(r, 1500));
        }
      }

      // 3) Deposit USDC into Intake, tagged by the sagaId. Retry through a stale-node
      // simulation revert (never through a real wallet rejection).
      onPhase?.("depositing");
      let depositHash: `0x${string}` | undefined;
      let lastErr: unknown;
      for (let i = 0; i < 3 && !depositHash; i++) {
        try {
          depositHash = await writeContractAsync({
            address: cfg.intakeAddress,
            abi: INTAKE_DEPOSIT_ABI,
            functionName: "deposit",
            args: [input.id, depositBase],
            chainId: ROBINHOOD_CHAIN_ID,
          });
        } catch (e) {
          lastErr = e;
          const msg = e instanceof Error ? e.message : String(e);
          if (/user rejected|user denied|rejected the request/i.test(msg)) throw e;
          await new Promise((r) => setTimeout(r, 2500)); // stale node — give it a beat, retry
        }
      }
      if (!depositHash) throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
      await publicClient.waitForTransactionReceipt({ hash: depositHash });
      const paidUsd = Number(depositBase) / 1e6; // USDC actually left the wallet from here on

      // 4) The worker now sweeps + bridges + buys + mints. Poll for the outcome.
      onPhase?.("processing");
      const final = await waitForRip(cfg.workerUrl, input.id, {
        onUpdate: (s) => onPhase?.("processing", s),
      });
      onPhase?.(final.status === "done" ? "done" : final.status === "manual" ? "manual" : "error", final);
      // Tag the pull with the stock it was funded with, so the Recent Openings feed shows
      // "$25 AAPL". Fire-and-forget: cosmetic, must never delay or fail the rip result.
      if (payWith && final.status === "done" && final.card?.mint) {
        void postRipFunding(cfg.workerUrl, final.card.mint, payWith.symbol, paidUsd, "pay");
      }
      return { ...final, paidUsd };
    },
    [address, publicClient, writeContractAsync]
  );

  // ONE-TIME SELLER APPROVAL: the instant-sell escrow is transferFrom(user -> treasury) signed
  // by the treasury, which ERC-721 only allows once the OWNER has granted setApprovalForAll to
  // the treasury (MirrorCard restricts operators to allowlisted movers, so this is safe). The
  // standard marketplace pattern — one wallet tx before the first sale, then never again.
  // Without it the escrow reverts on-chain (the exact bug a real user hit on 2026-06-10).
  const ensureMirrorApproval = useCallback(async (): Promise<void> => {
    const cfg = ripLiveConfig();
    if (!cfg) throw new Error("rip-live not configured");
    if (!address) throw new Error("connect your wallet");
    if (!publicClient) throw new Error("no Robinhood RPC client");
    // The approval target comes from the worker: the SettlementDesk — a VERIFIED CONTRACT
    // whose code constrains what it can do (never a raw EOA, which wallet-security tools
    // rightly flag as a drainer pattern).
    const wc = (await (await fetch(`${cfg.workerUrl}/config`)).json()) as {
      treasury?: `0x${string}`;
      mirror?: `0x${string}`;
      mover?: `0x${string}`;
    };
    const operator = wc.mover ?? wc.treasury;
    if (!operator || !wc.mirror) throw new Error("worker config unavailable — try again in a minute");
    const ERC721_APPROVAL_ABI = [
      { type: "function", name: "isApprovedForAll", stateMutability: "view", inputs: [{ name: "owner", type: "address" }, { name: "operator", type: "address" }], outputs: [{ type: "bool" }] },
      { type: "function", name: "setApprovalForAll", stateMutability: "nonpayable", inputs: [{ name: "operator", type: "address" }, { name: "approved", type: "bool" }], outputs: [] },
    ] as const;
    const approved = async () =>
      (await publicClient.readContract({
        address: wc.mirror!,
        abi: ERC721_APPROVAL_ABI,
        functionName: "isApprovedForAll",
        args: [address, operator],
      })) as boolean;
    if (await approved()) return;
    const hash = await writeContractAsync({
      address: wc.mirror,
      abi: ERC721_APPROVAL_ABI,
      functionName: "setApprovalForAll",
      args: [operator, true],
      chainId: ROBINHOOD_CHAIN_ID,
    });
    await publicClient.waitForTransactionReceipt({ hash });
    // Stale-node guard (same as the USDC allowance poll): wait until the approval reflects.
    for (let i = 0; i < 15 && !(await approved()); i++) {
      await new Promise((r) => setTimeout(r, 1500));
    }
  }, [address, publicClient, writeContractAsync]);

  // MARKETPLACE BUY — same no-float rail as a rip (approve + deposit on Robinhood Chain → worker bridges →
  // CC /marketplace/buy → mirror mint), but for a SPECIFIC card. Deliberately mirrors ripLive's
  // approve/deposit/poll; ripLive is left untouched (it's a proven money path).
  const buyLive = useCallback(
    async (listing: BuyListingArg, onPhase?: (p: RipLivePhase, s?: RipStatus) => void): Promise<RipStatus & { paidUsd?: number }> => {
      const cfg = ripLiveConfig();
      if (!cfg) throw new Error("rip-live not configured (deploy addresses missing)");
      if (!address) throw new Error("connect your wallet");
      if (!publicClient) throw new Error("no Robinhood RPC client");

      // MAINTENANCE GATE: never start a deposit flow while the worker is mid-deploy. The backend
      // catch-up would still recover a stray deposit, but stopping here means the user gets a clear
      // "we're updating" message instead of a confusing error — and no money moves at all.
      if (!(await workerHealth(cfg.workerUrl))) throw new Error(UPDATING_MESSAGE);

      const { input, depositBase } = buildBuy(cfg, listing, address);

      // 1) Arm the worker's Intake watcher BEFORE the deposit lands.
      await postRip(cfg.workerUrl, input);

      // 2) Approve USDC → Intake (one-time infinite; skipped if allowance already covers it).
      onPhase?.("approving");
      const readAllowance = async () =>
        (await publicClient.readContract({
          address: cfg.usdcAddress,
          abi: ERC20_APPROVE_ABI,
          functionName: "allowance",
          args: [address, cfg.intakeAddress],
        })) as bigint;
      if ((await readAllowance()) < depositBase) {
        const approveHash = await writeContractAsync({
          address: cfg.usdcAddress,
          abi: ERC20_APPROVE_ABI,
          functionName: "approve",
          args: [cfg.intakeAddress, (1n << 256n) - 1n],
          chainId: ROBINHOOD_CHAIN_ID,
        });
        await publicClient.waitForTransactionReceipt({ hash: approveHash });
        for (let i = 0; i < 15 && (await readAllowance()) < depositBase; i++) {
          await new Promise((r) => setTimeout(r, 1500));
        }
      }

      // 3) Deposit, tagged by the sagaId. Retry through a stale-node revert (never a rejection).
      onPhase?.("depositing");
      let depositHash: `0x${string}` | undefined;
      let lastErr: unknown;
      for (let i = 0; i < 3 && !depositHash; i++) {
        try {
          depositHash = await writeContractAsync({
            address: cfg.intakeAddress,
            abi: INTAKE_DEPOSIT_ABI,
            functionName: "deposit",
            args: [input.id, depositBase],
            chainId: ROBINHOOD_CHAIN_ID,
          });
        } catch (e) {
          lastErr = e;
          const msg = e instanceof Error ? e.message : String(e);
          if (/user rejected|user denied|rejected the request/i.test(msg)) throw e;
          await new Promise((r) => setTimeout(r, 2500));
        }
      }
      if (!depositHash) throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
      await publicClient.waitForTransactionReceipt({ hash: depositHash });
      const paidUsd = Number(depositBase) / 1e6;

      // 4) Worker bridges + buys the card + mints the mirror. Poll for the outcome.
      onPhase?.("processing");
      const final = await waitForRip(cfg.workerUrl, input.id, { onUpdate: (s) => onPhase?.("processing", s) });
      onPhase?.(final.status === "done" ? "done" : final.status === "manual" ? "manual" : "error", final);
      return { ...final, paidUsd };
    },
    [address, publicClient, writeContractAsync]
  );

  // OFFER — same deposit rail as a buy, but the saga then PLACES an escrow-backed CC offer
  // and stays open until the seller accepts (mirror mints) or the user cancels (refund).
  // This resolves once the offer is PLACED; the fill can take days and is tracked separately.
  const offerLive = useCallback(
    async (
      listing: { mint: string; ccId: string; priceRaw: number; sellerWallet?: string; card?: { name?: string; image?: string; back?: string; insuredUsd?: number } },
      bidUsd: number,
      onPhase?: (p: RipLivePhase, s?: OfferStatus) => void
    ): Promise<OfferStatus> => {
      const cfg = ripLiveConfig();
      if (!cfg) throw new Error("rip-live not configured (deploy addresses missing)");
      if (!address) throw new Error("connect your wallet");
      if (!publicClient) throw new Error("no Robinhood RPC client");

      // MAINTENANCE GATE: never start a deposit flow while the worker is mid-deploy. The backend
      // catch-up would still recover a stray deposit, but stopping here means the user gets a clear
      // "we're updating" message instead of a confusing error — and no money moves at all.
      if (!(await workerHealth(cfg.workerUrl))) throw new Error(UPDATING_MESSAGE);

      const { input, depositBase } = buildOffer(cfg, listing, bidUsd, address);
      await postOffer(cfg.workerUrl, input); // arm the watcher BEFORE the deposit lands

      onPhase?.("approving");
      const readAllowance = async () =>
        (await publicClient.readContract({
          address: cfg.usdcAddress,
          abi: ERC20_APPROVE_ABI,
          functionName: "allowance",
          args: [address, cfg.intakeAddress],
        })) as bigint;
      if ((await readAllowance()) < depositBase) {
        const approveHash = await writeContractAsync({
          address: cfg.usdcAddress,
          abi: ERC20_APPROVE_ABI,
          functionName: "approve",
          args: [cfg.intakeAddress, (1n << 256n) - 1n],
          chainId: ROBINHOOD_CHAIN_ID,
        });
        await publicClient.waitForTransactionReceipt({ hash: approveHash });
        for (let i = 0; i < 15 && (await readAllowance()) < depositBase; i++) {
          await new Promise((r) => setTimeout(r, 1500));
        }
      }

      onPhase?.("depositing");
      let depositHash: `0x${string}` | undefined;
      let lastErr: unknown;
      for (let i = 0; i < 3 && !depositHash; i++) {
        try {
          depositHash = await writeContractAsync({
            address: cfg.intakeAddress,
            abi: INTAKE_DEPOSIT_ABI,
            functionName: "deposit",
            args: [input.id, depositBase],
            chainId: ROBINHOOD_CHAIN_ID,
          });
        } catch (e) {
          lastErr = e;
          const msg = e instanceof Error ? e.message : String(e);
          if (/user rejected|user denied|rejected the request/i.test(msg)) throw e;
          await new Promise((r) => setTimeout(r, 2500));
        }
      }
      if (!depositHash) throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
      await publicClient.waitForTransactionReceipt({ hash: depositHash });

      onPhase?.("processing");
      const final = await waitForOfferPlacement(cfg.workerUrl, input.id, { onUpdate: (s) => onPhase?.("processing", s) });
      onPhase?.(final.state === "open" || final.status === "done" ? "done" : final.status === "manual" ? "manual" : "error", final);
      return final;
    },
    [address, publicClient, writeContractAsync]
  );

  // MEMBER-BUY — Robinhood-only settlement: deposit the EXACT ask, the worker cancels the CC
  // listing, transfers the mirror seller -> buyer, and pays the seller from the deposit.
  // Settles in seconds (no bridge). Same deposit rail; its own saga + poll.
  const memberBuyLive = useCallback(
    async (
      listing: { mint: string; mirrorTokenId: string; sellerBase: `0x${string}`; priceUsd: number; name?: string; image?: string },
      onPhase?: (p: RipLivePhase, s?: MemberBuyStatus) => void
    ): Promise<MemberBuyStatus> => {
      const cfg = ripLiveConfig();
      if (!cfg) throw new Error("rip-live not configured (deploy addresses missing)");
      if (!address) throw new Error("connect your wallet");
      if (!publicClient) throw new Error("no Robinhood RPC client");

      // MAINTENANCE GATE: never start a deposit flow while the worker is mid-deploy. The backend
      // catch-up would still recover a stray deposit, but stopping here means the user gets a clear
      // "we're updating" message instead of a confusing error — and no money moves at all.
      if (!(await workerHealth(cfg.workerUrl))) throw new Error(UPDATING_MESSAGE);

      const { input, depositBase } = buildMemberBuy(listing, address);
      await postMemberBuy(cfg.workerUrl, input); // settleability checks + watcher armed BEFORE money

      onPhase?.("approving");
      const readAllowance = async () =>
        (await publicClient.readContract({
          address: cfg.usdcAddress,
          abi: ERC20_APPROVE_ABI,
          functionName: "allowance",
          args: [address, cfg.intakeAddress],
        })) as bigint;
      if ((await readAllowance()) < depositBase) {
        const approveHash = await writeContractAsync({
          address: cfg.usdcAddress,
          abi: ERC20_APPROVE_ABI,
          functionName: "approve",
          args: [cfg.intakeAddress, (1n << 256n) - 1n],
          chainId: ROBINHOOD_CHAIN_ID,
        });
        await publicClient.waitForTransactionReceipt({ hash: approveHash });
        for (let i = 0; i < 15 && (await readAllowance()) < depositBase; i++) {
          await new Promise((r) => setTimeout(r, 1500));
        }
      }

      onPhase?.("depositing");
      let depositHash: `0x${string}` | undefined;
      let lastErr: unknown;
      for (let i = 0; i < 3 && !depositHash; i++) {
        try {
          depositHash = await writeContractAsync({
            address: cfg.intakeAddress,
            abi: INTAKE_DEPOSIT_ABI,
            functionName: "deposit",
            args: [input.id, depositBase],
            chainId: ROBINHOOD_CHAIN_ID,
          });
        } catch (e) {
          lastErr = e;
          const msg = e instanceof Error ? e.message : String(e);
          if (/user rejected|user denied|rejected the request/i.test(msg)) throw e;
          await new Promise((r) => setTimeout(r, 2500));
        }
      }
      if (!depositHash) throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
      await publicClient.waitForTransactionReceipt({ hash: depositHash });

      onPhase?.("processing");
      const final = await waitForMemberBuy(cfg.workerUrl, input.id, { onUpdate: (s) => onPhase?.("processing", s) });
      onPhase?.(final.state === "completed" ? "done" : final.status === "manual" ? "manual" : "error", final);
      return final;
    },
    [address, publicClient, writeContractAsync]
  );

  // GIFT CREATE — same deposit rail as a rip, but the worker PARKS it until the recipient opens
  // it. Returns the bearer claim token for the share link. No reveal (nothing is opened yet).
  const giftLive = useCallback(
    async (
      machine: { slug: string; priceUsd: number; name?: string; image?: string },
      bind?: { wallet?: string; xHandle?: string },
      onPhase?: (p: RipLivePhase) => void
    ): Promise<{ token: string }> => {
      const cfg = ripLiveConfig();
      if (!cfg) throw new Error("rip-live not configured (deploy addresses missing)");
      if (!address) throw new Error("connect your wallet");
      if (!publicClient) throw new Error("no Robinhood RPC client");

      // MAINTENANCE GATE: never start a deposit flow while the worker is mid-deploy. The backend
      // catch-up would still recover a stray deposit, but stopping here means the user gets a clear
      // "we're updating" message instead of a confusing error — and no money moves at all.
      if (!(await workerHealth(cfg.workerUrl))) throw new Error(UPDATING_MESSAGE);

      const { input, depositBase } = await buildGift(cfg, machine, address, bind);
      // 1) Register the gift + start its parked saga (arms the Intake watcher), get the token.
      const { token } = await postGiftCreate(cfg.workerUrl, input);

      // 2) Approve USDC → Intake (one-time infinite; skipped if allowance already covers it).
      onPhase?.("approving");
      const readAllowance = async () =>
        (await publicClient.readContract({ address: cfg.usdcAddress, abi: ERC20_APPROVE_ABI, functionName: "allowance", args: [address, cfg.intakeAddress] })) as bigint;
      if ((await readAllowance()) < depositBase) {
        const approveHash = await writeContractAsync({ address: cfg.usdcAddress, abi: ERC20_APPROVE_ABI, functionName: "approve", args: [cfg.intakeAddress, (1n << 256n) - 1n], chainId: ROBINHOOD_CHAIN_ID });
        await publicClient.waitForTransactionReceipt({ hash: approveHash });
        for (let i = 0; i < 15 && (await readAllowance()) < depositBase; i++) await new Promise((r) => setTimeout(r, 1500));
      }

      // 3) Deposit, tagged by the sagaId. Retry through a stale-node revert (never a rejection).
      onPhase?.("depositing");
      let depositHash: `0x${string}` | undefined;
      let lastErr: unknown;
      for (let i = 0; i < 3 && !depositHash; i++) {
        try {
          depositHash = await writeContractAsync({ address: cfg.intakeAddress, abi: INTAKE_DEPOSIT_ABI, functionName: "deposit", args: [input.id, depositBase], chainId: ROBINHOOD_CHAIN_ID });
        } catch (e) {
          lastErr = e;
          const msg = e instanceof Error ? e.message : String(e);
          if (/user rejected|user denied|rejected the request/i.test(msg)) throw e;
          await new Promise((r) => setTimeout(r, 2500));
        }
      }
      if (!depositHash) throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
      await publicClient.waitForTransactionReceipt({ hash: depositHash });
      onPhase?.("done");
      return { token };
    },
    [address, publicClient, writeContractAsync]
  );

  // GIFT OPEN — no deposit (the buyer already paid). Tell the worker to open it (non-turbo,
  // inventory-gated server-side), then poll the underlying rip. The reveal cinematic is driven
  // by the caller (providers.openGift) from the returned card.
  const openGiftLive = useCallback(
    async (token: string, onPhase?: (p: RipLivePhase, s?: RipStatus) => void): Promise<RipStatus> => {
      const cfg = ripLiveConfig();
      if (!cfg) throw new Error("rip-live not configured");
      if (!address) throw new Error("connect your wallet");
      const res = await postGiftOpen(cfg.workerUrl, token, address);
      if (!res.ok || !res.sagaId) throw new Error(res.error ?? "couldn't open this gift right now");
      onPhase?.("processing");
      const final = await waitForRip(cfg.workerUrl, res.sagaId, { onUpdate: (s) => onPhase?.("processing", s) });
      onPhase?.(final.status === "done" ? "done" : final.status === "manual" ? "manual" : "error", final);
      return final;
    },
    [address]
  );

  // ---------------------------------------------------------------------------
  // The approve+deposit half of every paid flow, in ONE place.
  //
  // This block is currently copy-pasted five times above (ripLive, buyLive, offerLive,
  // memberBuyLive, giftLive) — redeem would have been the sixth. Extracted here and used
  // by redeemLive only; porting the other five is a separate change, because they're live
  // money paths and each deserves its own verification rather than riding along on this one.
  //
  // Both guards are load-bearing and were learned the hard way upstream:
  //   - the allowance re-poll: a load-balanced RPC can serve a node that hasn't seen the
  //     approve yet, which spuriously reverts a real deposit;
  //   - the deposit retry: retries a stale-node revert, but NEVER a wallet rejection
  //     (retrying a rejection re-prompts a user who already said no).
  // ---------------------------------------------------------------------------
  const payIntake = useCallback(
    async (sagaId: `0x${string}`, depositBase: bigint, onPhase?: (p: RipLivePhase) => void): Promise<`0x${string}`> => {
      const cfg = ripLiveConfig();
      if (!cfg) throw new Error("rip-live not configured");
      if (!address) throw new Error("connect your wallet");
      if (!publicClient) throw new Error("no Robinhood RPC client");

      onPhase?.("approving");
      const readAllowance = async () =>
        (await publicClient.readContract({
          address: cfg.usdcAddress,
          abi: ERC20_APPROVE_ABI,
          functionName: "allowance",
          args: [address, cfg.intakeAddress],
        })) as bigint;
      if ((await readAllowance()) < depositBase) {
        const approveHash = await writeContractAsync({
          address: cfg.usdcAddress,
          abi: ERC20_APPROVE_ABI,
          functionName: "approve",
          args: [cfg.intakeAddress, (1n << 256n) - 1n],
          chainId: ROBINHOOD_CHAIN_ID,
        });
        await publicClient.waitForTransactionReceipt({ hash: approveHash });
        for (let i = 0; i < 15 && (await readAllowance()) < depositBase; i++) {
          await new Promise((r) => setTimeout(r, 1500));
        }
      }

      onPhase?.("depositing");
      let depositHash: `0x${string}` | undefined;
      let lastErr: unknown;
      for (let i = 0; i < 3 && !depositHash; i++) {
        try {
          depositHash = await writeContractAsync({
            address: cfg.intakeAddress,
            abi: INTAKE_DEPOSIT_ABI,
            functionName: "deposit",
            args: [sagaId, depositBase],
            chainId: ROBINHOOD_CHAIN_ID,
          });
        } catch (e) {
          lastErr = e;
          const msg = e instanceof Error ? e.message : String(e);
          if (/user rejected|user denied|rejected the request/i.test(msg)) throw e;
          await new Promise((r) => setTimeout(r, 2500));
        }
      }
      if (!depositHash) throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
      await publicClient.waitForTransactionReceipt({ hash: depositHash });
      return depositHash;
    },
    [address, publicClient, writeContractAsync]
  );

  /** Redeem the physical slab: file the request, pay CC's bill, wait for the mirror to be escrowed.
   *
   *  The deposit is the EXACT quote — no bridgeFeeBuffer. That buffer exists only because rip funds
   *  must survive the Across hop to Solana; this fee stays in the treasury on Robinhood Chain (the
   *  owner pays CC out-of-band), so charging a buffer would be charging a markup. Same reasoning as
   *  buildMemberBuy.
   *
   *  We deposit the WORKER's quote, not the form's: /redeem re-prices server-side, so this is the
   *  only number guaranteed to match what was recorded. */
  const redeemLive = useCallback(
    async (
      card: { mint: string; mirrorTokenId: string; name: string; valueUsd: number },
      ship: RedeemShip,
      signMessage: (msg: string) => Promise<string>,
      onPhase?: (p: RipLivePhase, s?: RedeemStatus) => void
    ): Promise<{ id: string; quote: RedeemQuote; status: RedeemStatus["status"] }> => {
      const cfg = ripLiveConfig();
      if (!cfg) throw new Error("redemption isn't live yet (deploy addresses missing)");
      if (!address) throw new Error("connect your wallet");

      // Never start a payment mid-deploy — the user gets "we're updating" instead of a
      // confusing revert, and no money moves.
      if (!(await workerHealth(cfg.workerUrl))) throw new Error(UPDATING_MESSAGE);

      const sagaId = genSagaId();
      const ts = Date.now();
      const sig = await signMessage(redeemMessage(card.mint, sagaId, ts));

      // Tell the worker FIRST so its Intake watcher is armed before the deposit lands. This also
      // runs the ownership + Free-state checks, so an ineligible card is refused BEFORE the user
      // is asked for a single wallet popup.
      const { id, quote } = await postRedeem(cfg.workerUrl, {
        wallet: address,
        cardMint: card.mint,
        mirrorTokenId: card.mirrorTokenId,
        cardName: card.name,
        insuredUsd: card.valueUsd,
        ship,
        sagaId,
        ts,
        sig,
      });

      await payIntake(sagaId, toUsdcBase(quote.totalUsd), onPhase);

      // The worker escrows the mirror on the confirmed deposit. Poll until it has.
      onPhase?.("processing");
      const statusSig = async () => {
        const t = Date.now();
        return { ts: t, sig: await signMessage(redeemStatusMessage(id, t)) };
      };
      let last: RedeemStatus | null = null;
      const auth = await statusSig();
      for (let i = 0; i < 80; i++) {
        last = await fetchRedeemStatus(cfg.workerUrl, { wallet: address, id, ...auth });
        if (last && (last.status === "escrowed" || last.status === "shipped" || last.status === "manual_review")) break;
        onPhase?.("processing", last ?? undefined);
        await new Promise((r) => setTimeout(r, 2500));
      }
      const status = last?.status ?? "paid";
      onPhase?.(status === "manual_review" ? "manual" : status === "escrowed" || status === "shipped" ? "done" : "processing", last ?? undefined);
      return { id, quote, status };
    },
    [address, payIntake]
  );

  /** Claim a battle seat + pay for it. The join call arms the seat's parked rip on the worker
   *  FIRST (Intake watcher armed before the deposit lands — same order as every rip), and the
   *  deposit is the WORKER's number: the server froze the price at battle creation and the
   *  client never chooses an amount. After payment the battle page's polling takes over —
   *  there is nothing per-seat to wait for until the lobby fills. */
  const joinBattleLive = useCallback(
    async (
      battleId: string,
      signMessage: (msg: string) => Promise<string>,
      onPhase?: (p: RipLivePhase) => void
    ): Promise<{ seatIdx: number }> => {
      const cfg = ripLiveConfig();
      if (!cfg) throw new Error("battles aren't live yet (deploy addresses missing)");
      if (!address) throw new Error("connect your wallet");
      if (!(await workerHealth(cfg.workerUrl))) throw new Error(UPDATING_MESSAGE);

      const sagaId = genSagaId();
      const ts = Date.now();
      const sig = await signMessage(battleJoinMessage(battleId, sagaId, ts));
      const seat = await postBattleJoin(cfg.workerUrl, { battleId, wallet: address, sagaId, ts, sig });
      // The seat is claimed the moment the join lands. If the user rejects the deposit in
      // the wallet, the sagaId would otherwise be lost with the closure — persist it so the
      // arena can offer "Retry payment" instead of a 10-minute dead-end. Cleared on success.
      try {
        sessionStorage.setItem(`bt-pay-${battleId}`, JSON.stringify({ sagaId, depositUsdc: seat.depositUsdc }));
      } catch { /* private browsing — retry just won't be offered */ }
      await payIntake(sagaId as `0x${string}`, BigInt(seat.depositUsdc), onPhase);
      try {
        sessionStorage.removeItem(`bt-pay-${battleId}`);
      } catch { /* ignore */ }
      return { seatIdx: seat.seatIdx };
    },
    [address, payIntake]
  );

  /** Finish paying for a seat claimed on THIS device whose deposit was rejected/interrupted. */
  const retryBattlePayment = useCallback(
    async (battleId: string, onPhase?: (p: RipLivePhase) => void): Promise<void> => {
      if (!address) throw new Error("connect your wallet");
      const raw = sessionStorage.getItem(`bt-pay-${battleId}`);
      if (!raw) throw new Error("nothing to retry on this device — your claim frees automatically in 10 minutes");
      const { sagaId, depositUsdc } = JSON.parse(raw) as { sagaId: string; depositUsdc: string };
      await payIntake(sagaId as `0x${string}`, BigInt(depositUsdc), onPhase);
      try {
        sessionStorage.removeItem(`bt-pay-${battleId}`);
      } catch { /* ignore */ }
    },
    [address, payIntake]
  );

  return { ripLive, buyLive, offerLive, memberBuyLive, giftLive, openGiftLive, redeemLive, joinBattleLive, retryBattlePayment, ensureMirrorApproval, ready };
}
