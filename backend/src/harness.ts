// Exhaustive saga harness — proves the money-safety invariant on every branch
// of the INSTANT (bridge-free) flow.
//   npm test   ->  tsc -p tsconfig.run.json && node dist/harness.js

import { PermanentError, type Executor, type Instance } from "./orchestrator/runner";
import type { Command, Hex, RipContext, RipState } from "./orchestrator/types";
import { makeRipExecutor, makeSellExecutor } from "./executors";
import { buildRipEngine, buildSellEngine, mockDeps } from "./wire";
import { InMemoryStore } from "./store/memory";
import { usdc, userPriceUsdc, decimalsFactor, toChainUnits, fromChainUnits } from "./domain/money";
import { quoteRedemption, regionFor } from "./domain/shipping";
import { planRebalance, floatAlerts, type FloatTargets } from "./treasury/policy";
import { TreasuryManager } from "./treasury/manager";
import { mockBridge } from "./adapters/mocks";
import { DOMAIN, evmToBytes32, attest } from "./adapters/cctp";
import { liveBridge, memBridgeStore, fileBridgeStore } from "./adapters/bridge.live";
import { filePayoutStore } from "./adapters/wallet.live";
import { crankAcks, relayCctp, memPendingBurns, type AckSource, type CctpRelaySource } from "./treasury/cranks";
import { route } from "./server";
import { pickBattleWinner, type Worker } from "./worker";
import { fetchOpenOffers, OfferWatcher } from "./adapters/offers.live";
import { ripSaga } from "./orchestrator/rip";

const USER = "0x1111111111111111111111111111111111111111" as Hex;

let pass = 0;
let fail = 0;
function ok(cond: boolean, name: string): void {
  if (cond) {
    pass += 1;
    console.log(`  ok   ${name}`);
  } else {
    fail += 1;
    console.log(`  FAIL ${name}`);
  }
}

/** Wrap an executor so it throws a permanent error on one command kind. */
function failOn<C, E>(base: Executor<C, E>, kind: Command["kind"]): Executor<C, E> {
  return async (cmd, ctx) => {
    if (cmd.kind === kind) throw new PermanentError(`injected failure on ${kind}`);
    return base(cmd, ctx);
  };
}

/** Wrap an executor so it throws a permanent error on either of two command kinds. */
function failOn2<C, E>(base: Executor<C, E>, a: Command["kind"], b: Command["kind"]): Executor<C, E> {
  return async (cmd, ctx) => {
    if (cmd.kind === a || cmd.kind === b) throw new PermanentError(`injected failure on ${cmd.kind}`);
    return base(cmd, ctx);
  };
}

function ripInput(id: string) {
  return {
    id,
    user: { base: USER },
    machineSlug: "onepiece_250",
    pricePaidUsdc: userPriceUsdc(250),
    gachaCostUsdc: usdc(250),
    vaultRecipient: "Vau1tSo1ana000000000000000000000000000000000",
  };
}
function sellInput(id: string) {
  return {
    id,
    user: { base: USER },
    mirrorTokenId: 1001n,
    cardMint: "So1aMintOPLuffyMangaRareXXXXXXXXXXXXXXXXXXXX",
    quoteUsdc: usdc(272),
  };
}

