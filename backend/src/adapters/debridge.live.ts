// deBridge (dln.debridge.finance) implementation of BridgeRouter — direct Solana<->Robinhood, BOTH
// directions, with a deeper solver pool than Relay for this pair (verified 2026-07-18: exact-output
// quotes clean to $5k+ where Relay was capping at ~$12). Used as a provider inside the fallback
// wrapper (bridge.fallback.ts) so a Relay outage/thin-liquidity degrades to deBridge instead of a
// stuck rip/sell.
//
// Flow: GET /dln/order/create-tx (EXACT-OUTPUT: deliver exactly `amount` on the destination) ->
//   { tx, orderId } -> sign+send the source tx (EVM {to,data,value}; Solana = a v0 tx hex in tx.data)
//   -> poll GET /dln/order/{orderId}/status until "Fulfilled".
//
// Crash-safety mirrors relay.live.ts: durable store, PENDING sentinel written only AFTER a clean
// Solana simulate / right before an EVM send, and a typed `bridgeDepositLanded` error on a
// post-deposit fill failure so the fallback wrapper knows the money already left and must NOT
// re-deposit on another provider (never double-spend).

import { type Signer } from "ethers";
import { type BridgeRouter, bridgeDepositLandedError } from "./bridge";
import type { BridgeRoute, Chain } from "../orchestrator/types";
import { toChainUnits } from "../domain/money";

const DEBRIDGE_API = (process.env.DEBRIDGE_API || "https://dln.debridge.finance/v1.0").replace(/\/+$/, "");
const SOLANA_CHAIN_ID = Number(process.env.DEBRIDGE_SOLANA_CHAIN_ID || 7565164); // deBridge's Solana id
const ROUTE: BridgeRoute = "intent";
const FILL_TIMEOUT_MS = Number(process.env.DEBRIDGE_FILL_TIMEOUT_MS || 180_000);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// deBridge order-status enum (the slice we branch on).
const FILLED_STATES = ["Fulfilled", "SentUnlock", "ClaimedUnlock"];
const CANCELLED_STATES = ["OrderCancelled", "SentOrderCancel", "ClaimedOrderCancel"];

// ---- injected Solana leg (debridge.solana.ts) ----
export interface DebridgeSolana {
  /** Deserialize deBridge's v0 Solana tx (hex), sign with the treasury, simulate, send. `beforeBroadcast`
   *  runs after a clean simulation, right before the send. Returns the signature. */
  sendSerializedTx(input: { txHex: string; beforeBroadcast?: () => Promise<void> }): Promise<{ sig: string }>;
  /** The treasury Solana OWNER pubkey (base58) — recipient/authority for the Solana side. */
  ownerBase58(): string;
}

