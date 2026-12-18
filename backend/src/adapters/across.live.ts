// Across implementation of the BridgeRouter interface (bridge.ts) — replaces bridge.live.ts's
// CCTP burn/attest/mint. Keeps the SAME interface, the SAME durable store + PENDING-sentinel
// crash-safety, and the SAME idemKey/resume discipline; only the mechanism changes:
//
//   CCTP:   depositForBurn(source) -> Circle attest -> WE receiveMessage(dest)   [we mint]
//   Across: depositV3(source)      -> relayer fills  -> poll /deposit/status      [relayer fills]
//
// Chain literals stay "base"|"solana" to avoid churning the orchestrator types; here "base"
// POINTS AT Robinhood Chain (4663, USDG). The EVM leg lives in this file; the Solana SpokePool
// deposit leg is injected (AcrossSolana, see across.solana.ts) so this file never imports web3.

import { Contract, type Signer } from "ethers";
import type { BridgeRouter } from "./bridge";
import type { BridgeRoute, Chain } from "../orchestrator/types";
import {
  SPOKE_POOL,
  TOKEN,
  ACROSS_CHAIN_ID,
  SPOKE_POOL_ABI,
  ERC20_ABI,
  quoteForExactOutput,
  suggestedFees,
  pollUntilFilled,
  solanaToBytes32,
  evmToBytes32,
  type Side,
} from "./across";

/** orchestrator Chain ("base"|"solana") -> Across Side ("robinhood"|"solana"). */
const side = (c: Chain): Side => (c === "solana" ? "solana" : "robinhood");

// ---------------------------------------------------------------------------
// Durable store — same shape/discipline as the CCTP fileBridgeStore (atomic temp+rename,
// write-through before returning, fail-stop on corrupt). ref = deposit tx hash (the resumable
// on-chain anchor), mintRef = the destination FILL tx.
// ---------------------------------------------------------------------------
export interface BridgeStore {
  get(idemKey: string): Promise<{ route: BridgeRoute; ref: string; mintRef?: string } | undefined>;
  put(idemKey: string, v: { route: BridgeRoute; ref: string; mintRef?: string }): Promise<void>;
}

export function memBridgeStore(): BridgeStore {
  const m = new Map<string, { route: BridgeRoute; ref: string; mintRef?: string }>();
  return { async get(k) { return m.get(k); }, async put(k, v) { m.set(k, v); } };
}

