// Relay (relay.link) implementation of BridgeRouter — the drop-in replacement for across.live.ts
// after Across removed the Robinhood<->Solana route (all Across->Solana routes went to 0 on
// 2026-07-17, so every rip died at FUND_RIP with ROUTE_NOT_ENABLED). Relay's Robinhood(4663)<->Solana
// USDG<->USDC route is live (~1s fills).
//
// Same interface, same durable-store + PENDING-sentinel crash-safety, same idemKey discipline. Only
// the mechanism changes:
//   Relay: POST /quote (EXACT_OUTPUT) -> execute the returned tx(s) on the ORIGIN chain
//          -> poll GET /intents/status?requestId=... until "success"  [relayer fills the destination]
//
// Confirmation is by requestId (PER-REQUEST — concurrency-safe, unlike a shared-balance watch), so two
// rips in flight can never cross-confirm. Chain literals stay "base"|"solana" ("base" == Robinhood
// 4663, USDG). The EVM leg is a plain signer.sendTransaction; the Solana leg is injected (relay.solana.ts).

import { Contract, type Signer } from "ethers";
import { type BridgeRouter, bridgeDepositLandedError } from "./bridge";
import type { BridgeRoute, Chain } from "../orchestrator/types";
import { toChainUnits } from "../domain/money";

const RELAY_API = (process.env.RELAY_API || "https://api.relay.link").replace(/\/+$/, "");
const SOLANA_CHAIN_ID = Number(process.env.RELAY_SOLANA_CHAIN_ID || 792703809); // Relay's Solana id
const ROUTE: BridgeRoute = "intent";
const FILL_TIMEOUT_MS = Number(process.env.RELAY_FILL_TIMEOUT_MS || 180_000);

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ---- Relay quote/step types (the slice we use) ----
export type RelaySolIx = { keys: { pubkey: string; isSigner: boolean; isWritable: boolean }[]; programId: string; data: string };
type StepItemData = { to?: string; data?: string; value?: string; chainId?: number; instructions?: RelaySolIx[]; addressLookupTableAddresses?: string[] };
type StepItem = { status?: string; data?: StepItemData; check?: { endpoint?: string; method?: string } };
type Step = { id: string; kind?: string; items: StepItem[] };
type Quote = { steps: Step[]; details?: { currencyIn?: { amount?: string }; currencyOut?: { amount?: string } } };

// ---- injected Solana leg (relay.solana.ts) ----
export interface RelaySolana {
  /** Sign + send Relay's Solana-origin v0 tx (from its instructions + ALTs). `beforeBroadcast` runs
   *  after a clean simulation, immediately before the real send — so a simulation failure (nothing
   *  broadcast) never leaves a stranding PENDING sentinel. Returns the signature. */
  sendInstructions(input: { instructions: RelaySolIx[]; altAddresses: string[]; beforeBroadcast?: () => Promise<void> }): Promise<{ sig: string }>;
  /** The treasury Solana OWNER pubkey (base58) — recipient when bridging INTO Solana. */
  recipientOwner(): string;
}