// ---- durable store (same discipline as relay's; `orderId` is the resume anchor) ----
type V = { route: BridgeRoute; ref: string; mintRef?: string; orderId?: string };
export interface DebridgeStore {
  get(idemKey: string): Promise<V | undefined>;
  put(idemKey: string, v: V): Promise<void>;
}
export function memDebridgeStore(): DebridgeStore {
  const m = new Map<string, V>();
  return { async get(k) { return m.get(k); }, async put(k, v) { m.set(k, v); } };
}
export function fileDebridgeStore(path: string): DebridgeStore {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("node:fs") as typeof import("node:fs");
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { dirname } = require("node:path") as typeof import("node:path");
  let m = new Map<string, V>();
  if (fs.existsSync(path)) {
    try {
      m = new Map(Object.entries(JSON.parse(fs.readFileSync(path, "utf8")) as Record<string, V>));
    } catch (e) {
      throw new Error(`debridge store ${path} corrupt/unreadable — inspect or restore before serving: ${String(e)}`);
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

export type LiveDebridgeConfig = {
  evm: { signer: Signer }; // EVM treasury/operator signer (ethers) — chain per evmChainId
  evmChainId: number; // the EVM chain this worker settles on (4663 Robinhood, 8453 Base, 56 BSC)
  evmDecimals?: number; // the EVM stablecoin's decimals (default 6; 18 for BSC). Canonical 6-dec
  //                       amounts get scaled here for the EVM leg (Solana is always 6-dec).
  evmRecipient: string; // treasury EVM address — recipient when bridging INTO the EVM chain
  usdgToken: string; // the EVM stablecoin: USDG / USDC / USDT
  solUsdc: string; // USDC mint on Solana
  solanaOwner: string; // treasury Solana owner (base58)
  solana: DebridgeSolana;
  store?: DebridgeStore;
  log?: (m: string) => void;
};

type CreateTx = { tx?: { to?: string; data?: string; value?: string }; orderId?: string; errorId?: string; errorMessage?: string };

async function createOrder(params: Record<string, string>): Promise<CreateTx> {
  const r = await fetch(`${DEBRIDGE_API}/dln/order/create-tx?${new URLSearchParams(params).toString()}`);
  const j = (await r.json().catch(() => ({}))) as CreateTx;
  if (!r.ok || !j.orderId || !j.tx?.data) {
    throw new Error(`debridge create-tx ${r.status}: ${String(j.errorMessage ?? j.errorId ?? JSON.stringify(j)).slice(0, 180)}`);
  }
  return j;
}

async function orderStatusOnce(orderId: string): Promise<string> {
  try {
    const r = await fetch(`${DEBRIDGE_API}/dln/order/${orderId}/status`);
    return String(((await r.json()) as { status?: string }).status ?? "unknown");
  } catch {
    return "unknown";
  }
}

async function pollFulfilled(orderId: string, log: (m: string) => void): Promise<{ filled: boolean; status: string }> {
  const start = Date.now();
  let last = "";
  while (Date.now() - start < FILL_TIMEOUT_MS) {
    const st = await orderStatusOnce(orderId);
    if (st !== last) { log(`debridge ${orderId.slice(0, 10)}… status=${st}`); last = st; }
    if (FILLED_STATES.includes(st)) return { filled: true, status: st };
    if (CANCELLED_STATES.includes(st)) return { filled: false, status: st };
    // eslint-disable-next-line no-await-in-loop
    await sleep(2500);
  }
  return { filled: false, status: `timeout(${last || "pending"})` };
}

export function debridgeBridge(cfg: LiveDebridgeConfig): BridgeRouter {
  const store = cfg.store ?? memDebridgeStore();
  const log = cfg.log ?? (() => {});

  async function run(input: { from: Chain; to: Chain; amount: bigint; idemKey: string }): Promise<{ originTx: string; orderId: string }> {
    const cached = await store.get(input.idemKey);
    if (cached?.ref === "PENDING") {
      // A prior attempt wrote the sentinel but never recorded a completed origin tx. Ask deBridge whether
      // the order actually landed. If it exists and isn't cancelled, the source deposit went out -> resume
      // that order, NEVER re-deposit. Only a never-created / cancelled(refunded) order is safe to re-attempt.
      const st = cached.orderId ? await orderStatusOnce(cached.orderId) : "unknown";
      const landed = FILLED_STATES.includes(st) || st === "Created";
      if (landed) {
        log(`debridge ${input.idemKey}: resuming existing order (status=${st})`);
        return { originTx: cached.orderId!, orderId: cached.orderId! };
      }
      log(`debridge ${input.idemKey}: stale PENDING (status=${st}) — nothing landed, re-attempting`);
      // fall through to a fresh create-tx
    } else if (cached?.ref && cached.orderId) {
      return { originTx: cached.ref, orderId: cached.orderId };
    }

    const fromSolana = input.from === "solana";
    const evmAddr = fromSolana ? "" : await cfg.evm.signer.getAddress();
    // dstChainTokenOutAmount is in the DESTINATION token's decimals; scale the canonical 6-dec
    // amount up for an EVM destination with more decimals (BSC 18-dec). Solana is 6-dec (factor 1).
    const destAmount = input.to === "solana" ? input.amount : toChainUnits(input.amount, cfg.evmDecimals ?? 6);
    const params: Record<string, string> = {
      srcChainId: String(fromSolana ? SOLANA_CHAIN_ID : cfg.evmChainId),
      srcChainTokenIn: fromSolana ? cfg.solUsdc : cfg.usdgToken,
      srcChainTokenInAmount: "auto", // EXACT-OUTPUT: deBridge computes the input for the exact dst amount
      dstChainId: String(input.to === "solana" ? SOLANA_CHAIN_ID : cfg.evmChainId),
      dstChainTokenOut: input.to === "solana" ? cfg.solUsdc : cfg.usdgToken,
      dstChainTokenOutAmount: destAmount.toString(),
      dstChainTokenOutRecipient: input.to === "solana" ? cfg.solanaOwner : cfg.evmRecipient,
      senderAddress: fromSolana ? cfg.solanaOwner : evmAddr,
      srcChainOrderAuthorityAddress: fromSolana ? cfg.solanaOwner : evmAddr,
      dstChainOrderAuthorityAddress: input.to === "solana" ? cfg.solanaOwner : cfg.evmRecipient,
      prependOperatingExpenses: "true",
    };
    const q = await createOrder(params);
    const orderId = q.orderId!;

    let originTx: string;
    if (fromSolana) {
      // PENDING is written by beforeBroadcast — AFTER a clean simulation, right before the real send.
      const { sig } = await cfg.solana.sendSerializedTx({
        txHex: q.tx!.data!,
        beforeBroadcast: () => store.put(input.idemKey, { route: ROUTE, ref: "PENDING", orderId }),
      });
      originTx = sig;
    } else {
      await store.put(input.idemKey, { route: ROUTE, ref: "PENDING", orderId }); // sentinel before the only fund-moving send
      const sent = await cfg.evm.signer.sendTransaction({ to: q.tx!.to!, data: (q.tx!.data ?? "0x") as string, value: BigInt(q.tx!.value ?? "0") });
      await store.put(input.idemKey, { route: ROUTE, ref: sent.hash, orderId }); // record the hash the moment it's broadcast
      await sent.wait();
      originTx = sent.hash;
    }
    await store.put(input.idemKey, { route: ROUTE, ref: originTx, orderId });
    log(`debridge ${input.from}->${input.to} ${input.amount} origin=${originTx.slice(0, 12)}… order=${orderId.slice(0, 10)}…`);
    return { originTx, orderId };
  }

  return {
    async bridge({ from, to, amount, idemKey }) {
      if (from === to) throw new Error(`bridge: from==to (${from})`);
      const cached = await store.get(idemKey);
      if (cached?.mintRef) { log(`bridge ${idemKey} idempotent hit -> ${cached.mintRef}`); return { route: cached.route, ref: cached.ref }; }
      const { originTx, orderId } = await run({ from, to, amount: BigInt(amount), idemKey });
      const fill = await pollFulfilled(orderId, log);
      if (!fill.filled) throw bridgeDepositLandedError(`bridge ${idemKey}: debridge not fulfilled (${fill.status}) — funds cancel/refundable on ${from}; escalate`);
      await store.put(idemKey, { route: ROUTE, ref: originTx, mintRef: `debridge:${orderId}`, orderId });
      return { route: ROUTE, ref: originTx };
    },

    async fundRip({ amount, idemKey }) {
      const cached = await store.get(idemKey);
      if (cached?.mintRef) { log(`fundRip ${idemKey} idempotent hit -> filled ${cached.mintRef}`); return { route: cached.route, burnRef: cached.ref, mintRef: cached.mintRef, available: true }; }
      const { originTx, orderId } = await run({ from: "base", to: "solana", amount: BigInt(amount), idemKey });
      log(`fundRip ${idemKey} deposited on Robinhood (debridge): ${originTx}`);
      const fill = await pollFulfilled(orderId, log);
      if (!fill.filled) throw bridgeDepositLandedError(`fundRip ${idemKey}: debridge fill not confirmed (${fill.status}) — deposit cancel/refundable on Robinhood; escalate`);
      await store.put(idemKey, { route: ROUTE, ref: originTx, mintRef: `debridge:${orderId}`, orderId });
      log(`fundRip ${idemKey} filled on Solana (debridge order ${orderId.slice(0, 10)}…)`);
      return { route: ROUTE, burnRef: originTx, mintRef: `debridge:${orderId}`, available: true };
    },
  };
}
