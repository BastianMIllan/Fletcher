// ACP RIP FULFILLMENT — turns an Agent Commerce Protocol (Virtuals) job into a real pack rip.
//
// Flow: an ACP buyer agent pays USDG on Robinhood Chain (escrowed by the ACP Job contract). The ACP
// seller service (a separate ESM process running acp-node-v2) sees `job.funded` and calls the worker's
// gated POST /acp/fulfill, which runs startFulfill() here; it then polls GET /acp/status/<jobId>
// (statusFulfill) until the rip is terminal, and submits the graded card + mirror as the ACP
// deliverable (or rejects, which makes ACP auto-refund the buyer).
//
// Reuses the giveaway's proven rails verbatim (src/giveaway.ts): front the pack cost from a separate,
// budget-isolated ACP provider wallet (its USDG balance is the spend cap); startRip with
// user.base = the BUYER's wallet (the graded-card mirror mints to THEM) and giftPayer = the provider
// wallet (so any pre-purchase refund comes back to US, never the buyer — the buyer is made whole via
// the ACP escrow refund instead). The provider wallet is reimbursed when ACP releases the escrow.
//
// sagaId is DERIVED from the ACP jobId (keccak256("acp:"+jobId)) so the whole thing is idempotent: a
// retried fulfill reuses the same saga, and Intake.deposit reverts "saga used" on a double-deposit.
//
// SAFETY: gated by ACP_ENABLED. Provider wallet is budget-isolated. A failed rip returns ok:false and
// submits no deliverable (ACP refunds the buyer); the fronted USDG returns to the provider wallet.

import { Contract, Wallet, keccak256, toUtf8Bytes, type Signer } from "ethers";
import type { Worker } from "./worker";

type Hex = `0x${string}`;

const USDG_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
];
const INTAKE_DEPOSIT_ABI = [
  "function deposit(bytes32 sagaId, uint256 amount)",
  "function payer(bytes32) view returns (address)", // non-zero => this saga's deposit already landed
];
const ZERO = "0x0000000000000000000000000000000000000000";

// MUST match giveaway.ts / xbot.ts and QUIVER/lib/rip-live.ts — covers the Across relayer fee so
// enough USDG lands on Solana to actually buy the pack.
const bridgeFeeBuffer = (ccBase: bigint): bigint => 250_000n + ccBase / 1000n;

/** Deterministic saga id for an ACP job — idempotent funding across retries. */
export const sagaIdForJob = (jobId: string): Hex => keccak256(toUtf8Bytes(`acp:${jobId}`)) as Hex;

export type AcpFulfillResult = {
  ok: boolean; // true only when a card was delivered (or a turbo Common cash-out) — safe to submit
  terminal: boolean; // the rip has reached a final state (submit or reject now)
  state: string;
  sagaId: string;
  card?: { mint: string; name: string; image?: string; back?: string; rarity: string; insuredUsd: number };
  mirror?: { tokenId: string; txHash: string }; // txHash = the Robinhood mirror-mint tx
  autoSoldUsd?: number; // set instead of card/mirror if turbo hit a Common — buyer got USDG cash
  error?: string;
};

export type AcpRipConfig = {
  worker: Worker;
  providerSigner: Wallet; // separate, budget-isolated ACP provider wallet (fronts the rips)
  /** Nonce-managed signer for SENDING txs (approve/deposit). When the provider wallet IS the
   *  treasury EOA this MUST be the treasury's own SelfHealingNonceManager instance — two
   *  independent signers over one account collide on nonces and strand deposits (the treasury
   *  side heals, the plain-Wallet side throws). Defaults to providerSigner (tests/legacy). */
  sendSigner?: Signer;
  intakeAddress: string; // env INTAKE_ADDR
  usdcAddress: string; // env USDC (== USDG on Robinhood Chain)
  vaultRecipient: string; // env VAULT_ADDRESS (Solana CC vault / altRecipient)
  ccGachaUrl: string; // https://gacha.collectorcrypt.com
  ccMarketUrl?: string; // CC marketplace API host — default https://api.collectorcrypt.com
  log: (m: string) => void;
};

