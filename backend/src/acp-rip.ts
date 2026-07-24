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

import { Contract, Wallet, keccak256, toUtf8Bytes } from "ethers";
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
  intakeAddress: string; // env INTAKE_ADDR
  usdcAddress: string; // env USDC (== USDG on Robinhood Chain)
  vaultRecipient: string; // env VAULT_ADDRESS (Solana CC vault / altRecipient)
  ccGachaUrl: string; // https://gacha.collectorcrypt.com
  log: (m: string) => void;
};

export function acpRip(cfg: AcpRipConfig): {
  startFulfill: (input: { jobId: string; recipient: Hex; machineSlug: string; turbo?: boolean; refundTo?: Hex }) => Promise<{ sagaId: Hex; started: boolean; error?: string }>;
  statusFulfill: (jobId: string) => Promise<AcpFulfillResult>;
  packPriceUsd: (machineSlug: string) => Promise<number>;
  costToFrontUsdc: (machineSlug: string) => Promise<bigint>;
} {
  const usdg = new Contract(cfg.usdcAddress, USDG_ABI, cfg.providerSigner);
  const intake = new Contract(cfg.intakeAddress, INTAKE_DEPOSIT_ABI, cfg.providerSigner);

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

  /** Arm + fund the rip for a funded ACP job. Idempotent: safe to call twice for the same jobId. */
  async function startFulfill(input: { jobId: string; recipient: Hex; machineSlug: string; turbo?: boolean; refundTo?: Hex }): Promise<{ sagaId: Hex; started: boolean; error?: string }> {
    const sagaId = sagaIdForJob(input.jobId);

    // Idempotency: if this saga is already in flight, don't re-arm or re-fund.
    const existing = await cfg.worker.ripStatus(sagaId);
    if (existing.found) return { sagaId, started: true };

    const deposit = await costToFrontUsdc(input.machineSlug);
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
    const funded = (await intake.getFunction("payer")(sagaId)) as string;
    if (funded === ZERO) {
      const allowance = (await usdg.getFunction("allowance")(cfg.providerSigner.address, cfg.intakeAddress)) as bigint;
      if (allowance < deposit) await (await usdg.getFunction("approve")(cfg.intakeAddress, (1n << 256n) - 1n)).wait();
      await (await intake.getFunction("deposit")(sagaId, deposit)).wait();
    }
    cfg.log(`acp: funded saga ${sagaId.slice(0, 10)}… (${input.machineSlug}) -> ${input.recipient}`);
    return { sagaId, started: true };
  }

  /** Current state of an ACP rip. The seller polls this until terminal, then submits or rejects. */
  async function statusFulfill(jobId: string): Promise<AcpFulfillResult> {
    const sagaId = sagaIdForJob(jobId);
    const s = await cfg.worker.ripStatus(sagaId);
    if (!s.found) return { ok: false, terminal: false, state: "unknown", sagaId };
    const terminal = s.status === "done" || s.state === "manual_review" || s.state === "refunded";
    if (s.state === "completed" && s.mirror && s.card) {
      const c = s.card;
      return { ok: true, terminal: true, state: s.state, sagaId, card: { mint: c.mint, name: c.name, image: c.image, back: c.back, rarity: c.rarity ?? "", insuredUsd: c.insuredUsd ?? 0 }, mirror: s.mirror };
    }
    if (s.state === "auto_sold") return { ok: true, terminal: true, state: s.state, sagaId, autoSoldUsd: s.card?.autoSoldUsd };
    if (terminal) return { ok: false, terminal: true, state: String(s.state), sagaId, error: s.error ?? "no card delivered" };
    return { ok: false, terminal: false, state: String(s.state), sagaId };
  }

  return { startFulfill, statusFulfill, packPriceUsd, costToFrontUsdc };
}