export function fileBridgeStore(path: string): BridgeStore {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("node:fs") as typeof import("node:fs");
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { dirname } = require("node:path") as typeof import("node:path");
  let m = new Map<string, { route: BridgeRoute; ref: string; mintRef?: string }>();
  if (fs.existsSync(path)) {
    try {
      m = new Map(Object.entries(JSON.parse(fs.readFileSync(path, "utf8")) as Record<string, { route: BridgeRoute; ref: string; mintRef?: string }>));
    } catch (e) {
      throw new Error(`bridge store ${path} is corrupt/unreadable — inspect or restore it before serving: ${String(e)}`);
    }
  } else {
    fs.mkdirSync(dirname(path), { recursive: true });
  }
  const flush = () => {
    const tmp = `${path}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(m), null, 2));
    fs.renameSync(tmp, path);
  };
  return { async get(k) { return m.get(k); }, async put(k, v) { m.set(k, v); flush(); } };
}

// ---------------------------------------------------------------------------
// Injected Solana SpokePool deposit leg (implemented in across.solana.ts, treasury Keypair).
// Only DEPOSIT is needed — Across relayers fill the destination, so (unlike CCTP) there is no
// Solana receive path. `canFill()` is the route-liveness gate (env), mirroring CCTP's canReceive.
// ---------------------------------------------------------------------------
export interface AcrossSolana {
  /** Deposit `inputAmount` USDC on Solana toward Robinhood; the relayer delivers `outputAmount`
   *  USDG to `recipientEvm`. Returns the Solana deposit signature (used as the poll anchor). */
  deposit(input: {
    inputAmount: bigint;
    outputAmount: bigint;
    recipientEvm: string; // treasury Robinhood address
    quoteTimestamp: number;
    fillDeadline: number;
    exclusiveRelayer: string;
    exclusivityDeadline: number;
  }): Promise<{ sig: string }>;
  /** The treasury Solana OWNER pubkey (base58) — recipient when bridging INTO Solana. */
  recipientOwner(): string;
  /** Route liveness gate (env ACROSS_ROUTE_ENABLED) — fundRip refuses to deposit if false. */
  canFill(): boolean;
  /** Treasury USDC balance in base units — enables the FAST fill confirmation (balance-watch).
   *  Optional so test fakes without a Solana connection still satisfy the interface. */
  usdcBalance?(): Promise<bigint>;
}

export type LiveAcrossConfig = {
  evm: { signer: Signer }; // Robinhood treasury/operator signer (ethers, on the Robinhood RPC)
  evmRecipient: string; // treasury Robinhood address — recipient when bridging INTO Robinhood
  solana: AcrossSolana;
  store?: BridgeStore;
  log?: (m: string) => void;
};

const ROUTE: BridgeRoute = "intent"; // Across is the intent route (bridge.ts BridgeRoute union)

export function acrossBridge(cfg: LiveAcrossConfig): BridgeRouter {
  const store = cfg.store ?? memBridgeStore();
  const log = cfg.log ?? (() => {});

  type SendHooks = { beforeSend?: () => Promise<void>; onSent?: (hash: string) => Promise<void> };

  // EVM (Robinhood) deposit leg: approve USDG -> SpokePool once, then depositV3. Returns the
  // deposit tx hash (the resumable anchor). Same precompute-before-sentinel discipline as CCTP:
  // everything that can throw is computed BEFORE beforeSend, so a transient failure never
  // poisons the PENDING sentinel.
  async function evmDeposit(
    input: { inputAmount: bigint; outputAmount: bigint; recipientBytes32: string; destChainId: number; quoteTimestamp: number; fillDeadline: number; exclusiveRelayer: string; exclusivityDeadline: number },
    hooks?: SendHooks
  ): Promise<string> {
    const spoke = SPOKE_POOL.robinhood;
    const erc20 = new Contract(TOKEN.robinhood, ERC20_ABI as unknown as string[], cfg.evm.signer) as unknown as {
      allowance: (o: string, s: string) => Promise<bigint>;
      approve: (s: string, a: bigint) => Promise<{ wait: () => Promise<unknown> }>;
    };
    const pool = new Contract(spoke, SPOKE_POOL_ABI as unknown as string[], cfg.evm.signer) as unknown as {
      deposit: (...a: unknown[]) => Promise<{ wait: () => Promise<{ hash?: string } | null>; hash: string }>;
    };
    const owner = await cfg.evm.signer.getAddress();
    const allowance = await erc20.allowance(owner, spoke);
    if (allowance < input.inputAmount) {
      // one-time infinite approve + allowance poll (a just-mined approve can lag "latest" reads)
      const MAX = (1n << 256n) - 1n;
      await (await erc20.approve(spoke, MAX)).wait();
      for (let i = 0; i < 12; i++) {
        if ((await erc20.allowance(owner, spoke)) >= input.inputAmount) break;
        await sleep(1500);
      }
    }
    const depositor = evmToBytes32(owner);
    const inputTokenB32 = evmToBytes32(TOKEN.robinhood);
    const outputTokenB32 = solanaToBytes32(TOKEN.solana); // dest = Solana USDC
    const exclusive = evmToBytes32(input.exclusiveRelayer); // 20-byte relayer addr (or zero) -> bytes32
    // beforeSend/onSent bound the only ambiguous window to the send itself (see CCTP notes).
    await hooks?.beforeSend?.();
    const tx = await pool.deposit(
      depositor,
      input.recipientBytes32,
      inputTokenB32,
      outputTokenB32,
      input.inputAmount,
      input.outputAmount,
      input.destChainId,
      exclusive,
      input.quoteTimestamp,
      input.fillDeadline,
      input.exclusivityDeadline,
      "0x"
    );
    await hooks?.onSent?.(tx.hash);
    const r = await tx.wait();
    return r?.hash ?? tx.hash;
  }

  return {
    // Generic move. Today only solana->base(robinhood) is exercised by the payout/refund/proceeds
    // legs; base->solana goes through fundRip (which also confirms the fill).
    async bridge({ from, to, amount: rawAmount, idemKey }) {
      const amount = BigInt(rawAmount);
      if (from === to) throw new Error(`bridge: from==to (${from})`);
      const cached = await store.get(idemKey);
      if (cached?.mintRef) { log(`bridge ${idemKey} idempotent hit -> ${cached.mintRef}`); return { route: cached.route, ref: cached.ref }; }
      if (cached?.ref === "PENDING") throw new Error(`bridge ${idemKey}: a deposit may be in flight from a crashed attempt — manual check before re-depositing`);

      const originChainId = ACROSS_CHAIN_ID[side(from)];
      let depositTx = cached?.ref;
      if (!depositTx) {
        if (from === "solana") {
          // Solana -> Robinhood: exact output = `amount` USDG to the treasury Robinhood addr.
          const q = await quoteForExactOutput({ from: "solana", to: "robinhood", wantOut: amount, recipient: cfg.evmRecipient });
          await store.put(idemKey, { route: ROUTE, ref: "PENDING" });
          const { sig } = await cfg.solana.deposit({
            inputAmount: q.inputAmount, outputAmount: q.outputAmount, recipientEvm: cfg.evmRecipient,
            quoteTimestamp: q.quoteTimestamp, fillDeadline: q.fillDeadline, exclusiveRelayer: q.exclusiveRelayer, exclusivityDeadline: q.exclusivityDeadline,
          });
          depositTx = sig;
        } else {
          // Robinhood -> Solana
          const q = await quoteForExactOutput({ from: "robinhood", to: "solana", wantOut: amount, recipient: cfg.solana.recipientOwner() });
          depositTx = await evmDeposit(
            { inputAmount: q.inputAmount, outputAmount: q.outputAmount, recipientBytes32: solanaToBytes32(cfg.solana.recipientOwner()), destChainId: ACROSS_CHAIN_ID.solana, quoteTimestamp: q.quoteTimestamp, fillDeadline: q.fillDeadline, exclusiveRelayer: q.exclusiveRelayer, exclusivityDeadline: q.exclusivityDeadline },
            { beforeSend: async () => store.put(idemKey, { route: ROUTE, ref: "PENDING" }), onSent: async (h) => store.put(idemKey, { route: ROUTE, ref: h }) }
          );
        }
        await store.put(idemKey, { route: ROUTE, ref: depositTx });
      }
      log(`bridge ${from}->${to} ${amount} deposited: ${depositTx}`);
      const fill = await pollUntilFilled({ originChainId, depositTxHash: depositTx }, { log });
      if (!fill.filled) throw new Error(`bridge ${idemKey}: not filled (${fill.status}) — funds refundable on ${from}; escalate`);
      await store.put(idemKey, { route: ROUTE, ref: depositTx, mintRef: fill.fillTx });
      return { route: ROUTE, ref: depositTx };
    },

    // NO-FLOAT rip funding: Robinhood USDG -> Solana USDC, resolving ONLY once the relayer fill
    // on Solana is confirmed. Exact-output quote so EXACTLY `amount` USDC arrives to buy the card;
    // the input (amount + relay fee) is covered by the user's price buffer (fee passed to user).
    //
    // FILL CONFIRMATION races two watchers — first confirmation wins:
    //   FAST: watch the Solana treasury USDC balance for +outputAmount (the fill lands in SECONDS;
    //         this is what keeps a rip at ~30s instead of minutes).
    //   SLOW: Across /deposit/status — authoritative but its indexer lags MINUTES on this new
    //         route (a rip once timed out at "pending" moments before it flipped to "filled").
    //         Also the only source of a definitive expired/refunded verdict.
    async fundRip({ amount: rawAmount, idemKey }) {
      const amount = BigInt(rawAmount);
      if (!cfg.solana.canFill()) throw new Error("fundRip: Across Solana route not enabled — refusing to deposit into an unfillable leg");
      const cached = await store.get(idemKey);
      if (cached?.mintRef) { log(`fundRip ${idemKey} idempotent hit -> filled ${cached.mintRef}`); return { route: cached.route, burnRef: cached.ref, mintRef: cached.mintRef, available: true }; }
      if (cached?.ref === "PENDING") throw new Error(`fundRip ${idemKey}: a deposit may be in flight from a crashed attempt — manual check before re-depositing (avoid double-spend)`);

      let depositTx = cached?.ref;
      let expectedOut: bigint | undefined; // fast path only for FRESH deposits (resume has no pre-balance)
      let preBal: bigint | undefined;
      if (!depositTx) {
        const q = await quoteForExactOutput({ from: "robinhood", to: "solana", wantOut: amount, recipient: cfg.solana.recipientOwner() });
        // Snapshot BEFORE the deposit; the fill credits the treasury ATA with exactly outputAmount.
        preBal = cfg.solana.usdcBalance ? await cfg.solana.usdcBalance().catch(() => undefined) : undefined;
        depositTx = await evmDeposit(
          { inputAmount: q.inputAmount, outputAmount: q.outputAmount, recipientBytes32: solanaToBytes32(cfg.solana.recipientOwner()), destChainId: ACROSS_CHAIN_ID.solana, quoteTimestamp: q.quoteTimestamp, fillDeadline: q.fillDeadline, exclusiveRelayer: q.exclusiveRelayer, exclusivityDeadline: q.exclusivityDeadline },
          { beforeSend: async () => store.put(idemKey, { route: ROUTE, ref: "PENDING" }), onSent: async (h) => store.put(idemKey, { route: ROUTE, ref: h }) }
        );
        await store.put(idemKey, { route: ROUTE, ref: depositTx });
        expectedOut = q.outputAmount;
        log(`fundRip ${idemKey} deposited on Robinhood: ${depositTx}`);
      } else {
        log(`fundRip ${idemKey} resume from deposit ${depositTx}`);
      }

      // Across is relayer-fill, NOT self-mint: block until the Solana fill is confirmed. If it
      // expires/refunds (no relayer took it), throw — the saga's post-funding failure path
      // refunds the user from origin. This is the material difference from CCTP's always-mint.
      let fastWon = false;
      const apiPoll = pollUntilFilled(
        { originChainId: ACROSS_CHAIN_ID.robinhood, depositTxHash: depositTx },
        { log, shouldStop: () => fastWon }
      );
      const balanceWatch = async (): Promise<{ filled: true; status: string; fillTx?: string } | null> => {
        if (expectedOut === undefined || preBal === undefined || !cfg.solana.usdcBalance) return null;
        const windowMs = Number(process.env.ACROSS_FAST_FILL_WINDOW_MS ?? 120_000);
        const start = Date.now();
        while (Date.now() - start < windowMs) {
          const bal = await cfg.solana.usdcBalance().catch(() => null);
          if (bal !== null && bal >= preBal + expectedOut) return { filled: true, status: "balance-confirmed" };
          await sleep(2000);
        }
        return null; // window over — leave it to the API poll
      };
      const fill = await new Promise<{ filled: boolean; status: string; fillTx?: string }>((resolve) => {
        let done = false;
        void balanceWatch().then((r) => {
          if (r && !done) { done = true; fastWon = true; log(`fundRip ${idemKey} fill FAST-confirmed via Solana balance (+${expectedOut} base units)`); resolve(r); }
        }).catch(() => { /* fast path is best-effort */ });
        void apiPoll.then((r) => { if (!done) { done = true; resolve(r); } })
          .catch((e) => { if (!done) { done = true; resolve({ filled: false, status: `error:${String(e).slice(0, 80)}` }); } });
      });
      if (!fill.filled) throw new Error(`fundRip ${idemKey}: Across fill not confirmed (${fill.status}) — deposit refundable on Robinhood; escalate rather than spend on Solana`);
      await store.put(idemKey, { route: ROUTE, ref: depositTx, mintRef: fill.fillTx ?? "balance-confirmed" });
      log(`fundRip ${idemKey} filled on Solana: ${fill.fillTx ?? "(balance-confirmed)"}`);
      return { route: ROUTE, burnRef: depositTx, mintRef: fill.fillTx ?? "balance-confirmed", available: true };
    },
  };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
// suggestedFees imported for callers that want a raw quote (fee display) — referenced to keep the
// import meaningful without a lint disable.
export { suggestedFees };