// ---- durable store (same discipline as across's fileBridgeStore; adds requestId for resume) ----
export interface RelayStore {
  get(idemKey: string): Promise<{ route: BridgeRoute; ref: string; mintRef?: string; requestId?: string } | undefined>;
  put(idemKey: string, v: { route: BridgeRoute; ref: string; mintRef?: string; requestId?: string }): Promise<void>;
}
export function memRelayStore(): RelayStore {
  const m = new Map<string, { route: BridgeRoute; ref: string; mintRef?: string; requestId?: string }>();
  return { async get(k) { return m.get(k); }, async put(k, v) { m.set(k, v); } };
}
export function fileRelayStore(path: string): RelayStore {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("node:fs") as typeof import("node:fs");
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { dirname } = require("node:path") as typeof import("node:path");
  type V = { route: BridgeRoute; ref: string; mintRef?: string; requestId?: string };
  let m = new Map<string, V>();
  if (fs.existsSync(path)) {
    try {
      m = new Map(Object.entries(JSON.parse(fs.readFileSync(path, "utf8")) as Record<string, V>));
    } catch (e) {
      throw new Error(`relay bridge store ${path} corrupt/unreadable — inspect or restore before serving: ${String(e)}`);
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

export type LiveRelayConfig = {
  evm: { signer: Signer }; // EVM treasury/operator signer (ethers) — chain per evmChainId
  evmChainId: number; // the EVM chain this worker settles on (4663 Robinhood, 8453 Base, 56 BSC)
  evmDecimals?: number; // the EVM stablecoin's decimals (default 6; 18 for BSC). Amounts flow as
  //                       canonical 6-dec; the EVM-side leg is scaled here (Solana is always 6-dec).
  evmRecipient: string; // treasury EVM address — recipient when bridging INTO the EVM chain
  usdgToken: string; // the EVM stablecoin (origin token for EVM->Solana): USDG / USDC / USDT
  solUsdc: string; // USDC mint on Solana (dest token for Robinhood->Solana)
  solana: RelaySolana;
  store?: RelayStore;
  log?: (m: string) => void;
};

const ERC20_MIN_ABI = [
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
];

async function relayQuote(body: Record<string, unknown>): Promise<Quote> {
  const r = await fetch(`${RELAY_API}/quote`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = (await r.json().catch(() => ({}))) as Quote & { message?: string; error?: string };
  if (!r.ok || !Array.isArray(j.steps)) {
    throw new Error(`relay quote ${r.status}: ${String(j.message ?? j.error ?? JSON.stringify(j)).slice(0, 200)}`);
  }
  return j;
}

/** The requestId is embedded in a step item's status-check endpoint. */
function requestIdOf(q: Quote): string | undefined {
  for (const s of q.steps) for (const it of s.items) {
    const m = it.check?.endpoint && /requestId=(0x[0-9a-fA-F]+)/.exec(it.check.endpoint);
    if (m) return m[1];
  }
  return undefined;
}

/** One-shot status read for a requestId (used by the PENDING self-heal, which must not block on a poll). */
async function relayStatusOnce(requestId: string): Promise<string> {
  try {
    const r = await fetch(`${RELAY_API}/intents/status?requestId=${requestId}`);
    return String(((await r.json()) as { status?: string }).status ?? "unknown");
  } catch {
    return "unknown";
  }
}

/** Poll until the cross-chain request reaches a terminal state. success => filled; refund/failure =>
 *  the origin funds are returned to the sender by Relay (we then refund the user from origin). */
async function pollFilled(requestId: string, log: (m: string) => void): Promise<{ filled: boolean; status: string }> {
  const start = Date.now();
  let last = "";
  while (Date.now() - start < FILL_TIMEOUT_MS) {
    let st = "unknown";
    try {
      const r = await fetch(`${RELAY_API}/intents/status?requestId=${requestId}`);
      st = String(((await r.json()) as { status?: string }).status ?? "unknown");
    } catch {
      st = "poll-error";
    }
    if (st !== last) { log(`relay ${requestId.slice(0, 12)}… status=${st}`); last = st; }
    if (st === "success") return { filled: true, status: st };
    if (st === "refund" || st === "failure") return { filled: false, status: st };
    // eslint-disable-next-line no-await-in-loop
    await sleep(2500);
  }
  return { filled: false, status: `timeout(${last || "pending"})` };
}

export function relayBridge(cfg: LiveRelayConfig): BridgeRouter {
  const store = cfg.store ?? memRelayStore();
  const log = cfg.log ?? (() => {});

  // Execute Relay's ORIGIN steps for a Robinhood(EVM)-origin quote. The approve step is turned into a
  // ONE-TIME INFINITE approve of the Relay spender (so subsequent rips skip it), then the deposit tx is
  // sent — its hash is the resumable anchor. `beforeDeposit` writes the PENDING sentinel just before
  // the only send that can move funds.
  async function sendEvmOrigin(steps: Step[], beforeDeposit: () => Promise<void>, onDepositSent: (hash: string) => Promise<void>): Promise<string> {
    let depositTx: string | undefined;
    for (const step of steps) {
      for (const it of step.items) {
        if (it.status === "complete") continue;
        const d = it.data;
        if (!d?.to) continue;
        if (step.id === "approve") {
          // decode approve(address spender, uint256) -> infinite-approve the spender once, then skip.
          const call = d.data ?? "";
          const spender = call.length >= 74 ? ("0x" + call.slice(34, 74)) : undefined;
          if (!spender) continue;
          const erc20 = new Contract(cfg.usdgToken, ERC20_MIN_ABI, cfg.evm.signer) as unknown as {
            allowance: (o: string, s: string) => Promise<bigint>;
            approve: (s: string, a: bigint) => Promise<{ wait: () => Promise<unknown> }>;
          };
          const owner = await cfg.evm.signer.getAddress();
          const MAX = (1n << 256n) - 1n;
          if ((await erc20.allowance(owner, spender)) < MAX / 2n) {
            await (await erc20.approve(spender, MAX)).wait();
            for (let i = 0; i < 12 && (await erc20.allowance(owner, spender)) === 0n; i++) await sleep(1500);
          }
          continue;
        }
        // deposit (or any other value-moving step): send exactly what Relay gave us.
        await beforeDeposit();
        // eslint-disable-next-line no-await-in-loop
        const sent = await cfg.evm.signer.sendTransaction({ to: d.to, data: (d.data ?? "0x") as string, value: BigInt(d.value ?? "0") });
        await onDepositSent(sent.hash);
        const rcpt = await sent.wait();
        depositTx = rcpt?.hash ?? sent.hash;
      }
    }
    if (!depositTx) throw new Error("relay: no deposit step in quote");
    return depositTx;
  }

  /** Quote + execute + confirm a bridge in either direction. Returns { originTx, requestId }. */
  async function run(input: { from: Chain; to: Chain; amount: bigint; idemKey: string }): Promise<{ originTx: string; requestId: string }> {
    const cached = await store.get(input.idemKey);
    if (cached?.ref === "PENDING") {
      // A prior attempt wrote the sentinel but never recorded a broadcast tx. Before refusing (which
      // would strand the saga forever), ask Relay whether a deposit actually landed for that requestId.
      // A simulation failure never broadcasts, so Relay has NO deposit -> safe to re-attempt. Only a
      // genuinely in-flight deposit still blocks. Self-heals stuck sagas instead of bricking them.
      const st = cached.requestId ? await relayStatusOnce(cached.requestId) : "unknown";
      if (st === "success") {
        await store.put(input.idemKey, { route: ROUTE, ref: cached.requestId!, mintRef: `relay:${cached.requestId}`, requestId: cached.requestId });
        return { originTx: cached.requestId!, requestId: cached.requestId! };
      }
      if (st === "pending" || st === "submitted" || st === "depositing") {
        throw new Error(`relay ${input.idemKey}: a deposit is genuinely in flight (relay status=${st}) — manual check before re-depositing`);
      }
      log(`relay ${input.idemKey}: stale PENDING (relay status=${st}) — nothing landed, re-attempting`);
      // fall through to a fresh quote + send
    } else if (cached?.ref && cached.requestId) {
      return { originTx: cached.ref, requestId: cached.requestId };
    }

    const fromSolana = input.from === "solana";
    // EXACT_OUTPUT delivers `amount` in the DESTINATION token's decimals. Amounts flow through the
    // saga as canonical 6-dec; Solana USDC is 6-dec (no scale), but an EVM stablecoin with more
    // decimals (BSC 18-dec) needs the destination amount scaled up. Default 6-dec => factor 1.
    const destAmount = input.to === "solana" ? input.amount : toChainUnits(input.amount, cfg.evmDecimals ?? 6);
    const body = {
      user: fromSolana ? cfg.solana.recipientOwner() : await cfg.evm.signer.getAddress(),
      recipient: input.to === "solana" ? cfg.solana.recipientOwner() : cfg.evmRecipient,
      originChainId: fromSolana ? SOLANA_CHAIN_ID : cfg.evmChainId,
      destinationChainId: input.to === "solana" ? SOLANA_CHAIN_ID : cfg.evmChainId,
      originCurrency: fromSolana ? cfg.solUsdc : cfg.usdgToken,
      destinationCurrency: input.to === "solana" ? cfg.solUsdc : cfg.usdgToken,
      amount: destAmount.toString(),
      tradeType: "EXACT_OUTPUT", // deliver EXACTLY `amount` on the destination
    };
    const q = await relayQuote(body);
    const requestId = requestIdOf(q);
    if (!requestId) throw new Error("relay: quote returned no requestId (status check endpoint missing)");

    let originTx: string;
    if (fromSolana) {
      const dep = q.steps.flatMap((s) => s.items).find((it) => it.data?.instructions);
      if (!dep?.data?.instructions) throw new Error("relay: Solana quote had no instructions");
      // PENDING is written by beforeBroadcast — AFTER a clean simulation, right before the real send —
      // so a simulation failure (nothing broadcast) never leaves a stranding sentinel.
      const { sig } = await cfg.solana.sendInstructions({
        instructions: dep.data.instructions,
        altAddresses: dep.data.addressLookupTableAddresses ?? [],
        beforeBroadcast: () => store.put(input.idemKey, { route: ROUTE, ref: "PENDING", requestId }),
      });
      originTx = sig;
    } else {
      originTx = await sendEvmOrigin(
        q.steps,
        () => store.put(input.idemKey, { route: ROUTE, ref: "PENDING", requestId }),
        (h) => store.put(input.idemKey, { route: ROUTE, ref: h, requestId })
      );
    }
    await store.put(input.idemKey, { route: ROUTE, ref: originTx, requestId });
    log(`relay ${input.from}->${input.to} ${input.amount} origin=${originTx.slice(0, 12)}… req=${requestId.slice(0, 12)}…`);
    return { originTx, requestId };
  }

  return {
    async bridge({ from, to, amount, idemKey }) {
      if (from === to) throw new Error(`bridge: from==to (${from})`);
      const cached = await store.get(idemKey);
      if (cached?.mintRef) { log(`bridge ${idemKey} idempotent hit -> ${cached.mintRef}`); return { route: cached.route, ref: cached.ref }; }
      const { originTx, requestId } = await run({ from, to, amount: BigInt(amount), idemKey });
      const fill = await pollFilled(requestId, log);
      if (!fill.filled) throw bridgeDepositLandedError(`bridge ${idemKey}: relay not filled (${fill.status}) — funds refundable on ${from}; escalate`);
      await store.put(idemKey, { route: ROUTE, ref: originTx, mintRef: `relay:${requestId}`, requestId });
      return { route: ROUTE, ref: originTx };
    },

    // NO-FLOAT rip funding: Robinhood USDG -> Solana USDC, resolving ONLY once Relay reports "success"
    // (the relayer delivered EXACTLY `amount` USDC to the treasury's Solana ATA). If it refunds/fails,
    // throw — the saga's post-funding failure path refunds the user on Robinhood.
    async fundRip({ amount, idemKey }) {
      const cached = await store.get(idemKey);
      if (cached?.mintRef) { log(`fundRip ${idemKey} idempotent hit -> filled ${cached.mintRef}`); return { route: cached.route, burnRef: cached.ref, mintRef: cached.mintRef, available: true }; }
      const { originTx, requestId } = await run({ from: "base", to: "solana", amount: BigInt(amount), idemKey });
      log(`fundRip ${idemKey} deposited on Robinhood: ${originTx}`);
      const fill = await pollFilled(requestId, log);
      if (!fill.filled) throw bridgeDepositLandedError(`fundRip ${idemKey}: relay fill not confirmed (${fill.status}) — deposit refundable on Robinhood; escalate rather than spend on Solana`);
      await store.put(idemKey, { route: ROUTE, ref: originTx, mintRef: `relay:${requestId}`, requestId });
      log(`fundRip ${idemKey} filled on Solana (relay req ${requestId.slice(0, 12)}…)`);
      return { route: ROUTE, burnRef: originTx, mintRef: `relay:${requestId}`, available: true };
    },
  };
}