async function main(): Promise<void> {
  // ------------- RIP (NO FLOAT: deposit -> sweep+bridge -> buy -> mint) -------------
  console.log("\nRIP saga (no-float: bridge the user's USDC)");

  {
    // HTTP-boundary regression: the frontend posts amounts as JSON strings; start() must coerce
    // to bigint or downstream math throws "Cannot mix BigInt..." (killed the first mainnet rip).
    const r = ripSaga.start({
      id: "rip-str",
      user: { base: ("0x" + "1".repeat(40)) as Hex },
      machineSlug: "pokemon_25",
      pricePaidUsdc: "25025027",
      gachaCostUsdc: "25025027",
      vaultRecipient: "X",
    });
    ok(
      typeof r.ctx.pricePaidUsdc === "bigint" && r.ctx.pricePaidUsdc === 25025027n && typeof r.ctx.gachaCostUsdc === "bigint",
      "rip: HTTP string amounts coerced to bigint at the saga boundary"
    );
  }

  {
    const ri = await buildRipEngine(mockDeps()).start(ripInput("rip-happy"));
    ok(ri.state === "completed" && ri.status === "done", "happy: completed");
    ok(!!ri.ctx.card && !!ri.ctx.mirror, "happy: card pulled + mirror minted");
    ok(ri.ctx.funded === true && !!ri.ctx.bridge, "happy: user's USDC bridged to Solana BEFORE buying (no float)");
  }
  {
    // FUND_RIP fails before any buy. The deposit may or may not be swept, so we never
    // auto-refund from Base — escalate.
    const deps = mockDeps();
    const ri = await buildRipEngine(deps, {}, failOn(makeRipExecutor(deps), "FUND_RIP")).start(ripInput("rip-fund"));
    ok(ri.state === "manual_review", "fund_rip fails: manual_review (funds mid-bridge / not auto-refunded)");
    ok(ri.ctx.funded !== true && !ri.ctx.card, "fund_rip fails: never funded, never bought");
  }
  {
    // TURBO threads from the user's per-rip choice → ctx → BUY_GACHA command (so the buy +
    // availability probe use the chosen turbo). turbo:true must reach the BUY_GACHA command.
    const ctxT = ripSaga.start({
      id: "rip-tflag",
      user: { base: ("0x" + "2".repeat(40)) as Hex },
      machineSlug: "pokemon_25",
      pricePaidUsdc: "25000000",
      gachaCostUsdc: "25000000",
      vaultRecipient: "X",
      turbo: true,
    }).ctx;
    const funded = ripSaga.reduce("fund_rip", ctxT, { type: "RIP_FUNDED", burnRef: "b", mintRef: "m" });
    const buy = funded.commands.find((c) => c.kind === "BUY_GACHA") as { kind: "BUY_GACHA"; turbo?: boolean } | undefined;
    ok(ctxT.turbo === true && buy?.turbo === true, "turbo: user choice threads start → ctx → BUY_GACHA command");
  }
  {
    // TURBO auto-sell: a Common pull (card.autoSoldUsd set) must NOT mint a mirror — it
    // routes to crediting_user (CREDIT_USER), then USER_CREDITED settles as auto_sold (= done).
    const ctx0 = ripSaga.start(ripInput("rip-turbo")).ctx;
    const credited = ripSaga.reduce("gacha_purchasing", ctx0, {
      type: "GACHA_REVEALED",
      card: { mint: "So111", name: "Common — instantly sold", rarity: "Common", insuredUsd: 18.5, autoSold: true, autoSoldUsd: 18.5 },
    });
    ok(
      credited.state === "crediting_user" && credited.commands[0]?.kind === "CREDIT_USER" && credited.commands[0].amount === 18_500_000n,
      "turbo auto-sell: GACHA_REVEALED(autoSold) -> crediting_user + CREDIT_USER($18.50)"
    );
    const done = ripSaga.reduce("crediting_user", credited.ctx, { type: "USER_CREDITED", txHash: ("0x" + "a".repeat(64)) as Hex });
    ok(done.state === "auto_sold" && ripSaga.terminal("auto_sold") === "done", "turbo auto-sell: USER_CREDITED -> auto_sold (terminal done)");

    // Defensive: autoSold but a MISSING/zero amount must escalate — NEVER mint a mirror of a
    // sold card, never credit a guessed sum.
    const zero = ripSaga.reduce("gacha_purchasing", ripSaga.start(ripInput("rip-turbo0")).ctx, {
      type: "GACHA_REVEALED",
      card: { mint: "So222", name: "Common — instantly sold", rarity: "Common", insuredUsd: 0, autoSold: true, autoSoldUsd: 0 },
    });
    ok(
      zero.state === "manual_review" && !zero.commands.some((c) => c.kind === "MINT_MIRROR"),
      "turbo auto-sell: zero/unknown buyback -> manual_review (never mints a mirror)"
    );
  }
  {
    // Availability-probe failure: the executor ALREADY refunded the intact deposit on-chain
    // (reason carries the marker), so the saga settles cleanly as refunded — no human needed.
    const t = ripSaga.reduce("fund_rip", ripSaga.start(ripInput("rip-probe")).ctx, {
      type: "STEP_FAILED",
      step: "fund_rip",
      reason: "machine pokemon_25 unavailable at CC (Machine is empty) — deposit auto-refunded (0xref)",
      permanent: true,
    });
    ok(t.state === "refunded" && t.commands.length === 0, "fund_rip probe-fail: auto-refunded -> refunded (not manual)");
  }
  {
    // Buy fails AFTER funding (e.g. CC "Machine is empty"): the user's USDC is on Solana, so an
    // Intake refund is impossible — AUTO-REFUND instead (bridge the swept USDC back + pay the
    // user). No human, no stranded payment. This is the exact failure that stranded a real $50.
    const deps = mockDeps();
    const ri = await buildRipEngine(deps, {}, failOn(makeRipExecutor(deps), "BUY_GACHA")).start(ripInput("rip-gacha"));
    ok(ri.state === "refunded", "gacha fails after funding: AUTO-REFUNDED (bridge-back + pay), not stranded");
    ok(!ri.ctx.card && ri.ctx.funded === true && !!ri.ctx.refund, "gacha fails: funded, no card, user refunded from the swept funds");
  }
  {
    // AUTO-REFUND falls back to manual_review ONLY if the bridge-back/refund itself fails
    // permanently (the rare genuine human case — CC charged, card in limbo, Solana ATA short).
    const deps = mockDeps();
    const ri = await buildRipEngine(deps, {}, failOn2(makeRipExecutor(deps), "BUY_GACHA", "RESOLVE_BUY_FAILURE")).start(ripInput("rip-norefund"));
    ok(ri.state === "manual_review" && !ri.ctx.refund, "auto-refund itself fails: escalates to manual_review (funds owed, alerted)");
  }
  {
    // AUTO-HEAL an ALREADY-stuck buy-failure (a saga that reached manual_review before this
    // path existed — exactly the real user's saga). One AUTO_REFUND event resolves it.
    const stuck = ripSaga.reduce("manual_review", { ...ripSaga.start(ripInput("rip-heal")).ctx, funded: true, error: "Machine is empty" }, { type: "AUTO_REFUND" });
    ok(stuck.state === "refunding_swept" && stuck.commands[0]?.kind === "RESOLVE_BUY_FAILURE", "AUTO_REFUND heals a stuck funded-no-card rip -> bridge-back + refund");
    const guardCard = ripSaga.reduce("manual_review", { ...ripSaga.start(ripInput("rip-heal2")).ctx, funded: true, card: { mint: "m", name: "x", rarity: "Rare", insuredUsd: 9 } }, { type: "AUTO_REFUND" });
    ok(guardCard.state === "manual_review" && guardCard.commands.length === 0, "AUTO_REFUND guard: a HELD card never refunds (mint-retry territory, not refund)");
  }
  {
    // FUND-STAGE OPERATOR REFUND: FUND_RIP escalated before the sweep executed (the live
    // incident: nonce-wedged sweep, deposit verifiably still in Intake). INTAKE_REFUNDED
    // records the confirmed on-chain refund — but ONLY for a truly un-funded, card-less saga.
    const tx = ("0x" + "ab".repeat(32)) as `0x${string}`;
    const fr = ripSaga.reduce("manual_review", { ...ripSaga.start(ripInput("rip-fundfail")).ctx, error: "fund_rip: nonce too high" }, { type: "INTAKE_REFUNDED", txHash: tx });
    ok(fr.state === "refunded" && fr.ctx.refund?.txHash === tx && fr.commands.length === 0,
      "INTAKE_REFUNDED: fund-stage manual_review -> refunded (no commands — the money already moved on-chain)");
    const frFunded = ripSaga.reduce("manual_review", { ...ripSaga.start(ripInput("rip-fundfail2")).ctx, funded: true }, { type: "INTAKE_REFUNDED", txHash: tx });
    ok(frFunded.state === "manual_review" && !frFunded.ctx.refund,
      "INTAKE_REFUNDED guard: a FUNDED saga never takes the Intake path (money already left Intake)");
    const frCard = ripSaga.reduce("manual_review", { ...ripSaga.start(ripInput("rip-fundfail3")).ctx, card: { mint: "m", name: "x", rarity: "Rare", insuredUsd: 9 } }, { type: "INTAKE_REFUNDED", txHash: tx });
    ok(frCard.state === "manual_review" && !frCard.ctx.refund,
      "INTAKE_REFUNDED guard: a saga HOLDING a card never refunds the deposit");
    // ABANDONED await_deposit: money landed on-chain, confirmation missed, saga slept — the
    // operator refund (age-gated in the worker) records the on-chain refund and closes it.
    const frSleep = ripSaga.reduce("await_deposit", ripSaga.start(ripInput("rip-sleeper")).ctx, { type: "INTAKE_REFUNDED", txHash: tx });
    ok(frSleep.state === "refunded" && frSleep.ctx.refund?.txHash === tx && frSleep.commands.length === 0,
      "INTAKE_REFUNDED: an abandoned await_deposit -> refunded (no commands)");
  }
  {
    const deps = mockDeps();
    const ri = await buildRipEngine(deps, {}, failOn(makeRipExecutor(deps), "MINT_MIRROR")).start(ripInput("rip-mint"));
    ok(ri.state === "manual_review" && ri.status === "manual", "mint fails (card held): manual_review");
    ok(!!ri.ctx.card && !ri.ctx.mirror && !ri.ctx.refund, "INVARIANT: card held, NOT auto-refunded");
  }
  {
    // RECYCLED-STOCK RETRY: mint fails once (e.g. the re-pulled card's mirror was parked in
    // the treasury) -> manual_review; an operator RETRY_MINT re-issues MINT_MIRROR, which now
    // succeeds (the live adapter hands over the parked mirror) -> completed.
    const deps = mockDeps();
    const exec = makeRipExecutor(deps);
    let mintFails = 1;
    const flaky: typeof exec = async (cmd, ctx) => {
      if (cmd.kind === "MINT_MIRROR" && mintFails-- > 0) throw new PermanentError("mint conflict: parked in treasury");
      return exec(cmd, ctx);
    };
    const eng = buildRipEngine(deps, {}, flaky);
    const ri = await eng.start(ripInput("rip-retry"));
    ok(ri.state === "manual_review" && !!ri.ctx.card && !ri.ctx.mirror, "retry setup: mint failed -> manual_review, card held");
    const after = await eng.dispatch("rip-retry", { type: "RETRY_MINT" });
    ok(after.state === "completed" && !!after.ctx.mirror && !after.ctx.error, "RETRY_MINT: manual_review -> completed, mirror delivered");
  }
  {
    // RETRY_MINT guards — only a mint-stage escalation may retry; everything else no-ops.
    const base = ripSaga.start(ripInput("rip-guard")).ctx;
    const turbo = ripSaga.reduce(
      "manual_review",
      { ...base, card: { mint: "So1", name: "x", rarity: "Common", insuredUsd: 10, autoSold: true } },
      { type: "RETRY_MINT" }
    );
    ok(turbo.state === "manual_review" && turbo.commands.length === 0, "RETRY_MINT guard: auto-sold (turbo) card never mints");
    const noCard = ripSaga.reduce("manual_review", base, { type: "RETRY_MINT" });
    ok(noCard.state === "manual_review" && noCard.commands.length === 0, "RETRY_MINT guard: no held card -> no-op");
  }

  // ---------------- GIFT (deferred-open: pay now, the recipient opens later) ----------------
  {
    // A funded gift PARKS — nothing is swept or bought until the recipient opens it.
    const gi = await buildRipEngine(mockDeps()).start({ ...ripInput("gift-park"), gift: true });
    ok(gi.state === "awaiting_open" && gi.ctx.funded !== true && !gi.ctx.card, "gift: deposit parks at awaiting_open (card undetermined until opened)");
  }
  {
    // The recipient REDEEMs -> the rip runs now, and the mirror mints to the RECIPIENT, not the payer.
    const RECIP = ("0x" + "9".repeat(40)) as Hex;
    const eng = buildRipEngine(mockDeps());
    await eng.start({ ...ripInput("gift-open"), gift: true });
    const after = await eng.dispatch("gift-open", { type: "REDEEM", recipient: RECIP });
    ok(after.state === "completed" && !!after.ctx.mirror, "gift REDEEM: rips through to completed, mirror minted");
    ok(after.ctx.user.base === RECIP, "gift REDEEM: mirror mints to the OPENER, never the payer");
  }
  {
    // An unopened gift reclaimed (expiry) refunds the PAYER — deposit was never swept, so it's a
    // clean Intake refund, and it never rips.
    const eng = buildRipEngine(mockDeps());
    const g = await eng.start({ ...ripInput("gift-reclaim"), gift: true });
    const payer = g.ctx.user.base;
    const after = await eng.dispatch("gift-reclaim", { type: "GIFT_RECLAIM" });
    ok(after.state === "refunded" && !after.ctx.card, "gift reclaim: refunded, never ripped");
    ok(after.ctx.user.base === payer, "gift reclaim: refund goes to the payer");
  }
  {
    // GIFT money-safety: a buy that fails AFTER the recipient opened (funds already swept) must
    // refund the BUYER (giftPayer), never the recipient — the opener can never get the cash.
    const RECIP = ("0x" + "9".repeat(40)) as Hex;
    const PAYER = ("0x" + "1".repeat(40)) as Hex; // == ripInput's USER
    const ctx = { ...ripSaga.start({ ...ripInput("gift-safe"), gift: true, giftPayer: PAYER }).ctx, user: { base: RECIP } };
    const tr = ripSaga.reduce("gacha_purchasing", ctx, { type: "STEP_FAILED", step: "gacha_purchasing", reason: "Machine is empty", permanent: true });
    const cmd = tr.commands.find((c) => c.kind === "RESOLVE_BUY_FAILURE") as { to: string } | undefined;
    ok(tr.state === "refunding_swept" && cmd?.to === PAYER, "gift buy-fail refunds the BUYER, never the recipient");
  }

  // ---------------- SELL (instant: escrow -> CC buyback -> pay from CC's proceeds) ----------------
  console.log("\nSELL saga (CC-buyback funded, no float)");

  {
    const si = await buildSellEngine(mockDeps()).start(sellInput("sell-happy"));
    ok(si.state === "completed" && si.status === "done", "happy: completed");
    ok(!!si.ctx.escrow && !!si.ctx.proceeds && !!si.ctx.payout, "happy: mirror locked -> CC bought it back -> user paid from CC's proceeds");
  }
  {
    const deps = mockDeps();
    const si = await buildSellEngine(deps, {}, failOn(makeSellExecutor(deps), "ESCROW_MIRROR")).start(sellInput("sell-escrow"));
    ok(si.state === "aborted" && !si.ctx.proceeds && !si.ctx.payout, "escrow fails (nothing moved): aborted, no CC buyback attempted");
  }
  {
    const deps = mockDeps();
    const si = await buildSellEngine(deps, {}, failOn(makeSellExecutor(deps), "BUYBACK_CC")).start(sellInput("sell-buyback"));
    ok(si.state === "aborted" && !!si.ctx.returned && !si.ctx.payout, "CC declines (pre-sale): mirror returned, user never charged");
  }
  {
    const deps = mockDeps();
    const si = await buildSellEngine(deps, {}, failOn(makeSellExecutor(deps), "PAY_USER")).start(sellInput("sell-pay"));
    ok(si.state === "manual_review" && !!si.ctx.proceeds && !si.ctx.payout, "INVARIANT: after CC buys the card, a stuck payout escalates (never returns a sold card)");
  }

  // ---------------- Durability ----------------
  console.log("\nDurability");

  {
    // Simulate a crash mid-flight in "gacha_purchasing".
    const deps = mockDeps();
    const store = new InMemoryStore<RipState, RipContext>();
    const seeded: Instance<RipState, RipContext> = {
      id: "rip-resume",
      kind: "rip",
      state: "gacha_purchasing",
      ctx: ripInput("rip-resume"),
      status: "running",
      history: [],
    };
    await store.save(seeded);
    const ri = await buildRipEngine(deps, {}, undefined, store).resume("rip-resume");
    ok(ri.state === "completed" && !!ri.ctx.mirror, "resume from mid-state -> completed");
  }
  {
    const eng = buildRipEngine(mockDeps());
    const a = await eng.start(ripInput("rip-idem"));
    const tok = a.ctx.mirror?.tokenId;
    const b = await eng.dispatch("rip-idem", { type: "DEPOSIT_CONFIRMED", txHash: `0x${"e".repeat(64)}` as Hex });
    ok(b.state === "completed" && b.ctx.mirror?.tokenId === tok, "duplicate event is a no-op (no double-mint)");
  }

  // ---------------- MULTICHAIN stablecoin decimals (6-dec canonical <-> EVM chain units) ----------------
  // The money path accounts in canonical 6-dec everywhere; only the on-chain I/O boundary (Intake
  // deposit/sweep, bridge dest amount, treasury transfer) converts to the chain's own decimals.
  // Robinhood/Base are 6-dec (factor 1 — byte-identical to single-chain); BSC USDT/USDC are 18-dec.
  console.log("\nMultichain decimals");

  {
    ok(decimalsFactor(6) === 1n, "6-dec factor is 1 (no-op: Robinhood/Base unchanged)");
    ok(decimalsFactor(18) === 1_000_000_000_000n, "18-dec factor is 1e12 (BSC)");
    let threw = false;
    try { decimalsFactor(5); } catch { threw = true; }
    ok(threw, "sub-6-dec decimals rejected (never downscale-lose precision)");
  }
  {
    // 6-dec is a perfect identity in BOTH directions — the single-chain build's exact behavior.
    const p = userPriceUsdc(250); // 250_000000 canonical
    ok(toChainUnits(p, 6) === p, "toChainUnits @6 == identity (Base is a drop-in)");
    ok(fromChainUnits(p, 6) === p, "fromChainUnits @6 == identity");
  }
  {
    // 18-dec: a $25.275 deposit scales up by 1e12 and round-trips back to the exact 6-dec cents.
    const price6 = usdc(25.275); // 25_275000
    const onBsc = toChainUnits(price6, 18);
    ok(onBsc === 25_275000n * 1_000_000_000_000n, "toChainUnits @18 scales 6-dec -> 18-dec exactly");
    ok(fromChainUnits(onBsc, 18) === price6, "round-trip @18 preserves the canonical amount");
  }
  {
    // Underpayment gate on BSC: a deposit of EXACTLY the declared price must normalize to exactly
    // declared (not one unit under, which would falsely trip the gate). And dust ABOVE the price
    // truncates DOWN — the safe direction (an over-payment never rounds a saga into "underpaid").
    const declared = userPriceUsdc(250); // 6-dec
    const exactDeposit = toChainUnits(declared, 18); // what the frontend sends on BSC
    ok(fromChainUnits(exactDeposit, 18) === declared, "exact BSC deposit normalizes to exactly declared (gate passes)");
    ok(fromChainUnits(exactDeposit + 999_999_999_999n, 18) === declared, "sub-cent dust above truncates down (gate never falsely trips)");
    ok(fromChainUnits(exactDeposit - 1n, 18) < declared, "a real underpayment still reads as < declared (gate holds)");
  }

  // ---------------- Treasury float policy + manager (background, off user path) ----------------
  console.log("\nTreasury float policy");

  const targets: FloatTargets = { baseMin: usdc(1000), solanaMin: usdc(1000), minBridge: usdc(50) };
  {
    // Base short, Solana rich -> bridge solana->base, capped by the deficit.
    const plan = planRebalance({ base: usdc(200), solana: usdc(5000) }, targets);
    ok(plan?.from === "solana" && plan?.to === "base" && plan?.amount === usdc(800), "rebalance: tops up the short chain from the rich one");
  }
  {
    // Never drain the donor below its own minimum: only its surplus is movable.
    const plan = planRebalance({ base: usdc(0), solana: usdc(1200) }, targets);
    ok(plan?.amount === usdc(200), "rebalance: moves only the donor's surplus (never below its min)");
  }
  {
    ok(planRebalance({ base: usdc(2000), solana: usdc(2000) }, targets) === null, "rebalance: both healthy -> no bridge");
    ok(planRebalance({ base: usdc(10), solana: usdc(10) }, targets) === null, "rebalance: both short -> no internal bridge (alert instead)");
    ok(planRebalance({ base: usdc(990), solana: usdc(1010) }, targets) === null, "rebalance: sub-minBridge deficit -> no dust bridge");
    ok(floatAlerts({ base: usdc(10), solana: usdc(10) }, targets).length === 2, "alerts: both lows reported");
  }
  {
    // Manager executes the planned bridge via the shared router and reports the amount.
    let bridged = 0n;
    const mgr = new TreasuryManager({
      balances: async () => ({ base: usdc(100), solana: usdc(5000) }),
      bridge: mockBridge(),
      targets,
      crankAcks: async () => { bridged += 1n; return 2; },
      relayCctp: async () => 1,
    });
    const res = await mgr.tick();
    ok(res.bridged === usdc(900) && res.alerts.length === 1, "manager.tick: bridged the deficit + raised the low-float alert");
    ok(bridged === 1n, "manager.tick: cranked settlement acks");
  }

  console.log("\nBridge (CCTP V2)");
  {
    ok(DOMAIN.solana === 5 && DOMAIN.base === 6, "bridge: CCTP domains solana=5 base=6");
    ok(evmToBytes32("0x01").length === 66 && evmToBytes32("0xABCdef0000000000000000000000000000000001").endsWith("abcdef0000000000000000000000000000000001"), "bridge: evmToBytes32 right-aligns to 32 bytes");

    // attest() polls Circle until the attestation is complete (404 -> pending -> complete).
    let calls = 0;
    const fakeFetch = (async () => {
      calls++;
      if (calls < 2) return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
      return { ok: true, status: 200, json: async () => ({ messages: [{ status: "complete", message: "0xMSG", attestation: "0xATT" }] }) } as unknown as Response;
    }) as unknown as typeof fetch;
    const att = await attest(5, "burnsig", { fetchImpl: fakeFetch, pollMs: 1, timeoutMs: 5000 });
    ok(att.message === "0xMSG" && att.attestation === "0xATT" && calls === 2, "bridge: attest polls until complete");

    // Idempotency: a retry with the same idemKey reuses the first burn — NEVER double-burns.
    const store = memBridgeStore();
    await store.put("k1", { route: "cctp", ref: "BURNSIG" });
    const throwSolana = {
      burn: async () => { throw new Error("MUST NOT burn on idempotent hit"); },
      receive: async () => { throw new Error("nope"); },
      recipientTokenAccount: () => "11111111111111111111111111111111",
      canReceive: () => false,
    };
    const fakeSigner = { getAddress: async () => "0x" + "1".repeat(40) } as unknown as import("ethers").Signer;
    const br = liveBridge({ evm: { signer: fakeSigner }, evmRecipient: "0x" + "2".repeat(40), solana: throwSolana, store });
    const r = await br.bridge({ from: "solana", to: "base", amount: 100n, idemKey: "k1" });
    ok(r.ref === "BURNSIG" && r.route === "cctp", "bridge: idempotent — reuses the first burn, never double-burns");

    let threw = false;
    try { await br.bridge({ from: "base", to: "base", amount: 1n, idemKey: "k2" }); } catch { threw = true; }
    ok(threw, "bridge: rejects from==to");

    // Durable store: a NEW instance over the same file (= a worker restart) still knows about
    // the burn — the double-burn guard must survive a crash inside the burn->mint window.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const os = require("node:os") as typeof import("node:os");
    const fsPath = `${os.tmpdir()}/scalpers-bridge-store-test-${process.pid}.json`;
    const s1 = fileBridgeStore(fsPath);
    await s1.put("rip-1:FUND_RIP", { route: "cctp", ref: "0xBURN" });
    const s2 = fileBridgeStore(fsPath); // "restart"
    const after = await s2.get("rip-1:FUND_RIP");
    ok(after?.ref === "0xBURN", "bridge: durable store survives a restart (double-burn guard)");
    (require("node:fs") as typeof import("node:fs")).unlinkSync(fsPath);

    // Payout store: the pinned nonce + recorded hash survive a restart, so a resumed payout
    // returns the cached hash instead of broadcasting a second transfer (double-pay guard).
    const payPath = `${os.tmpdir()}/scalpers-payout-store-test-${process.pid}.json`;
    const p1 = filePayoutStore(payPath);
    await p1.put("rip-x:CREDIT_USER", { nonce: 7 }); // pinned before broadcast
    await p1.put("rip-x:CREDIT_USER", { nonce: 7, txHash: "0xPAID" }); // recorded on broadcast
    const p2 = filePayoutStore(payPath); // "restart"
    const pr = await p2.get("rip-x:CREDIT_USER");
    ok(pr?.nonce === 7 && pr?.txHash === "0xPAID", "payout: durable store survives a restart (double-pay guard)");
    (require("node:fs") as typeof import("node:fs")).unlinkSync(payPath);
  }

  console.log("\nSettlement cranks");
  {
    // crankAcks publishes every queued ack, counts successes, and a failure is skipped
    // (left queued on-chain, retried next tick) — never crashes the loop.
    const published: string[] = [];
    const ackSrc: AckSource = {
      pendingAcks: async () => [{ mint: "A", ack: 1 }, { mint: "B", ack: 3 }, { mint: "C", ack: 2 }],
      publishAck: async (m) => {
        if (m === "B") throw new Error("rpc down");
        published.push(m);
        return "sig" + m;
      },
    };
    const nAcks = await crankAcks(ackSrc);
    ok(nAcks === 2 && published.length === 2 && !published.includes("B"), "cranks: publishes acks, skips the failed one (retried next tick)");

    // relayCctp mints each pending burn then CLEARS it; a failed one stays for retry
    // (idempotent — never double-mints, never drops an unfinished burn).
    const store = memPendingBurns();
    await store.add({ id: "b1", sourceDomain: 5, burnTx: "t1" });
    await store.add({ id: "b2", sourceDomain: 5, burnTx: "t2" });
    const relaySrc: CctpRelaySource = {
      pendingBurns: () => store.list(),
      relay: async (b) => {
        if (b.id === "b2") throw new Error("attestation still pending");
        return "mint" + b.id;
      },
      markRelayed: async (id) => store.remove(id),
    };
    const nRelay = await relayCctp(relaySrc);
    const left = await store.list();
    ok(nRelay === 1 && left.length === 1 && left[0]?.id === "b2", "cranks: relays + clears minted burns, keeps the unfinished one for retry");
  }

  console.log("\nWorker host (HTTP)");
  {
    const calls: string[] = [];
    const fakeWorker = {
      startRip: async (i: { id: string }) => { calls.push("rip:" + i.id); },
      startSell: async (i: { id: string }) => { calls.push("sell:" + i.id); },
      ripStatus: async (id: string) =>
        id === "rip1"
          ? { found: true, id, state: "completed", status: "done", mirror: { tokenId: "1001", txHash: "0xabc" } }
          : { found: false },
    } as unknown as Worker;
    const h = await route(fakeWorker, "GET", "/health", undefined);
    ok(h.status === 200 && (h.body as { ok?: boolean }).ok === true, "host: GET /health -> 200 ok");

    // KEEPER PROBES — /health carries each registered background keeper's status(). This is what
    // the ack-verifier cutover runbook reads to PROVE the mirror-thaw keeper re-armed on the newly
    // wired verifier after setWormhole(V2), instead of silently signing against the address it
    // cached before the swap (the failure that bricked 33 cards).
    {
      const { registerKeeperProbe } = await import("./server");
      type Health = { ok?: boolean; keepers?: Record<string, { verifier?: string; error?: string }> };
      const before = (await route(fakeWorker, "GET", "/health", undefined)).body as Health;
      ok(!!before.keepers && before.keepers.mirrorThaw === undefined, "health: keepers is present and empty before any probe registers");

      registerKeeperProbe("mirrorThaw", () => ({ ready: true, disabled: false, lastBlock: 42, thawedCount: 3, verifier: "0xV2" }));
      const after = (await route(fakeWorker, "GET", "/health", undefined)).body as Health;
      ok(after.keepers?.mirrorThaw?.verifier === "0xV2", "health: keepers.mirrorThaw reports the armed verifier");

      // A throwing probe must degrade to an error field, never take /health down with it — an
      // operator mid-cutover needs this endpoint answering more than they need it complete.
      registerKeeperProbe("boom", () => { throw new Error("rpc down"); });
      const broken = await route(fakeWorker, "GET", "/health", undefined);
      const bb = broken.body as Health;
      ok(broken.status === 200 && !!bb.keepers?.boom?.error && bb.keepers?.mirrorThaw?.verifier === "0xV2",
        "health: a throwing keeper probe reports an error without 500-ing /health");
    }
    const r = await route(fakeWorker, "POST", "/rip", { id: "rip1" });
    ok(r.status === 202 && calls.includes("rip:rip1"), "host: POST /rip starts a rip");
    // Sells are signature-gated (EIP-191): unsigned -> 401, properly signed -> 202.
    const unsigned = await route(fakeWorker, "POST", "/sell", { id: "sell1" });
    ok(unsigned.status === 401, "host: POST /sell without a signature -> 401");
    const { Wallet } = await import("ethers");
    const seller = Wallet.createRandom();
    const ts = Date.now();
    const sig = await seller.signMessage(`SCALPERS: sell mintX saga sell1 ts ${ts}`);
    const s = await route(fakeWorker, "POST", "/sell", {
      id: "sell1",
      user: { base: seller.address },
      mirrorTokenId: "1",
      cardMint: "mintX",
      quoteUsdc: "1000000",
      ts,
      sig,
    });
    ok(s.status === 202 && calls.includes("sell:sell1"), "host: POST /sell starts a sell (signed)");
    ok((await route(fakeWorker, "POST", "/rip", {})).status === 400, "host: POST /rip without id -> 400");
    const st = await route(fakeWorker, "GET", "/rip/rip1", undefined);
    ok(st.status === 200 && (st.body as { status?: string }).status === "done", "host: GET /rip/:id -> status (done + mirror)");
    ok((await route(fakeWorker, "GET", "/rip/unknown", undefined)).status === 404, "host: GET /rip/:id unknown -> 404");
    ok((await route(fakeWorker, "GET", "/nope", undefined)).status === 404, "host: unknown route -> 404");
  }

  console.log("\nBid-watcher / offers");
  {
    const mpResponse = {
      filterNFtCard: [
        { nftAddress: "MINT1", itemName: "Charizard", insuredValue: 1000, offers: [{ buyer: "bob", price: 850 }, { buyer: "amy", price: 900 }] },
        { nftAddress: "MINT2", itemName: "Pikachu", insuredValue: 200, offers: [] },
      ],
    };
    const fakeFetch = (async () => ({ ok: true, status: 200, text: async () => "", json: async () => mpResponse })) as unknown as typeof fetch;

    const offers = await fetchOpenOffers("VAULT", { fetchImpl: fakeFetch });
    ok(offers.length === 2 && offers[0]?.amountUsdc === 900 && offers[0]?.pctOfValue === 90, "offers: fetch maps + ranks bids (best first, % of value)");

    let fired = 0;
    const w = new OfferWatcher({ ownerAddress: "VAULT", fetchImpl: fakeFetch, onNew: () => { fired++; } });
    await w.poll();
    await w.poll(); // same offers -> no new fires
    ok(fired === 2 && w.current().length === 2, "offers: watcher fires onNew once per new bid, then dedupes");

    const fakeWorker2 = {} as unknown as Worker;
    const res = await route(fakeWorker2, "GET", "/offers", undefined, { current: () => w.current() });
    ok(res.status === 200 && (res.body as { offers: unknown[] }).offers.length === 2, "host: GET /offers serves the watcher snapshot");
  }

  console.log("\nRedemption pricing (CC pass-through)");
  {
    // Every expectation below is CC's published table, not our arithmetic:
    // docs.collectorcrypt.com/vault/shipping-api (read 2026-07-16). If one of these
    // fails after a CC rate change, the table in domain/shipping.ts is what's stale.
    const us100 = quoteRedemption(100, "United States");
    ok(us100.withdrawFeeUsd === 2 && us100.shippingUsd === 5.99 && us100.signatureUsd === 0 && us100.totalUsd === 7.99,
      "quote: US $100 -> 2% + $5.99, no signature under $500");

    const us600 = quoteRedemption(600, "United States");
    ok(us600.signatureUsd === 3 && us600.totalUsd === 20.99, "quote: US $600 -> signature surcharge applies at >= $500");

    ok(quoteRedemption(500, "usa").signatureUsd === 3, "quote: signature threshold is inclusive at exactly $500");
    ok(quoteRedemption(499.99, "usa").signatureUsd === 0, "quote: no signature a cent under $500");

    const eu1700 = quoteRedemption(1700, "Germany");
    ok(eu1700.region === "Europe" && eu1700.withdrawFeeUsd === 34 && eu1700.shippingUsd === 29.99 && eu1700.signatureUsd === 0,
      "quote: EU $1,700 -> 2% + $29.99, signature bundled outside the US");

    // Insurance is "exceeds $5,000" — so $5,000 itself is free, a cent over is not.
    ok(quoteRedemption(5000, "usa").insuranceUsd === 0, "quote: no insurance AT $5,000 (threshold is exclusive)");
    const us6k = quoteRedemption(6000, "United States");
    ok(us6k.insuranceUsd === 30 && us6k.totalUsd === 158.99, "quote: US $6,000 -> 0.5% insurance kicks in above $5,000");

    ok(quoteRedemption(100, "Canada").shippingUsd === 20.99, "quote: Canada base rate");
    ok(quoteRedemption(100, "Australia").region === "AustraliaNZ" && quoteRedemption(100, "New Zealand").region === "AustraliaNZ",
      "quote: AU and NZ share one region");
    ok(quoteRedemption(100, "United Kingdom").region === "Europe", "quote: UK bills as Europe");
    ok(regionFor("  UnItEd StAtEs  ") === "USA", "quote: country match is trimmed + case-insensitive");

    // An unrecognised country must land on the DEAREST tier — under-charging here means
    // FLETCHER silently eats CC's bill on every redemption to that country.
    ok(regionFor("Wakanda") === "RestOfWorld" && regionFor("") === "RestOfWorld",
      "quote: unknown/blank country falls back to RestOfWorld (never under-charge)");
    ok(quoteRedemption(100, "Wakanda").shippingUsd === 34.99, "quote: RestOfWorld is the most expensive base");

    ok(quoteRedemption(-5, "usa").insuredUsd === 0 && quoteRedemption(NaN, "usa").totalUsd === 5.99,
      "quote: junk insured value clamps to 0 rather than producing a negative charge");

    const q = quoteRedemption(1234.56, "usa");
    ok(q.totalUsd === +(q.withdrawFeeUsd + q.shippingUsd + q.signatureUsd + q.insuranceUsd).toFixed(2),
      "quote: total is exactly the sum of its parts (no markup, no rounding drift)");
  }

  console.log("\nRedemption routes (auth + validation are the whole boundary here)");
  {
    const { Wallet } = await import("ethers");
    const holder = Wallet.createRandom();
    const opened: Array<{ wallet: string; quote: { totalUsd: number } }> = [];
    const fakeWorker = {
      openRedemption: async (i: { wallet: string; quote: { totalUsd: number } }) => {
        opened.push(i);
        return { id: "r_test1" };
      },
      listRedemptions: () => [
        { id: "r_test1", wallet: holder.address, status: "escrowed", quote: { totalUsd: 7.99 }, ship: { fullName: "Real Person" } },
        { id: "r_other", wallet: "0x000000000000000000000000000000000000dEaD", status: "paid", quote: { totalUsd: 40 }, ship: { fullName: "Someone Else" } },
      ],
      setRedemptionStatus: (_id: string, s: string) =>
        s === "shipped" ? { ok: false, error: 'cannot ship from "paid" — the mirror must be escrowed first' } : { ok: true },
    } as unknown as Worker;

    const goodShip = { fullName: "Real Person", country: "United States", streetAddress: "1 Main St", city: "Austin", state: "Texas", zip: "78701" };
    const mkBody = async (over: Record<string, unknown> = {}) => {
      const ts = Date.now();
      const base = { wallet: holder.address, cardMint: "MINT1", mirrorTokenId: "7", cardName: "Charizard", insuredUsd: 100, ship: goodShip, sagaId: "0xsaga1", ts, ...over };
      const sig = await holder.signMessage(`FLETCHER: redeem ${base.cardMint} saga ${base.sagaId} ts ${base.ts}`);
      return { ...base, sig };
    };

    // --- quote route
    const qr = await route(fakeWorker, "POST", "/redeem-quote", { insuredUsd: 100, country: "United States" });
    ok(qr.status === 200 && (qr.body as { quote: { totalUsd: number } }).quote.totalUsd === 7.99, "route: /redeem-quote prices server-side");
    ok((await route(fakeWorker, "POST", "/redeem-quote", { insuredUsd: -1 })).status === 400, "route: /redeem-quote rejects a negative value");

    // --- signature gate
    ok((await route(fakeWorker, "POST", "/redeem", { wallet: holder.address, cardMint: "MINT1", mirrorTokenId: "7", sagaId: "0xsaga1" })).status === 401,
      "route: /redeem unsigned -> 401");
    const stale = await mkBody({ ts: Date.now() - 20 * 60_000 });
    ok((await route(fakeWorker, "POST", "/redeem", stale)).status === 401, "route: /redeem with an expired signature -> 401");

    // Signed by someone else for the SAME body — the exact "I know your token id" attack.
    const attacker = Wallet.createRandom();
    const forged = await mkBody();
    forged.sig = await attacker.signMessage(`FLETCHER: redeem MINT1 saga 0xsaga1 ts ${forged.ts}`);
    ok((await route(fakeWorker, "POST", "/redeem", forged)).status === 401, "route: /redeem signed by a different wallet -> 401");

    // --- address validation
    for (const missing of ["fullName", "country", "streetAddress", "city", "state"]) {
      const bad = await mkBody({ ship: { ...goodShip, [missing]: "" } });
      const res = await route(fakeWorker, "POST", "/redeem", bad);
      ok(res.status === 400, `route: /redeem rejects a missing ${missing}`);
    }
    ok((await route(fakeWorker, "POST", "/redeem", await mkBody({ ship: { ...goodShip, email: "nope" } }))).status === 400,
      "route: /redeem rejects a malformed email");

    // --- happy path + the price-tamper guard
    opened.length = 0;
    const okRes = await route(fakeWorker, "POST", "/redeem", await mkBody());
    ok(okRes.status === 200 && (okRes.body as { id: string }).id === "r_test1", "route: /redeem signed + valid -> 200");
    ok(opened[0]?.quote.totalUsd === 7.99, "route: /redeem re-quotes server-side (US $100 -> $7.99)");

    // A client claiming a $0 fee must still be charged CC's real bill.
    opened.length = 0;
    await route(fakeWorker, "POST", "/redeem", await mkBody({ quote: { totalUsd: 0 }, totalUsd: 0 }));
    ok(opened[0]?.quote.totalUsd === 7.99, "route: /redeem ignores a client-supplied price (no free shipping by POST)");

    // An unknown country must bill the dearest tier, not fall through to the cheapest.
    opened.length = 0;
    await route(fakeWorker, "POST", "/redeem", await mkBody({ ship: { ...goodShip, country: "Wakanda" } }));
    ok(opened[0]?.quote.totalUsd === 36.99, "route: /redeem prices an unknown country as RestOfWorld");

    // --- admin gate
    ok((await route(fakeWorker, "POST", "/admin/redemptions", { token: "wrong" })).status === 401, "route: /admin/redemptions wrong token -> 401");
    ok((await route(fakeWorker, "POST", "/admin/redemptions", {})).status === 401, "route: /admin/redemptions no token -> 401");
    process.env.ADMIN_TOKEN = "test-admin-token";
    const adm = await route(fakeWorker, "POST", "/admin/redemptions", { token: "test-admin-token" });
    ok(adm.status === 200 && (adm.body as { redemptions: unknown[] }).redemptions.length === 2, "route: /admin/redemptions with the token -> the queue");
    ok((await route(fakeWorker, "POST", "/admin/redemption-status", { token: "test-admin-token", id: "r_test1", status: "bogus" })).status === 400,
      "route: /admin/redemption-status rejects an unknown status");
    const shipEarly = await route(fakeWorker, "POST", "/admin/redemption-status", { token: "test-admin-token", id: "r_test1", status: "shipped" });
    ok(shipEarly.status === 409, "route: cannot mark shipped before the mirror is escrowed");

    // --- the PII gate: an id alone must not reveal someone's home address
    const sts = async (w: typeof holder, id: string) => {
      const ts = Date.now();
      return route(fakeWorker, "POST", "/redeem-status", { wallet: w.address, id, ts, sig: await w.signMessage(`FLETCHER: redeem-status ${id} ts ${ts}`) });
    };
    ok((await sts(holder, "r_test1")).status === 200, "route: /redeem-status returns the owner's own record");
    ok((await sts(attacker, "r_test1")).status === 404, "route: /redeem-status hides a record from a non-owner");
    ok((await sts(holder, "r_other")).status === 404, "route: /redeem-status won't leak another wallet's redemption");
    delete process.env.ADMIN_TOKEN;
    ok((await route(fakeWorker, "POST", "/admin/redemptions", { token: "test-admin-token" })).status === 401,
      "route: admin routes fail CLOSED when ADMIN_TOKEN is unset");
  }

  console.log("\nPack battles (winner logic + route guards)");
  {
    // --- winner selection: pure, deterministic, tie-break only among the max ---
    const clear = pickBattleWinner("b_x", [
      { mint: "M1", insuredUsd: 40 },
      { mint: "M2", insuredUsd: 1700 },
      { mint: "M3", insuredUsd: 950 },
    ]);
    ok(clear.winnerSeat === 1 && !clear.tieBreak, "battle: highest insured value wins, no tie-break on a clear max");

    const tieA = pickBattleWinner("b_same", [
      { mint: "MA", insuredUsd: 100 },
      { mint: "MB", insuredUsd: 100 },
      { mint: "MC", insuredUsd: 40 },
    ]);
    const tieB = pickBattleWinner("b_same", [
      { mint: "MA", insuredUsd: 100 },
      { mint: "MB", insuredUsd: 100 },
      { mint: "MC", insuredUsd: 40 },
    ]);
    ok(tieA.winnerSeat === tieB.winnerSeat && !!tieA.tieBreak, "battle: tie-break is deterministic (same battle+mints → same winner)");
    ok(tieA.winnerSeat !== 2, "battle: tie-break can only pick among the tied max — a lower card never wins");
    // The tie-break must depend on the battle id (different battle, same cards → possibly different pick,
    // but ALWAYS still among the tied seats).
    const tieC = pickBattleWinner("b_other", [
      { mint: "MA", insuredUsd: 100 },
      { mint: "MB", insuredUsd: 100 },
      { mint: "MC", insuredUsd: 40 },
    ]);
    ok(tieC.winnerSeat === 0 || tieC.winnerSeat === 1, "battle: tie-break stays among tied seats for any battle id");

    // --- route guards: the signature IS the auth (money joins a pot) ---
    const { Wallet: BWallet } = await import("ethers");
    const player = BWallet.createRandom();
    const calls: string[] = [];
    const fakeBattleWorker = {
      createBattle: async (i: { creator: string; seatsTotal: number }) => {
        calls.push(`create:${i.seatsTotal}`);
        if (i.seatsTotal > 4) throw new Error("battles are 2 to 4 players");
        return { id: "b_test1", seatsTotal: i.seatsTotal, status: "open" };
      },
      joinBattle: async (i: { battleId: string; wallet: string }) => {
        calls.push(`join:${i.battleId}:${i.wallet.slice(0, 6)}`);
        return { seatIdx: 0, depositUsdc: "25275000", machineSlug: "pokemon_25" };
      },
      cancelBattle: (i: { wallet: string }) =>
        i.wallet === player.address ? { ok: true } : { ok: false, error: "only the creator can cancel" },
      listBattles: () => [{ id: "b_test1", status: "open", seatsClaimed: 1, seatsTotal: 2, creator: "0x00000000000000000000000000000000000c4ea7" }],
      battleView: async (id: string) => (id === "b_test1" ? { id, status: "open", seats: [] } : null),
      machineStock: async (slug: string) => ({ regular: slug !== "espider_25", turbo: true }),
    } as unknown as Worker;

    const ts = Date.now();
    ok((await route(fakeBattleWorker, "POST", "/battle/create", { creator: player.address, machineSlug: "pokemon_25", seatsTotal: 2 })).status === 401,
      "battle: unsigned create -> 401");
    const cSig = await player.signMessage(`FLETCHER: battle-create pokemon_25 x2 ts ${ts}`);
    const created = await route(fakeBattleWorker, "POST", "/battle/create", { creator: player.address, machineSlug: "pokemon_25", seatsTotal: 2, ts, sig: cSig });
    ok(created.status === 200 && (created.body as { battle: { id: string } }).battle.id === "b_test1", "battle: signed create -> 200");
    const cSig7 = await player.signMessage(`FLETCHER: battle-create pokemon_25 x7 ts ${ts}`);
    ok((await route(fakeBattleWorker, "POST", "/battle/create", { creator: player.address, machineSlug: "pokemon_25", seatsTotal: 7, ts, sig: cSig7 })).status === 409,
      "battle: seat count outside 2-4 -> 409 from the worker guard");

    const saga = `0x${"ab".repeat(32)}`;
    ok((await route(fakeBattleWorker, "POST", "/battle/join", { battleId: "b_test1", wallet: player.address, sagaId: saga })).status === 401,
      "battle: unsigned join -> 401");
    const attacker = BWallet.createRandom();
    const forged = await attacker.signMessage(`FLETCHER: battle-join b_test1 saga ${saga} ts ${ts}`);
    ok((await route(fakeBattleWorker, "POST", "/battle/join", { battleId: "b_test1", wallet: player.address, sagaId: saga, ts, sig: forged })).status === 401,
      "battle: join signed by a different wallet -> 401");
    const jSig = await player.signMessage(`FLETCHER: battle-join b_test1 saga ${saga} ts ${ts}`);
    const joined = await route(fakeBattleWorker, "POST", "/battle/join", { battleId: "b_test1", wallet: player.address, sagaId: saga, ts, sig: jSig });
    ok(joined.status === 200 && (joined.body as { depositUsdc: string }).depositUsdc === "25275000",
      "battle: signed join -> 200 with the server-priced deposit");

    const xSig = await attacker.signMessage(`FLETCHER: battle-cancel b_test1 ts ${ts}`);
    ok((await route(fakeBattleWorker, "POST", "/battle/cancel", { battleId: "b_test1", wallet: attacker.address, ts, sig: xSig })).status === 409,
      "battle: cancel by a non-creator -> 409");

    const lobbyPlain = await route(fakeBattleWorker, "GET", "/battles", undefined);
    ok(lobbyPlain.status === 200 && (lobbyPlain.body as { battles: { creator?: string }[] }).battles[0]?.creator === "0x00000000000000000000000000000000000c4ea7",
      "battle: GET /battles serves the public lobby with each row's creator");
    // an X-linked creator resolves to their @handle on the row; a hidden link never leaks it
    type XLinksArg = Parameters<typeof route>[8];
    const linkedX = { byWallet: (w: string) => (w.endsWith("c4ea7") ? { handle: "fletch_maker", hidden: false } : undefined) } as unknown as XLinksArg;
    const lobbyX = await route(fakeBattleWorker, "GET", "/battles", undefined, undefined, undefined, undefined, undefined, linkedX);
    ok((lobbyX.body as { battles: { creatorHandle?: string }[] }).battles[0]?.creatorHandle === "fletch_maker",
      "battle: X-linked creator carries @handle on the lobby row");
    const hiddenX = { byWallet: () => ({ handle: "shy", hidden: true }) } as unknown as XLinksArg;
    const lobbyH = await route(fakeBattleWorker, "GET", "/battles", undefined, undefined, undefined, undefined, undefined, hiddenX);
    ok((lobbyH.body as { battles: { creatorHandle?: string }[] }).battles[0]?.creatorHandle === undefined,
      "battle: hidden X link never exposes the handle on the lobby");
    ok((await route(fakeBattleWorker, "GET", "/battle/b_test1", undefined)).status === 200, "battle: GET /battle/:id serves the arena view");
    ok((await route(fakeBattleWorker, "GET", "/battle/b_nope", undefined)).status === 404, "battle: unknown battle -> 404");

    // TURBO: the stock probe route the creation modal drives its notice from
    const stockReg = await route(fakeBattleWorker, "GET", "/machine-stock/pokemon_25", undefined);
    ok(stockReg.status === 200 && (stockReg.body as { regular: boolean }).regular === true,
      "battle: /machine-stock reports regular stock");
    const stockTurbo = await route(fakeBattleWorker, "GET", "/machine-stock/espider_25", undefined);
    ok(stockTurbo.status === 200 && (stockTurbo.body as { regular: boolean; turbo: boolean }).regular === false && (stockTurbo.body as { turbo: boolean }).turbo === true,
      "battle: /machine-stock reports turbo-only when regular is out");
    ok((await route(fakeBattleWorker, "GET", "/machine-stock/../../etc", undefined)).status === 400,
      "battle: /machine-stock rejects a malformed slug");

    // COMMUNITY CHAT — wallet-claim posts (no signature, by product decision), public reads
    const chatCalls: { wallet: string; text: string; handle?: string }[] = [];
    const chatWorker = {
      ...fakeBattleWorker,
      chatPost: (i: { wallet: string; text: string; handle?: string }) => {
        chatCalls.push(i);
        if (!/^0x[0-9a-fA-F]{40}$/.test(i.wallet)) return { ok: false, error: "connect your wallet to chat" };
        return i.text ? { ok: true } : { ok: false, error: "empty message" };
      },
      chatList: () => [{ wallet: "0xabc", text: "gm", at: 1 }],
    } as unknown as Worker;
    ok((await route(chatWorker, "POST", "/battle-chat", { wallet: player.address, text: "gm" })).status === 200,
      "chat: connected-wallet post -> 200, no signature required");
    ok((await route(chatWorker, "POST", "/battle-chat", { wallet: "not-a-wallet", text: "gm" })).status === 400,
      "chat: malformed wallet -> 400");
    ok((await route(chatWorker, "POST", "/battle-chat", { wallet: player.address, text: "" })).status === 400,
      "chat: empty message -> 400");
    const chList = await route(chatWorker, "GET", "/battle-chat", undefined);
    ok(chList.status === 200 && (chList.body as { messages: unknown[] }).messages.length === 1, "chat: GET returns the wall");

    // PER-BATTLE CHAT — players-only rooms that close with the battle
    const bChatWorker = {
      ...chatWorker,
      battleChatPost: (i: { battleId: string; wallet: string; text: string }) =>
        i.battleId === "b_live" ? { ok: true } : { ok: false, error: "battle is over — chat closed" },
      battleChatList: (id: string) => (id === "b_live" ? [{ wallet: "0xabc", text: "gl", at: 2 }] : []),
    } as unknown as Worker;
    ok((await route(bChatWorker, "GET", "/battle-chat/b_live", undefined)).status === 200, "battle chat: GET room readable by anyone");
    ok((await route(bChatWorker, "POST", "/battle-chat/b_live", { wallet: player.address, text: "gl" })).status === 200,
      "battle chat: seated wallet posts");
    ok((await route(bChatWorker, "POST", "/battle-chat/b_done", { wallet: player.address, text: "gl" })).status === 400,
      "battle chat: closed room rejects posts");

    // HOLDERS + PROFILES — slabs only, treasury excluded upstream, hidden links unsearchable
    const wA = "0x000000000000000000000000000000000000a11c";
    const wB = "0x000000000000000000000000000000000000b0bb";
    const holdersWorker = {
      ...fakeBattleWorker,
      fletcherHoldings: async () => ({ tokens: 1_400_000, usd: 500 }),
      walletPnl: async () => ({ spentUsd: 250, realizedUsd: 120, holdingUsd: 140, netUsd: 10, packs: 5, sales: 2 }),
      holdersByOwner: async () =>
        new Map([
          [wA, [{ tokenId: "1", mint: "M1", name: "Card One PSA 10", insuredUsd: 100 }, { tokenId: "2", mint: "M2", name: "Card Two", insuredUsd: 40 }]],
          [wB, [{ tokenId: "3", mint: "M3", name: "Card Three CGC 9", insuredUsd: 900 }]],
        ]),
    } as unknown as Worker;
    const holdersX = { byWallet: (w: string) => (w === wB ? { handle: "whale_bob", hidden: false } : undefined), list: () => [{ wallet: wB, handle: "whale_bob", hidden: false }, { wallet: wA, handle: "shy_alice", hidden: true }] } as unknown as XLinksArg;
    const hl = await route(holdersWorker, "GET", "/holders", undefined, undefined, undefined, undefined, undefined, holdersX);
    const hRows = (hl.body as { holders: { wallet: string; handle?: string; slabs: number; valueUsd: number }[] }).holders;
    ok(hl.status === 200 && hRows.length === 2 && hRows[0]?.wallet === wB && hRows[0]?.valueUsd === 900 && hRows[0]?.handle === "whale_bob",
      "holders: feed sorts by slab value and carries @handles");
    ok(hRows[1]?.slabs === 2 && hRows[1]?.valueUsd === 140 && hRows[1]?.handle === undefined,
      "holders: hidden X link shows the wallet, not the handle");
    const pByWallet = await route(holdersWorker, "GET", `/profile/${wA}`, undefined, undefined, undefined, undefined, undefined, holdersX);
    ok(pByWallet.status === 200 && (pByWallet.body as { profile: { slabs: unknown[]; valueUsd: number } }).profile.slabs.length === 2,
      "profile: lookup by wallet lists the held slabs");
    const pByHandle = await route(holdersWorker, "GET", "/profile/@whale_bob", undefined, undefined, undefined, undefined, undefined, holdersX);
    ok(pByHandle.status === 200 && (pByHandle.body as { profile: { wallet: string } }).profile.wallet === wB,
      "profile: lookup by @handle resolves to the wallet");
    ok((await route(holdersWorker, "GET", "/profile/@shy_alice", undefined, undefined, undefined, undefined, undefined, holdersX)).status === 404,
      "profile: a HIDDEN X link is not findable by handle");
    const pEmpty = await route(holdersWorker, "GET", "/profile/0x000000000000000000000000000000000000dead", undefined, undefined, undefined, undefined, undefined, holdersX);
    ok(pEmpty.status === 200 && (pEmpty.body as { profile: { slabs: unknown[] } }).profile.slabs.length === 0,
      "profile: every wallet has a profile — zero slabs is a valid answer");
    const pFl = (pEmpty.body as { profile: { fletcher?: { tokens: number; usd: number } } }).profile.fletcher;
    ok(pFl?.tokens === 1_400_000 && pFl?.usd === 500,
      "profile: $FLETCHER holdings (tokens + usd) ride the profile");

    // PROFILE MEDIA — owner-signed banner/avatar; the store's URLs ride the public reads
    const pmStore = new Map<string, { banner?: string; avatar?: string }>();
    const fakeProfiles = {
      get: (w: string) => pmStore.get(w.toLowerCase()),
      set: (w: string, patch: Record<string, string>) => pmStore.set(w.toLowerCase(), { ...pmStore.get(w.toLowerCase()), ...patch }),
    } as unknown as Parameters<typeof route>[11];
    ok((await route(holdersWorker, "POST", "/profile-media", { wallet: "not-a-wallet", kind: "banner", data: "aGk=", mime: "image/png" }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, fakeProfiles)).status === 400,
      "profile media: malformed wallet is rejected (no-signature wallet-claim contract)");
    ok((await route(holdersWorker, "POST", "/profile-media", { wallet: player.address, kind: "poster", data: "aGk=", mime: "image/png" }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, fakeProfiles)).status === 400,
      "profile media: unknown kind is rejected");
    // Pinata unconfigured in tests -> a clean 400 from the pin helper, never a crash
    const pmRes = await route(holdersWorker, "POST", "/profile-media", { wallet: player.address, kind: "avatar", data: "aGk=", mime: "image/png" }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, fakeProfiles);
    ok(pmRes.status === 400 && /PINATA_JWT|image/i.test(String((pmRes.body as { error?: string }).error)),
      "profile media: upload without Pinata config fails clean (or on content), no store write");
    // stored media rides the public profile read
    pmStore.set(wA, { banner: "https://gw/ipfs/b1", avatar: "https://gw/ipfs/a1" });
    const pMedia = await route(holdersWorker, "GET", `/profile/${wA}`, undefined, undefined, undefined, undefined, undefined, holdersX, undefined, undefined, fakeProfiles);
    const pmProf = (pMedia.body as { profile: { banner?: string; avatar?: string } }).profile;
    ok(pMedia.status === 200 && pmProf.banner === "https://gw/ipfs/b1" && pmProf.avatar === "https://gw/ipfs/a1",
      "profile media: banner + avatar ride the public profile");
    const hMedia = await route(holdersWorker, "GET", "/holders", undefined, undefined, undefined, undefined, undefined, holdersX, undefined, undefined, fakeProfiles);
    ok((hMedia.body as { holders: { wallet: string; avatar?: string }[] }).holders.find((h) => h.wallet === wA)?.avatar === "https://gw/ipfs/a1",
      "profile media: custom avatar rides the holders feed");

    // PROFILE INFO — wallet-claim username + bio (NO signature, same decision as chat),
    // sanitized + capped, empty clears
    ok((await route(holdersWorker, "POST", "/profile-info", { wallet: "nope", name: "Kvothe" }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, fakeProfiles)).status === 400,
      "profile info: malformed wallet rejected (wallet-claim contract)");
    const piRes = await route(holdersWorker, "POST", "/profile-info", { wallet: player.address, name: "  Kvothe  the Slab King of the Western Reaches  ", bio: "gm" }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, fakeProfiles);
    const piBody = piRes.body as { name?: string; bio?: string };
    ok(piRes.status === 200 && piBody.name === "Kvothe the Slab King of " && piBody.bio === "gm",
      "profile info: name sanitized (control chars out) + capped at 24, bio stored");
    const piProf = await route(holdersWorker, "GET", `/profile/${player.address}`, undefined, undefined, undefined, undefined, undefined, holdersX, undefined, undefined, fakeProfiles);
    ok(!!(piProf.body as { profile: { name?: string } }).profile.name?.startsWith("Kvothe"),
      "profile info: name + bio ride the public profile");
  }

  console.log("\nGiveaway pass rarities (rarity-weighted draw)");
  {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const os = require("node:os") as typeof import("node:os");
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const nfs = require("node:fs") as typeof import("node:fs");
    const { loadPassRarities, PASS_TOTAL, computeDraw, walkTicketWinner, foldWeightedHolders, passInstances, snapshotFilePayload, giveawayEngine } = await import("./giveaway");
    const { keccak256, toUtf8Bytes, Wallet: GWallet } = await import("ethers");
    const dir = nfs.mkdtempSync(`${os.tmpdir()}/fletcher-rarities-`);
    const throws = (fn: () => unknown): boolean => { try { fn(); return false; } catch { return true; } };

    // --- manifest validation (SYNTHETIC fixture — never the real secret manifest) ---
    const byId = [...(Array(1555).fill("common") as string[]), ...(Array(500).fill("uncommon") as string[]), ...(Array(167).fill("mythic") as string[])];
    const salt = "0x" + "ab".repeat(32);
    const tiers = { common: { tickets: 1, count: 1555 }, uncommon: { tickets: 2, count: 500 }, mythic: { tickets: 3, count: 167 } };
    const manifest = (over: Record<string, unknown> = {}) => ({ version: 1, collection: "fletcher-pass", total: 2222, salt, tiers, byId, ...over });
    const writeM = (name: string, m: unknown): string => { const p = `${dir}/${name}`; nfs.writeFileSync(p, JSON.stringify(m)); return p; };

    const valid = loadPassRarities(writeM("valid.json", manifest()));
    ok(valid.provenanceHash === keccak256(toUtf8Bytes(`${salt}|${byId.join(",")}`)),
      "rarities: provenance hash = keccak256(salt|byId), recomputed at load");
    ok(valid.ticketsById.length === PASS_TOTAL && valid.ticketsById[0] === 1 && valid.ticketsById[1555] === 2 && valid.ticketsById[2055] === 3,
      "rarities: ticketsById derives per-id tickets from tiers (token id i+1 -> byId[i])");
    ok(throws(() => loadPassRarities(writeM("count.json", manifest({ tiers: { ...tiers, common: { tickets: 1, count: 1554 } } })))),
      "rarities: tier count that mismatches byId is rejected");
    ok(throws(() => loadPassRarities(writeM("len.json", manifest({ byId: byId.slice(0, 2221) })))),
      "rarities: byId length != 2222 is rejected");
    ok(throws(() => loadPassRarities(writeM("tier.json", manifest({ byId: ["legendary", ...byId.slice(1)] })))),
      "rarities: unknown tier in byId is rejected");
    ok(throws(() => loadPassRarities(writeM("salt.json", manifest({ salt: "0x1234" })))),
      "rarities: malformed salt is rejected");
    ok(throws(() => loadPassRarities(`${dir}/missing.json`)),
      "rarities: unreadable manifest THROWS — never a silent fall-back to flat");
    const tampered = loadPassRarities(writeM("tampered.json", manifest({ salt: "0x" + "cd".repeat(32) })));
    ok(tampered.provenanceHash !== valid.provenanceHash,
      "rarities: a tampered salt shifts the provenance hash off the public commitment (verifier catches it)");
    ok(throws(() => loadPassRarities(writeM("pin-bad.json", manifest()), tampered.provenanceHash)),
      "rarities: provenance PIN — a valid-shaped manifest that recomputes off the pinned hash is rejected (swap/stale defense)");
    ok(loadPassRarities(writeM("pin-ok.json", manifest()), valid.provenanceHash).provenanceHash === valid.provenanceHash,
      "rarities: provenance PIN — the committed manifest loads when it recomputes to the pin");

    // --- weighted math: A holds 3 tickets, B 1, C 2 => 6-ticket pool, exact cumulative boundaries ---
    type H = `0x${string}`;
    const A = ("0x" + "aa".repeat(20)) as H;
    const B = ("0x" + "bb".repeat(20)) as H;
    const C = ("0x" + "cc".repeat(20)) as H;
    const holders = [
      { addr: C, bal: 2n, ids: [2, 3] },
      { addr: A, bal: 3n, ids: [2056] },
      { addr: B, bal: 1n, ids: [1] },
    ];
    const sorted = holders.slice().sort((x, y) => (x.addr.toLowerCase() < y.addr.toLowerCase() ? -1 : 1));
    const want = [A, A, A, B, C, C];
    ok(want.every((w, i) => walkTicketWinner(sorted, i).addr === w),
      "weighted walk: winnerIndex 0..5 resolves each ticket to its holder (A|A|A|B|C|C, address-sorted)");
    const blockHash = "0x" + "12".repeat(32);
    const d = computeDraw(holders, 7, blockHash, "pass-weighted");
    ok(Number(d.totalTickets) === 6 && d.winner.addr === walkTicketWinner(d.sorted, d.winnerIndex).addr,
      "weighted draw: eligible = TOTAL TICKETS (not holders), winner = the published walk");
    const d2 = computeDraw(holders, 7, blockHash, "pass-weighted");
    ok(d2.snapshotHash === d.snapshotHash && d2.winnerIndex === d.winnerIndex && d2.winner.addr === d.winner.addr,
      "weighted draw: deterministic — same snapshot + block + round => same winner");

    // --- the winning PAL: per-id attribution walks the same canonical order as the draw ---
    // A(0xaa) holds mythic 2056 (3 tickets) -> ticket indexes 0..2; B(0xbb) holds common 1
    // (index 3); C(0xcc) holds commons 2,3 (indexes 4,5).
    const { winningPalId } = await import("./giveaway");
    const wantPal = [2056, 2056, 2056, 1, 2, 3];
    ok(wantPal.every((p, i) => winningPalId(sorted, i, valid.ticketsById) === p),
      "winning PAL: every ticket index resolves to the exact Pal that holds it (per-id canonical walk)");
    ok(winningPalId([{ bal: 2n }], 0, valid.ticketsById) === undefined,
      "winning PAL: holders without ids (flat/token modes) resolve to undefined, never a guess");

    // --- the tweet composite URL carries the winner's Pal ---
    const { cardImageUrl } = await import("./xbot");
    const palUrl = new URL(cardImageUrl("https://fletcher.cards", { name: "Test Slab" }, {}, {
      mirrorTokenId: "9",
      pal: { id: 42, img: "https://gw/ipfs/x/shadow/uncommon-009.jpg", type: "Shadow", tickets: 2 },
    }));
    ok(palUrl.searchParams.get("pal") === "42" && palUrl.searchParams.get("palimg")!.endsWith("uncommon-009.jpg")
      && palUrl.searchParams.get("paltype") === "Shadow" && palUrl.searchParams.get("palmult") === "2",
      "tweet composite: pal id, art, type and multiplier ride the card-image URL");
    ok(!new URL(cardImageUrl("https://fletcher.cards", {}, {})).searchParams.has("pal"),
      "tweet composite: non-giveaway tweets carry no pal params");

    // --- redo, not re-roll: a published round file replays through computeDraw to the SAME winner ---
    // (this is the crash-retry path in verifiableDraw — the published holders + block hash must
    // reproduce byte-identically, or a pre-commit crash would let the retry re-roll the winner)
    const payload = JSON.parse(JSON.stringify(snapshotFilePayload(
      "test floor",
      { round: 7, blockNumber: 1, blockHash, snapshotHash: d.snapshotHash, eligible: Number(d.totalTickets), winnerIndex: d.winnerIndex, mode: "pass-weighted" },
      d.sorted,
      valid.provenanceHash,
    ))) as { blockHash: string; mode: "pass-weighted"; snapshotHash: string; holders: { addr: H; bal: string; ids?: number[] }[] };
    const redo = computeDraw(
      payload.holders.map((h) => ({ addr: h.addr, bal: BigInt(h.bal), ...(h.ids ? { ids: h.ids } : {}) })),
      7,
      payload.blockHash,
      payload.mode,
    );
    ok(redo.snapshotHash === payload.snapshotHash && redo.winner.addr === d.winner.addr && redo.winnerIndex === d.winnerIndex,
      "redo-not-reroll: the published round payload replays to the identical snapshotHash + winner");

    // --- fold: instances -> holder tickets, fail-closed exclusions ---
    const CONTRACT = ("0x" + "dd".repeat(20)) as H;
    const TREASURY = ("0x" + "ee".repeat(20)) as H;
    const folded = foldWeightedHolders(
      [
        { id: 2056, owner: A, isContract: false }, // mythic -> 3 tickets
        { id: 1, owner: B, isContract: false }, // common -> 1
        { id: 3, owner: C, isContract: false }, // common
        { id: 2, owner: C, isContract: false }, // common (out of order on purpose)
        { id: 4, owner: CONTRACT, isContract: true }, // contract: excluded, NOT "missing"
        { id: 5, owner: TREASURY, isContract: false }, // exclusion set: excluded
      ],
      valid,
      new Set([TREASURY.toLowerCase()]),
    );
    const byAddr = new Map(folded.map((h) => [h.addr, h]));
    ok(folded.length === 3 && byAddr.get(A)?.bal === 3n && byAddr.get(B)?.bal === 1n && byAddr.get(C)?.bal === 2n,
      "fold: tickets = sum of tier tickets over owned ids; contracts + exclusion set never enter");
    ok(JSON.stringify(byAddr.get(C)?.ids) === JSON.stringify([2, 3]),
      "fold: holders carry their owned ids (sorted) for the published snapshot");
    const instMiss: { id: number; owner: string | null; isContract: boolean | null }[] =
      Array.from({ length: 59 }, (_, i) => ({ id: i + 1, owner: A, isContract: false }));
    instMiss.push({ id: 60, owner: null, isContract: null });
    let missLog = "";
    const foldedMiss = foldWeightedHolders(instMiss, valid, new Set(), (m) => { missLog += m; });
    ok(foldedMiss.length === 1 && foldedMiss[0]?.bal === 59n && /MISSING/.test(missLog),
      "fold: a missing-owner instance is EXCLUDED but counted + loudly logged; the draw proceeds under 5%");
    const instBad: { id: number; owner: string | null; isContract: boolean | null }[] =
      Array.from({ length: 9 }, (_, i) => ({ id: i + 1, owner: A, isContract: false }));
    instBad.push({ id: 10, owner: null, isContract: null });
    ok(throws(() => foldWeightedHolders(instBad, valid, new Set())),
      "fold: >5% missing-data instances = degraded API, snapshot refused (no draw)");
    ok(throws(() => foldWeightedHolders([{ id: 2223, owner: A, isContract: false }], valid, new Set())),
      "fold: a token id outside the manifest's 1..2222 = manifest/collection mismatch, refused");

    // --- instances pager: complete-or-abort, the sacred no-partial-draws rule ---
    let pageN = 0;
    const endlessFetch = (async () => {
      pageN++;
      const base = pageN * 2;
      return {
        ok: true, status: 200,
        json: async () => ({
          items: [
            { id: String(base), owner: { hash: A, is_contract: false } },
            { id: String(base + 1), owner: { hash: A, is_contract: false } },
          ],
          next_page_params: { unique_token: base },
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;
    let partialThrew = false;
    try { await passInstances("https://bs.invalid/instances", { fetchImpl: endlessFetch }); } catch { partialThrew = true; }
    ok(partialThrew && pageN === 60,
      "instances pager: page budget exhausted with next_page_params remaining => ABORT (no partial draws)");
    let dupN = 0;
    const dupFetch = (async () => {
      dupN++;
      return {
        ok: true, status: 200,
        json: async () => (dupN === 1
          ? { items: [{ id: "1", owner: { hash: A, is_contract: false } }, { id: "2", owner: { hash: A, is_contract: false } }], next_page_params: { unique_token: 2 } }
          : { items: [{ id: "2", owner: { hash: B, is_contract: false } }] }),
      } as unknown as Response;
    }) as unknown as typeof fetch;
    let dupThrew = false;
    try { await passInstances("https://bs.invalid/instances", { fetchImpl: dupFetch }); } catch { dupThrew = true; }
    ok(dupThrew, "instances pager: duplicate token id across pages = pagination glitch, snapshot ABORTED");
    let hpN = 0;
    const happyFetch = (async () => {
      hpN++;
      return {
        ok: true, status: 200,
        json: async () => (hpN === 1
          ? { items: [{ id: "1", owner: { hash: A, is_contract: false } }, { id: "2", owner: {} }], next_page_params: { unique_token: 2 } }
          : { items: [{ id: "3", owner: { hash: C } }] }),
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const inst = await passInstances("https://bs.invalid/instances", { fetchImpl: happyFetch });
    ok(inst.length === 3 && inst[0]?.owner === A && inst[1]?.owner === null && inst[2]?.owner === C && inst[2]?.isContract === null,
      "instances pager: full scan maps id/owner/is_contract; missing fields stay null (fail-closed, never guessed)");

    // --- engine boot: mode selection, the no-leak guarantee, misconfig fail-loud ---
    const mkCfg = (over: Record<string, unknown> = {}) => ({
      worker: {} as never,
      giveawaySigner: new GWallet("0x" + "11".repeat(32)),
      intakeAddress: "0x" + "01".repeat(20),
      usdcAddress: "0x" + "02".repeat(20),
      vaultRecipient: "V",
      fletcherToken: "0x" + "03".repeat(20),
      machineSlug: "pokemon_25",
      minUsd: 50,
      dexChain: "robinhood",
      intervalMs: 3_600_000,
      maxPerDay: 24,
      ccGachaUrl: "https://cc.invalid",
      holdersApi: "https://bs.invalid/holders",
      explorerTxBase: "https://bs.invalid/tx/",
      x: {} as never,
      links: { byWallet: () => undefined } as never,
      siteUrl: "https://fletcher.cards",
      dataDir: nfs.mkdtempSync(`${os.tmpdir()}/fletcher-gw-`),
      exclude: new Set<string>(),
      log: () => { /* keep the harness output clean */ },
      ...over,
    }) as unknown as Parameters<typeof giveawayEngine>[0];
    const passAddr = "0x" + "0f".repeat(20);
    const flatSt = giveawayEngine(mkCfg({ passAddr })).status();
    ok(flatSt.eligibility === "pass" && !("raritiesHash" in flatSt),
      "NO-LEAK: rarities unset => flat \"pass\" mode, status carries no raritiesHash (pre-reveal state)");
    const wSt = giveawayEngine(mkCfg({ passAddr, rarities: valid, instancesApi: "https://bs.invalid/instances" })).status();
    ok(wSt.eligibility === "pass-weighted" && wSt.raritiesHash === valid.provenanceHash,
      "weighted: status() reports pass-weighted + the provenance commitment");
    ok(throws(() => giveawayEngine(mkCfg({ rarities: valid }))),
      "misconfig: rarities without passAddr => boot THROWS (fail loud, never silently flat)");

    // --- published snapshot file: weighted rounds carry the verification extras, flat rounds carry NONE ---
    const proofPass = { round: 1, blockNumber: 9, blockHash, snapshotHash: d.snapshotHash, eligible: 6, winnerIndex: 0, mode: "pass" as const };
    const flatPayload = snapshotFilePayload("1 Fletcher Pass (1 pass = 1 ticket)", proofPass, sorted);
    ok(!("raritiesHash" in flatPayload) && (flatPayload.holders as { ids?: number[] }[]).every((h) => !("ids" in h)),
      "NO-LEAK: a flat pass snapshot publishes neither raritiesHash nor per-holder ids");
    const wPayload = snapshotFilePayload("1 Fletcher Pass (rarity-weighted tickets)", { ...proofPass, mode: "pass-weighted" }, sorted, valid.provenanceHash);
    ok(wPayload.raritiesHash === valid.provenanceHash && wPayload.mode === "pass-weighted"
      && (wPayload.holders as { ids?: number[] }[]).every((h) => Array.isArray(h.ids)),
      "weighted snapshot: raritiesHash + each holder's owned ids ride the file — the draw is recomputable end to end");
  }

  console.log("\nPack margin (treasury fee on gacha packs)");
  {
    const { packMarginUsd, packMarginBase } = await import("./margin");
    const { enforcePackMargin } = await import("./server");
    ok(packMarginUsd("pokemon_25") === 2 && packMarginUsd("pokemon_50") === 5 && packMarginUsd("echarizard_250") === 5,
      "margin table: $2 starter, $5 elite and everything else");
    ok(packMarginBase("pokemon_25") === 2_000_000n && packMarginBase("water_100") === 5_000_000n,
      "margin in USDG base units: 6-dec, bigint, no float");

    const prevEnforce = process.env.RIP_MARGIN_ENFORCE;
    process.env.RIP_MARGIN_ENFORCE = "1";
    ok(enforcePackMargin("pokemon_25", "27000000", "25000000", false) === null,
      "enforce: raw cost + full margin passes");
    ok(enforcePackMargin("pokemon_25", "26999999", "25000000", false) !== null,
      "enforce: one micro-unit short of the margin is rejected");
    ok(enforcePackMargin("water_100", "100000000", "100000000", false) !== null,
      "enforce: margin-free pack purchase through the external door is rejected");
    ok(enforcePackMargin("", "1000000", "1000000", false) === null && enforcePackMargin("pokemon_25", "1", "1", true) === null,
      "enforce: no machineSlug (buys) and listing purchases are exempt");
    ok(enforcePackMargin("pokemon_25", "not-a-number", "25000000", false) !== null,
      "enforce: malformed amounts are their own rejection, never a throw");
    delete process.env.RIP_MARGIN_ENFORCE;
    ok(enforcePackMargin("pokemon_25", "25000000", "25000000", false) === null,
      "enforce: OFF by default — the env gate lets the frontend deploy first");
    if (prevEnforce !== undefined) process.env.RIP_MARGIN_ENFORCE = prevEnforce;
  }

  console.log("\n$FLETCHER pay lane (route-bound swap-proof margin waiver)");
  {
    const lane = await import("./fletcher-lane");
    const T = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
    const USER = "0x" + "ab".repeat(20);
    const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
    const FL = lane.FLETCHER_TOKEN_DEFAULT;
    const VIRT = lane.VIRTUAL_TOKEN;
    const FV = lane.FLETCHER_VIRTUAL_PAIR; //  FLETCHER/VIRTUAL pair
    const VU = lane.VIRTUAL_USDG_PAIR; //     VIRTUAL/USDG pair
    const pad = (a: string) => "0x" + "0".repeat(24) + a.slice(2).toLowerCase();
    const xfer = (token: string, from: string, to: string, v: bigint) => ({ address: token, topics: [T, pad(from), pad(to)], data: "0x" + v.toString(16) });
    const now = Date.now();
    const rcpt = (logs: ReturnType<typeof xfer>[], over: Partial<import("./fletcher-lane").SwapProofReceipt> = {}) => ({
      status: 1, from: USER, logs, blockTimestampMs: now - 60_000, ...over,
    });
    const opts = { user: USER, usdg: USDG, fletcher: FL, minUsdgOut: 25_275_000n, now };
    // A genuine contiguous 2-hop exact-out: user->FLETCHER->FV, FV->VIRTUAL->VU, VU->USDG->user.
    const honest = [
      xfer(FL, USER, FV, 110_000n * 10n ** 18n), // FLETCHER sold into the FLETCHER pool
      xfer(VIRT, FV, VU, 34n * 10n ** 18n), //     intermediate VIRTUAL flows pool->pool
      xfer(USDG, VU, USER, 25_275_000n), //        USDG out of the USDG pool to the user
    ];
    ok(lane.checkSwapProof(rcpt(honest), opts) === null, "swap proof: a genuine routed FLETCHER sale covering the deposit passes");
    ok(lane.checkSwapProof(rcpt(honest), { ...opts, minUsdgOut: 25_275_001n }) !== null,
      "swap proof: one micro-USDG short of the deposit is rejected");
    ok(lane.checkSwapProof(rcpt(honest, { from: "0x" + "cd".repeat(20) }), opts) !== null,
      "swap proof: someone else's swap tx never earns YOUR discount");
    ok(lane.checkSwapProof(rcpt(honest, { status: 0 }), opts) !== null, "swap proof: a reverted swap is rejected");
    ok(lane.checkSwapProof(rcpt(honest, { blockTimestampMs: now - 16 * 60_000 }), opts) !== null,
      "swap proof: a stale swap (>15 min) is rejected");
    // THE BYPASS THE AUDIT FOUND: shed 1 wei FLETCHER, fund the USDG leg from FOREIGN VIRTUAL.
    const bypass = [
      xfer(FL, USER, FV, 1n), //                        dust FLETCHER into the FLETCHER pool
      xfer(VIRT, USER, VU, 40n * 10n ** 18n), //        user's OWN VIRTUAL funds the USDG pool
      xfer(USDG, VU, USER, 25_275_000n), //             full deposit-worth USDG out
    ];
    ok(lane.checkSwapProof(rcpt(bypass), opts) !== null,
      "swap proof BYPASS BLOCKED: funding the USDG leg with foreign VIRTUAL is rejected (route not bound to the FLETCHER sale)");
    ok(lane.checkSwapProof(rcpt([xfer(USDG, VU, USER, 25_275_000n)]), opts) !== null,
      "swap proof: USDG arriving with NO FLETCHER sold is rejected");
    ok(lane.checkSwapProof(rcpt([xfer(FL, USER, FV, 110_000n * 10n ** 18n), xfer(VIRT, FV, VU, 34n * 10n ** 18n), xfer(USDG, VU, USER, 25_275_000n), xfer(VIRT, USER, VU, 1n)]), opts) !== null,
      "swap proof: even ONE wei of foreign VIRTUAL into the USDG pool breaks the binding");
    // Single-use registry: one swap funds one rip, same-saga re-claim (re-delivered deposit) is idempotent.
    lane.__resetSwapRegistryForTest();
    const tx = "0x" + "77".repeat(32);
    ok(lane.markSwapUsed(tx, "0xsagaA") && lane.markSwapUsed(tx, "0xsagaA") && !lane.markSwapUsed(tx, "0xsagaB"),
      "swap registry: first claim + same-saga re-claim pass, a second saga is refused");
    ok(lane.swapOwner(tx) === "0xsagaA" && lane.swapOwner("0x" + "00".repeat(32)) === undefined,
      "swap registry: swapOwner reports the claiming saga (for the POST-time fast reject)");
    ok(lane.fletcherLaneOn() === false, "lane is OFF by default — unset env means fully dark");
  }

  console.log("\nX bot gift-by-tweet parsing");
  {
    const { parseGiftTarget } = await import("./xbot");
    const BOT = "Fletcher_cards";
    const g = (t: string) => parseGiftTarget(t, BOT);
    ok(g("@Fletcher_cards send a gift $25 gacha rip to @MEADGod").recipient === "MEADGod",
      "gift: 'send a gift ... to @MEADGod' targets the recipient, not the bot");
    ok(g("@Fletcher_cards gift a $50 pack to @friend").isGift && g("@Fletcher_cards gift a $50 pack to @friend").recipient === "friend",
      "gift: 'gift ... to @friend' is a gift to @friend");
    ok(!g("@Fletcher_cards open a $25 gacha").isGift,
      "gift: a plain rip ('open a $25 gacha') is NOT a gift");
    ok(g("@Fletcher_cards gift a $25 pack").isGift && g("@Fletcher_cards gift a $25 pack").recipient === null,
      "gift: 'gift' with no @recipient is a gift intent but has no target (sender gets nudged)");
    ok(g("@fletcher_cards gift a pack to @Fletcher_Cards").recipient === null,
      "gift: the bot's own handle (any case) is never the recipient");
    ok(g("@Fletcher_cards gift a starter pack to @cool_user_1").recipient === "cool_user_1",
      "gift: underscores/digits in a handle are captured");
  }

  console.log("\nTweet image origin fallback (domain-outage resilience)");
  {
    const { imageFetchCandidates } = await import("./xbot");
    const FB = "https://fletcher.onrender.com";
    // A custom-domain image URL keeps the SAME path+query on the fallback origin, primary first — so a
    // dead fletcher.cards DNS can't strip the image off a tweet (the 2026-08-29 slab-draw bug).
    const c = imageFetchCandidates("https://fletcher.cards/api/x/card-image?name=Test&palmult=46", FB);
    ok(c.length === 2 && c[0] === "https://fletcher.cards/api/x/card-image?name=Test&palmult=46",
      "image fallback: primary custom-domain URL is tried first");
    ok(c[1] === "https://fletcher.onrender.com/api/x/card-image?name=Test&palmult=46",
      "image fallback: onrender origin appended with the identical path + query");
    // A URL already on the fallback host is NOT duplicated (dedup by host).
    const same = imageFetchCandidates("https://fletcher.onrender.com/api/x/card-image?name=X", FB);
    ok(same.length === 1, "image fallback: a URL already on the fallback origin is not duplicated");
    // A non-absolute URL can't be host-swapped — return it unchanged, never throw.
    ok(imageFetchCandidates("/api/x/card-image?name=X", FB).length === 1,
      "image fallback: a relative URL is returned as-is (no throw)");
  }

  console.log("\nTweet fitter never chops a URL (the 422 slab-draw link bug)");
  {
    const { fitTweetText } = await import("./xbot");
    const txUrl = `https://robinhoodchain.blockscout.com/tx/0x${"a".repeat(64)}`;
    // An over-length tweet with the explorer URL in the MIDDLE must keep that URL byte-for-byte —
    // the old raw slice(0,277) cut the 66-char hash to 44 and 422'd the link.
    const long =
      `SLAB DRAW WINNER 🏆\n\nThe owner of Pal #76 won this draw — congratulations 0xafe1…2b8f!\n\n` +
      `Prize: 2026 #22 Mega Greninja ex CGC 10 (market ~$18), ripped free (46 tickets in the drum).` +
      `\n\nOn-chain: ${txUrl}\n\nNext drop in 2h. To enter the hourly SLAB DRAW, mint your Pal now:\nfletcher.cards/mint`;
    const fitted = fitTweetText(long);
    ok(fitted.includes(txUrl), "over-length tweet keeps the FULL blockscout URL (never a partial hash)");
    const xLen = fitted.replace(/https?:\/\/\S+/g, "x".repeat(23)).length;
    ok(xLen <= 280, "fitted tweet is within X's 280 limit");
    ok(!/https?:\/\/[^\s]*…/.test(fitted), "no truncation ellipsis is ever glued onto a URL");
    // A short tweet is returned untouched.
    ok(fitTweetText("gm") === "gm", "short tweet passes through unchanged");
    // The real shortened slab-draw copy fits WITH the URL whole (no truncation at all).
    const real =
      `SLAB DRAW WINNER 🏆\n\nPal #76 won — congrats 0xafe1…2b8f!\n\n` +
      `Prize: 2026 #22 Mega Greninja ex CGC 10 (market ~$18), ripped free (46 tickets in the drum).` +
      `\n\nOn-chain: ${txUrl}\n\nNext SLAB DRAW in 2h. Mint your Pal: fletcher.cards/mint`;
    ok(fitTweetText(real) === real && real.replace(/https?:\/\/\S+/g, "x".repeat(23)).length <= 280,
      "shortened slab-draw copy fits under 280 untouched, URL intact");
  }

  console.log("\nPals art gate (reveal-on-mint)");
  {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const os = require("node:os") as typeof import("node:os");
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const nfs = require("node:fs") as typeof import("node:fs");
    const { loadPalsArt, palsArtEngine, PALS_TOTAL } = await import("./pals-art");
    const dir = nfs.mkdtempSync(`${os.tmpdir()}/fletcher-palsart-`);
    const throws = (fn: () => unknown): boolean => { try { fn(); return false; } catch { return true; } };

    const byId: Record<string, { img: string; rarity: string; tickets: number; type: string }> = {};
    for (let i = 1; i <= PALS_TOTAL; i++) byId[String(i)] = { img: `fire/common-${i}.jpg`, rarity: "Common", tickets: 1, type: "Fire" };
    const fileOf = (over: Record<string, unknown> = {}): string => {
      const p = `${dir}/f${Math.floor(Math.random() * 1e9)}.json`;
      nfs.writeFileSync(p, JSON.stringify({ imagesBase: "ipfs://cid/", byId, ...over }));
      return p;
    };
    const good = loadPalsArt(fileOf());
    ok(Object.keys(good.byId).length === PALS_TOTAL, "pals art: a complete assignment file loads");
    ok(throws(() => loadPalsArt(fileOf({ imagesBase: "ipfs://cid" }))), "pals art: imagesBase without trailing slash is rejected");
    ok(throws(() => loadPalsArt(fileOf({ byId: { ...byId, "2222": undefined } }))), "pals art: a missing id is rejected");

    // The GATE: only ids <= live totalSupply come back — unminted stay sealed.
    const eng = palsArtEngine({ file: good, passAddr: "0x" + "11".repeat(20), provider: null as never, log: () => {}, readSupply: async () => 10n });
    const res = await eng.artFor([1, 5, 10, 11, 2222, 999999, -3, 2.5 as unknown as number]);
    ok(res.supply === 10 && !!res.arts["1"] && !!res.arts["10"] && !("11" in res.arts) && !("2222" in res.arts),
      "pals art GATE: ids above totalSupply are omitted — unminted Pals stay sealed");
    ok(!("999999" in res.arts) && Object.keys(res.arts).length === 3 && res.arts["5"]!.image === "ipfs://cid/fire/common-5.jpg",
      "pals art: junk ids are dropped and image = imagesBase + assignment");

    // FAIL CLOSED: a supply read that errors serves the last known supply (0 at boot => nothing).
    const dead = palsArtEngine({ file: good, passAddr: "0x" + "11".repeat(20), provider: null as never, log: () => {}, readSupply: async () => { throw new Error("rpc down"); } });
    const deadRes = await dead.artFor([1, 2, 3]);
    ok(deadRes.supply === 0 && Object.keys(deadRes.arts).length === 0,
      "pals art FAIL-CLOSED: an unreadable supply serves nothing, never everything");
  }

  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