// ---- MARKET BUY (dynamic ACP offering: "buy a listed graded card") ----
// The buyer names a specific card (Solana mint) + their max price; the seller quotes the LIVE
// ask via quoteMarketBuy, funds the job (fund-transfer = no float), then startMarketBuy buys
// THAT card. Two fulfillment paths, resolved by where the listing lives:
//   member — a FLETCHER member's resale (worker.memberListings): reuses the site's member-buy
//            saga verbatim (cancel CC listing -> transfer mirror -> pay seller). Settles on
//            Robinhood only; deposit = EXACT ask (nothing bridges).
//   cc     — any card on CC's public marketplace: reuses the rip saga with ctx.listing set,
//            which swaps BUY_GACHA for BUY_LISTING and keeps the identical
//            deposit->bridge->buy->mirror->refund tail. Deposit = ask + bridge buffer.
export type AcpMarketQuote = {
  available: boolean;
  priceUsd?: number; // the LIVE ask — what the seller must quote the buyer
  source?: "member" | "cc";
  name?: string;
  image?: string;
  // member path (public data — /member-listings serves the same fields):
  sellerBase?: string; // the member owed the proceeds
  mirrorTokenId?: string;
  // cc path:
  sellerWallet?: string; // Solana owner wallet (passed through to /marketplace/buy)
  insuredUsd?: number;
  error?: string;
};

export function acpRip(cfg: AcpRipConfig): {
  startFulfill: (input: { jobId: string; recipient: Hex; machineSlug: string; turbo?: boolean; refundTo?: Hex; maxDepositMicro?: bigint }) => Promise<{ sagaId: Hex; started: boolean; error?: string }>;
  statusFulfill: (jobId: string) => Promise<AcpFulfillResult>;
  packPriceUsd: (machineSlug: string) => Promise<number>;
  costToFrontUsdc: (machineSlug: string) => Promise<bigint>;
  quoteMarketBuy: (cardMint: string) => Promise<AcpMarketQuote>;
  startMarketBuy: (input: { jobId: string; recipient: Hex; cardMint: string; maxPriceUsd: number; refundTo?: Hex; maxDepositMicro?: bigint }) => Promise<{ sagaId: Hex; started: boolean; priceUsd?: number; error?: string }>;
} {
  // Contracts bound to the NONCE-MANAGED send signer (see AcpRipConfig.sendSigner): concurrent
  // deposits (50 simultaneous jobs) and treasury-shared-EOA deployments get sequential, healing
  // nonces instead of collisions that strand a funded buyer's deposit.
  const send = cfg.sendSigner ?? cfg.providerSigner;
  const usdg = new Contract(cfg.usdcAddress, USDG_ABI, send);
  const intake = new Contract(cfg.intakeAddress, INTAKE_DEPOSIT_ABI, send);
  const ccMarketUrl = cfg.ccMarketUrl ?? process.env.CC_MARKET_URL ?? "https://api.collectorcrypt.com";

  async function packPriceUsd(machineSlug: string): Promise<number> {
    try {
      const r = await fetch(`${cfg.ccGachaUrl}/api/machines`, { headers: { accept: "application/json" } });
      const rows = ((await r.json()) as { machines?: { code: string; price: number }[] }).machines ?? [];
      const m = rows.find((x) => String(x.code) === machineSlug);
      if (m && Number(m.price) > 0) return Number(m.price);
    } catch {
      /* fall through to the tier default parsed from the slug (pokemon_25 -> 25) */
    }
    const n = Number(machineSlug.split("_").pop());
    return n > 0 ? n : 25;
  }

  /** USDG the provider must front to deposit (pack price + bridge buffer). The ACP OFFERING price the
   *  buyer pays must be >= this + the 5% ACP fee + your margin (set at registration, see runbook). */
  async function costToFrontUsdc(machineSlug: string): Promise<bigint> {
    const ccBase = BigInt(Math.round((await packPriceUsd(machineSlug)) * 1e6));
    return ccBase + bridgeFeeBuffer(ccBase);
  }

  /** Deposit exactly `deposit` into Intake for `sagaId` — approve once, exactly-once via the
   *  Intake.payer(sagaId) guard. A lost race (another retry's deposit landed first, ours
   *  reverts "saga used") is SUCCESS: re-check payer before surfacing the error. */
  async function fundSaga(sagaId: Hex, deposit: bigint): Promise<void> {
    const funded = (await intake.getFunction("payer")(sagaId)) as string;
    if (funded !== ZERO) return;
    const allowance = (await usdg.getFunction("allowance")(cfg.providerSigner.address, cfg.intakeAddress)) as bigint;
    if (allowance < deposit) await (await usdg.getFunction("approve")(cfg.intakeAddress, (1n << 256n) - 1n)).wait();
    try {
      await (await intake.getFunction("deposit")(sagaId, deposit)).wait();
    } catch (e) {
      const now = (await intake.getFunction("payer")(sagaId)) as string;
      if (now === ZERO) throw e; // genuine failure — nothing landed
      // concurrent retry won the deposit race; the saga is funded, which is all that matters
    }
  }

  /** Arm + fund the rip for a funded ACP job. Idempotent: safe to call twice for the same jobId. */
  async function startFulfill(input: { jobId: string; recipient: Hex; machineSlug: string; turbo?: boolean; refundTo?: Hex; maxDepositMicro?: bigint }): Promise<{ sagaId: Hex; started: boolean; error?: string }> {
    const sagaId = sagaIdForJob(input.jobId);

    // Idempotency: short-circuit ONLY when the saga exists AND its deposit actually landed
    // on-chain. A crash between startRip (persists the saga) and Intake.deposit used to make
    // every retry return started:true without ever depositing — the saga slept in
    // await_deposit forever and the buyer's transferred pack cost stranded silently. A found
    // saga with payer==0 now falls through: re-arm (same id — the engine overwrites, which
    // re-syncs pricePaidUsdc with the deposit we are about to make) and fund it.
    const existing = await cfg.worker.ripStatus(sagaId);
    const alreadyFunded = ((await intake.getFunction("payer")(sagaId)) as string) !== ZERO;
    if (existing.found && alreadyFunded) return { sagaId, started: true };

    const deposit = await costToFrontUsdc(input.machineSlug);
    // NO-FLOAT CAP: on fund-transfer offerings the seller passes the EXACT micro-USDG the buyer
    // transferred at funding. If CC's live price rose past it, depositing would silently front
    // the difference from the provider wallet — refuse instead; the seller's started:false
    // handler is the loud manual-refund ALERT path. (Float/legacy jobs omit the cap.)
    if (input.maxDepositMicro !== undefined && deposit > input.maxDepositMicro) {
      cfg.log(`acp: live pack cost ${deposit} exceeds the funded transfer ${input.maxDepositMicro} (${input.machineSlug}) — refusing to front the difference`);
      return { sagaId, started: false, error: "live pack cost exceeds the funded transfer" };
    }
    const bal = (await usdg.getFunction("balanceOf")(cfg.providerSigner.address)) as bigint;
    if (bal < deposit) {
      cfg.log(`acp: provider wallet underfunded — has ${bal} need ${deposit} (${input.machineSlug})`);
      return { sagaId, started: false, error: "acp provider wallet underfunded" };
    }

    // Mint to the BUYER. Refund routing depends on the funding model:
    //  - float (legacy offering): the provider wallet fronted the deposit -> refunds return there.
    //  - NO-FLOAT (fund-transfer offering): the BUYER's transferred money funded the deposit ->
    //    the seller passes refundTo=buyer so a failed rip returns THEIR money to THEIR wallet.
    await cfg.worker.startRip({
      id: sagaId,
      user: { base: input.recipient },
      machineSlug: input.machineSlug,
      pricePaidUsdc: deposit.toString(),
      gachaCostUsdc: deposit.toString(), // equal => no fee split; the whole deposit bridges to Solana
      vaultRecipient: cfg.vaultRecipient,
      via: "acp",
      giftPayer: input.refundTo ?? (cfg.providerSigner.address as Hex),
      turbo: input.turbo,
    });

    // Fund it — approve once, deposit exactly. Idempotent via Intake.payer(sagaId).
    await fundSaga(sagaId, deposit);
    cfg.log(`acp: funded saga ${sagaId.slice(0, 10)}… (${input.machineSlug}) -> ${input.recipient}`);
    return { sagaId, started: true };
  }

  /** Current state of an ACP rip. The seller polls this until terminal, then submits or rejects.
   *  ALSO covers market buys: a member-path market buy runs as a MEMBER-BUY saga (not a rip), so
   *  when the rip store misses we fall through to the member-buy store before reporting unknown. */
  async function statusFulfill(jobId: string): Promise<AcpFulfillResult> {
    const sagaId = sagaIdForJob(jobId);
    const s = await cfg.worker.ripStatus(sagaId);
    if (!s.found) return memberBuyResult(sagaId);
    const terminal = s.status === "done" || s.state === "manual_review" || s.state === "refunded";
    if (s.state === "completed" && s.mirror && s.card) {
      const c = s.card;
      return { ok: true, terminal: true, state: s.state, sagaId, card: { mint: c.mint, name: c.name, image: c.image, back: c.back, rarity: c.rarity ?? "", insuredUsd: c.insuredUsd ?? 0 }, mirror: s.mirror };
    }
    if (s.state === "auto_sold") return { ok: true, terminal: true, state: s.state, sagaId, autoSoldUsd: s.card?.autoSoldUsd };
    if (terminal) return { ok: false, terminal: true, state: String(s.state), sagaId, error: s.error ?? "no card delivered" };
    return { ok: false, terminal: false, state: String(s.state), sagaId };
  }

  /** Map a member-buy saga (member-path market buy) into the same AcpFulfillResult the seller
   *  already understands, so its polling loop is identical for rips and market buys. */
  async function memberBuyResult(sagaId: Hex): Promise<AcpFulfillResult> {
    const m = (await cfg.worker.memberBuyStatus(sagaId)) as {
      found?: boolean;
      state?: string;
      status?: string;
      cardMint?: string;
      mirrorTokenId?: string;
      card?: { name?: string; image?: string };
      transferTx?: string;
      error?: string;
    };
    if (!m.found) return { ok: false, terminal: false, state: "unknown", sagaId };
    const state = String(m.state);
    if (state === "completed") {
      return {
        ok: true,
        terminal: true,
        state,
        sagaId,
        card: { mint: String(m.cardMint), name: m.card?.name ?? "Graded Card", image: m.card?.image, rarity: "", insuredUsd: 0 },
        // A member buy TRANSFERS an existing mirror (no mint): the transfer tx is the on-chain
        // receipt that put it in the buyer's wallet. MUST be a real hash — the seller's success
        // check requires mirror.txHash, so "" would make it reject a DELIVERED card.
        mirror: { tokenId: String(m.mirrorTokenId), txHash: String(m.transferTx ?? "") },
      };
    }
    const terminal = m.status === "done" || state === "refunded" || state === "manual_review";
    if (terminal) return { ok: false, terminal: true, state, sagaId, error: m.error ?? "no card delivered" };
    return { ok: false, terminal: false, state, sagaId };
  }

  /** LIVE price + path for a specific listed card (read-only — the seller quotes from this
   *  BEFORE requesting funds, and startMarketBuy re-resolves at fulfillment time). */
  async function quoteMarketBuy(cardMint: string): Promise<AcpMarketQuote> {
    // MEMBER listings win the tie: a member resale ALSO exists on CC's browse (the worker lists
    // the real card on CC under the treasury), but the member path settles on Robinhood in
    // seconds with no bridge and pays the member directly — never buy our own CC listing.
    const member = cfg.worker.memberListings().find((l) => l.cardMint === cardMint && l.status === "live");
    if (member) {
      return {
        available: true,
        priceUsd: member.priceUsd,
        source: "member",
        name: member.name,
        image: member.image,
        sellerBase: member.user,
        mirrorTokenId: String(member.mirrorTokenId),
        insuredUsd: member.insuredUsd,
      };
    }
    // CC marketplace: the browse endpoint's `search` param matches nftAddress exactly
    // (verified live 2026-07-24: ?search=<mint> returns that one card with its listing).
    type CcRow = {
      nftAddress?: string;
      itemName?: string;
      frontImage?: string;
      insuredValue?: number | string;
      owner?: { wallet?: string };
      listing?: { price?: number | string; currency?: string };
    };
    let rows: CcRow[];
    try {
      const r = await fetch(`${ccMarketUrl}/marketplace?search=${encodeURIComponent(cardMint)}`, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(15_000),
      });
      if (!r.ok) return { available: false, error: `CC marketplace lookup failed (${r.status})` };
      rows = ((await r.json()) as { filterNFtCard?: CcRow[] }).filterNFtCard ?? [];
    } catch (e) {
      return { available: false, error: `CC marketplace unreachable: ${String(e).slice(0, 80)}` };
    }
    const hit = rows.find((c) => c.nftAddress === cardMint);
    if (!hit) return { available: false, error: "card not found on the marketplace" };
    // SELF-BUY GUARD: a mint we track as "live" or "delisted" is a card WE custody — any CC
    // listing for it is (or just was) the treasury's own member-resale listing. Reaching this
    // branch means the member path didn't quote it (delist lag / store desync mid-flight), and
    // buying our own listing would burn CC fees on circular money and mint a SECOND mirror of
    // a card whose mirror a member already holds. Fail closed. (Re-checked AFTER the CC fetch
    // so a listing that changed during the await is still caught.)
    const ours = cfg.worker.memberListingFor(cardMint);
    if (ours && (ours.status === "live" || ours.status === "delisted")) {
      return { available: false, error: "card is FLETCHER-custodied and its member listing is not live — not purchasable right now" };
    }
    const price = Number(hit.listing?.price);
    if (!(price > 0)) return { available: false, error: "card is not listed for sale" };
    const currency = String(hit.listing?.currency ?? "USDC").toUpperCase();
    if (currency !== "USDC") return { available: false, error: `listing is ${currency}-denominated — only USDC listings can be bought` };
    return {
      available: true,
      priceUsd: price,
      source: "cc",
      name: hit.itemName,
      image: hit.frontImage,
      sellerWallet: hit.owner?.wallet,
      insuredUsd: Number(hit.insuredValue) || 0,
    };
  }

  /** Arm + fund a MARKET BUY for a funded ACP job — the listed-card sibling of startFulfill.
   *  Same idempotency discipline (sagaId derived from jobId; Intake.payer double-deposit
   *  guard), same NO-FLOAT refund routing (refundTo = the buyer whose transferred funds
   *  covered the deposit). NEVER exceeds the buyer's maxPriceUsd. */
  async function startMarketBuy(input: { jobId: string; recipient: Hex; cardMint: string; maxPriceUsd: number; refundTo?: Hex; maxDepositMicro?: bigint }): Promise<{ sagaId: Hex; started: boolean; priceUsd?: number; error?: string }> {
    const sagaId = sagaIdForJob(input.jobId);

    // Idempotency across BOTH stores — a market buy runs as either saga kind. Same
    // arm-without-deposit discipline as startFulfill: only short-circuit when the deposit
    // actually landed; a found-but-unfunded saga (crash between arm and deposit) re-arms
    // (engine start overwrites by id, re-syncing the armed amounts) and funds below.
    const alreadyFunded = ((await intake.getFunction("payer")(sagaId)) as string) !== ZERO;
    const existingRip = await cfg.worker.ripStatus(sagaId);
    if (existingRip.found && alreadyFunded) return { sagaId, started: true };
    const existingMb = (await cfg.worker.memberBuyStatus(sagaId)) as { found?: boolean };
    if (existingMb.found && alreadyFunded) return { sagaId, started: true };

    // Re-resolve the LIVE price at fulfillment time — the quote the buyer saw may be stale.
    const q = await quoteMarketBuy(input.cardMint);
    if (!q.available || !(Number(q.priceUsd) > 0)) return { sagaId, started: false, error: q.error ?? "card is not listed for sale" };
    const priceUsd = Number(q.priceUsd);
    if (!(input.maxPriceUsd > 0) || priceUsd > input.maxPriceUsd) {
      return { sagaId, started: false, priceUsd, error: `price moved above your max: $${priceUsd}` };
    }

    const askBase = BigInt(Math.round(priceUsd * 1e6));
    // member: EXACT ask (settles on Robinhood, nothing bridges — the member-buy saga requires
    // deposit == ask == payout). cc: ask + the same bridge buffer as every rip.
    const deposit = q.source === "member" ? askBase : askBase + bridgeFeeBuffer(askBase);
    // NO-FLOAT CAP: never deposit more than the buyer transferred at funding. Also catches a
    // member->cc path flip between the seller's re-quote and this resolution (the cc deposit
    // carries the bridge buffer a bare-ask member transfer never covered) — fail closed.
    if (input.maxDepositMicro !== undefined && deposit > input.maxDepositMicro) {
      cfg.log(`acp: market-buy cost ${deposit} exceeds the funded transfer ${input.maxDepositMicro} (${q.source} ${input.cardMint}) — refusing to front the difference`);
      return { sagaId, started: false, priceUsd, error: "live cost-to-serve exceeds the funded transfer" };
    }
    const bal = (await usdg.getFunction("balanceOf")(cfg.providerSigner.address)) as bigint;
    if (bal < deposit) {
      cfg.log(`acp: provider wallet underfunded for market buy — has ${bal} need ${deposit} (${input.cardMint})`);
      return { sagaId, started: false, priceUsd, error: "acp provider wallet underfunded" };
    }

    try {
      if (q.source === "member") {
        // MEMBER path: the site's member-buy saga verbatim. NOTE: buyer.base is both the
        // mirror recipient AND the refund target in that saga, so a failed buy refunds the
        // RECIPIENT — the seller passes recipient == the ACP buyer's wallet (== refundTo).
        await cfg.worker.startMemberBuy({
          id: sagaId,
          buyer: { base: input.recipient },
          seller: { base: q.sellerBase as Hex },
          cardMint: input.cardMint,
          mirrorTokenId: String(q.mirrorTokenId),
          priceUsdc: askBase.toString(),
          card: { name: q.name, image: q.image },
        });
      } else {
        // CC path: the rip saga with ctx.listing set — BUY_LISTING instead of BUY_GACHA, with
        // the identical deposit->bridge->mirror->refund tail (and the same auto-heal guarantee).
        await cfg.worker.startRip({
          id: sagaId,
          user: { base: input.recipient },
          machineSlug: "", // a targeted buy has no gacha machine
          pricePaidUsdc: deposit.toString(),
          gachaCostUsdc: deposit.toString(), // all of it bridges; CC takes the ask on Solana
          vaultRecipient: cfg.vaultRecipient,
          via: "acp",
          giftPayer: input.refundTo ?? (cfg.providerSigner.address as Hex),
          listing: {
            nftAddress: input.cardMint,
            priceUsd,
            currency: "USDC",
            // NO tokenStandard — CC cards are Metaplex Core; sending it 404s (see cc.live.ts listCard).
            sellerWallet: q.sellerWallet,
            card: { name: q.name, image: q.image, insuredUsd: q.insuredUsd },
          },
        });
      }
    } catch (e) {
      // Settleability checks fail BEFORE any money moves (nothing deposited yet) — clean reject.
      return { sagaId, started: false, priceUsd, error: String((e as { message?: string })?.message ?? e).slice(0, 200) };
    }

    // Fund it — approve once, deposit exactly. Idempotent via Intake.payer(sagaId).
    await fundSaga(sagaId, deposit);
    cfg.log(`acp: funded market buy ${sagaId.slice(0, 10)}… (${q.source} ${input.cardMint} at $${priceUsd}) -> ${input.recipient}`);
    return { sagaId, started: true, priceUsd };
  }

  return { startFulfill, statusFulfill, packPriceUsd, costToFrontUsdc, quoteMarketBuy, startMarketBuy };
}
