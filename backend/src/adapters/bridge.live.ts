// Live bridge router — native USDC Base<->Solana via Circle CCTP V2.
//
// The intent-bridge (deBridge/Across) fast path is DEFERRED: it's a latency optimization,
// not a correctness requirement. For mainnet-first we use CCTP V2 only (Circle-native, no
// third-party solver dependency) — reliable, ~minutes for finalized. The router still
// reports route:"cctp" and is structured so an intent path can slot in front later.
//
// Each direction = one EVM leg (ethers, fully implemented here) + one Solana leg (injected
// `SolanaCctp` — see cctp.solana.ts; the off-chain Solana account vectors are validated on
// the mainnet first-run D1, same caveat as the on-chain vault CPIs).
//
//   solana -> base : Solana burn (SolanaCctp.burn)  + Base mint  (EVM receiveMessage) ✅ EVM
//   base   -> solana: Base burn   (EVM depositForBurn) + Solana mint (SolanaCctp.receive)

import { Contract, type Signer } from "ethers";
import type { BridgeRouter } from "./bridge";
import type { BridgeRoute, Chain } from "../orchestrator/types";
import {
  DOMAIN,
  USDC,
  CCTP_V2,
  FINALITY_FAST,
  maxFeeFast,
  attest,
  evmToBytes32,
  type Attestation,
  TOKEN_MESSENGER_V2_ABI,
  MESSAGE_TRANSMITTER_V2_ABI,
  ERC20_ABI,
} from "./cctp";

/** The two Solana on-chain CCTP V2 legs (implemented in cctp.solana.ts, validated on D1). */
export interface SolanaCctp {
  /** Burn `amount` USDC from the treasury Solana wallet toward `destDomain`/`mintRecipient`
   *  (bytes32 hex). Returns the burn tx signature (base58). */
  burn(input: { amount: bigint; destDomain: number; mintRecipient: string }): Promise<string>;
  /** Mint on Solana from a Circle attestation. Returns the receive tx signature. */
  receive(input: Attestation): Promise<string>;
  /** The treasury's Solana USDC token account (ATA) pubkey, base58 — the mint target when
   *  bridging INTO Solana (CCTP mints to a token account, encoded as bytes32). */
  recipientTokenAccount(): string;
  /** True ONLY once the Solana receive() leg is genuinely wired + enabled (env-gated until
   *  the D1 $1 round-trip passes). fundRip refuses to burn on Base when this is false, so a
   *  rip can never burn into a leg that cannot mint. */
  canReceive(): boolean;
}

/** Idempotency: never burn twice for the same idemKey. Value carries the burn ref and, once
 *  the destination mint lands, the mintRef (so fundRip resolves only when funds are minted). */
export interface BridgeStore {
  get(idemKey: string): Promise<{ route: BridgeRoute; ref: string; mintRef?: string } | undefined>;
  put(idemKey: string, v: { route: BridgeRoute; ref: string; mintRef?: string }): Promise<void>;
}

/** In-memory store (tests / single-process). Production wraps the durable saga store. */
export function memBridgeStore(): BridgeStore {
  const m = new Map<string, { route: BridgeRoute; ref: string; mintRef?: string }>();
  return {
    async get(k) {
      return m.get(k);
    },
    async put(k, v) {
      m.set(k, v);
    },
  };
}

/** DURABLE file-backed store — REQUIRED in production. The burn→attest→mint window is
 *  ~30-60s; if the worker dies inside it with only an in-memory store, a restart would
 *  re-burn the same sagaId = double-spend. Atomic writes (temp + rename), same pattern as
 *  store/file.ts. */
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
      // Fail-stop ON PURPOSE (booting blind to past burns risks a double-burn) — but say WHY.
      throw new Error(`bridge store ${path} is corrupt/unreadable — inspect or restore it before serving: ${String(e)}`);
    }
  } else {
    fs.mkdirSync(dirname(path), { recursive: true });
  }
  const flush = () => {
    const tmp = `${path}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(m), null, 2));
    fs.renameSync(tmp, path); // atomic on the same filesystem
  };
  return {
    async get(k) {
      return m.get(k);
    },
    async put(k, v) {
      m.set(k, v);
      flush(); // write-through BEFORE returning — survives a crash on the next line
    },
  };
}

export type LiveBridgeConfig = {
  evm: { signer: Signer }; // treasury Base signer (ethers, connected to a provider)
  evmRecipient: string; // treasury Base address — mint target when bridging INTO base
  solana: SolanaCctp; // treasury Solana CCTP executor
  store?: BridgeStore;
  log?: (m: string) => void;
};

/** base58 Solana pubkey -> 32-byte hex (Solana pubkeys are already 32 bytes). */
function base58ToBytes32(_pubkey: string): string {
  // Lazy import to avoid pulling web3 into pure builds; PublicKey.toBuffer() = 32 bytes.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { PublicKey } = require("@solana/web3.js");
  return "0x" + Buffer.from(new PublicKey(_pubkey).toBytes()).toString("hex");
}

export function liveBridge(cfg: LiveBridgeConfig): BridgeRouter {
  const store = cfg.store ?? memBridgeStore();
  const log = cfg.log ?? (() => {});

  // ---- EVM (Base) legs ---- (ethers v6 dynamic methods → cast to typed shapes)
  type BurnHooks = { beforeSend?: () => Promise<void>; onSent?: (hash: string) => Promise<void> };
  async function evmBurn(amount: bigint, to: Chain, hooks?: BurnHooks): Promise<string> {
    const tm = new Contract(CCTP_V2.base.tokenMessenger, TOKEN_MESSENGER_V2_ABI, cfg.evm.signer) as unknown as {
      depositForBurn: (amt: bigint, dom: number, rcpt: string, token: string, caller: string, maxFee: bigint, fin: number) => Promise<{ wait: () => Promise<{ hash?: string } | null>; hash: string }>;
    };
    const usdc = new Contract(USDC.base, ERC20_ABI, cfg.evm.signer) as unknown as {
      allowance: (o: string, s: string) => Promise<bigint>;
      approve: (s: string, a: bigint) => Promise<{ wait: () => Promise<unknown> }>;
    };
    const owner = await cfg.evm.signer.getAddress();
    const allowance: bigint = await usdc.allowance(owner, CCTP_V2.base.tokenMessenger);
    if (allowance < amount) {
      // Approve once, effectively-infinite, so it's a one-time setup. Then POLL the allowance
      // until it actually reflects — Alchemy's "latest" can lag a just-mined approve, which made
      // depositForBurn's gas estimate revert with "exceeds allowance".
      const MAX = (1n << 256n) - 1n;
      const a = await usdc.approve(CCTP_V2.base.tokenMessenger, MAX);
      await a.wait();
      for (let i = 0; i < 12; i++) {
        if ((await usdc.allowance(owner, CCTP_V2.base.tokenMessenger)) >= amount) break;
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
    // PRECOMPUTE every argument that could throw (fee math, recipient derivation) BEFORE the
    // sentinel: the first mainnet rip died because an argument TypeError fired AFTER the
    // PENDING write, poisoning the retry. Between beforeSend and the send there must be
    // NOTHING that can fail except the send itself.
    const mintRecipient = base58ToBytes32(cfg.solana.recipientTokenAccount());
    const maxFee = maxFeeFast(amount); // FAST: tiny fee, ~30s attestation (vs ~minutes finalized)
    const destDomain = DOMAIN[to];
    const noCaller = "0x" + "0".repeat(64); // destinationCaller = 0 -> any caller may mint
    // The hooks bound the ONLY ambiguous window to the send itself: beforeSend persists the
    // PENDING sentinel right before the tx goes out; onSent replaces it with the real hash the
    // moment the RPC accepts it. Everything else throws BEFORE beforeSend -> nothing persisted
    // -> the engine's retries stay clean (no sentinel poisoning).
    await hooks?.beforeSend?.();
    const tx = await tm.depositForBurn(amount, destDomain, mintRecipient, USDC.base, noCaller, maxFee, FINALITY_FAST);
    await hooks?.onSent?.(tx.hash);
    const r = await tx.wait();
    return r?.hash ?? tx.hash;
  }

  async function evmReceive(att: Attestation): Promise<string> {
    const mt = new Contract(CCTP_V2.base.messageTransmitter, MESSAGE_TRANSMITTER_V2_ABI, cfg.evm.signer) as unknown as {
      receiveMessage: (m: string, a: string) => Promise<{ wait: () => Promise<{ hash?: string } | null>; hash: string }>;
    };
    const tx = await mt.receiveMessage(att.message, att.attestation);
    const r = await tx.wait();
    return r?.hash ?? tx.hash;
  }

  return {
    async bridge({ from, to, amount: rawAmount, idemKey }) {
      const amount = BigInt(rawAmount); // normalize: HTTP/JSON boundaries deliver strings
      if (from === to) throw new Error(`bridge: from==to (${from})`);
      const cached = await store.get(idemKey);
      if (cached) {
        log(`bridge ${idemKey} idempotent hit -> ${cached.ref}`);
        return cached;
      }

      // 1) BURN on the source chain. For the EVM leg, persist the tx hash AT SEND TIME so a
      //    crash between send and the post-burn store.put can't lose the burn (re-burn risk).
      let burnTx: string;
      if (from === "base") {
        burnTx = await evmBurn(amount, to, {
          onSent: async (hash) => store.put(idemKey, { route: "cctp", ref: hash }),
        });
      } else {
        const mintRecipient = evmToBytes32(cfg.evmRecipient); // dest = base, recipient = treasury Base addr
        burnTx = await cfg.solana.burn({ amount, destDomain: DOMAIN[to], mintRecipient });
      }
      log(`bridge ${from}->${to} ${amount} burned: ${burnTx}`);

      // 2) ATTEST (Circle V2). Burn is already recorded on-chain, so a crash here is safe to
      //    retry from the stored burnTx — record it before the (slow) attestation wait.
      await store.put(idemKey, { route: "cctp", ref: burnTx });
      const att = await attest(DOMAIN[from], burnTx);

      // 3) MINT on the destination chain.
      const mintRef = to === "base" ? await evmReceive(att) : await cfg.solana.receive(att);
      log(`bridge ${from}->${to} minted: ${mintRef}`);

      const out: { route: BridgeRoute; ref: string } = { route: "cctp", ref: burnTx };
      await store.put(idemKey, out);
      return out;
    },

    // NO-FLOAT rip funding: Base burn -> attestation -> Solana mint, resolving ONLY when the
    // USDC is confirmed minted on the treasury's Solana ATA.
    async fundRip({ amount: rawAmount, idemKey }) {
      const amount = BigInt(rawAmount); // normalize: HTTP/JSON boundaries deliver strings
      // Never burn into a mint leg we can't complete (the leg is env-gated until D1 passes).
      if (!cfg.solana.canReceive()) {
        throw new Error("fundRip: Solana CCTP receive leg not enabled — refusing to burn into an unmintable leg");
      }
      const cached = await store.get(idemKey);
      if (cached?.mintRef) {
        log(`fundRip ${idemKey} idempotent hit -> minted ${cached.mintRef}`);
        return { route: "cctp", burnRef: cached.ref, mintRef: cached.mintRef, available: true };
      }
      // PENDING = a prior attempt crashed INSIDE the send window (after beforeSend, before the
      // RPC returned the hash) — the only genuinely ambiguous state. Never blindly re-burn it.
      if (cached?.ref === "PENDING") {
        throw new Error(`fundRip ${idemKey}: a burn may be in flight from a crashed attempt — manual check required before re-burning (avoid double-burn)`);
      }

      let burnTx: string;
      if (cached?.ref) {
        burnTx = cached.ref; // resume from a sent burn (mint not yet done)
        log(`fundRip ${idemKey} resume from burn ${burnTx}`);
      } else {
        // The sentinel is written ONLY right before the send (beforeSend) and replaced with the
        // real hash the instant the RPC accepts it (onSent). Approve/gas/read failures throw
        // BEFORE beforeSend -> nothing persisted -> the engine's retries re-attempt cleanly
        // (no sentinel poisoning on transient RPC errors).
        burnTx = await evmBurn(amount, "solana", {
          beforeSend: async () => store.put(idemKey, { route: "cctp", ref: "PENDING" }),
          onSent: async (hash) => store.put(idemKey, { route: "cctp", ref: hash }),
        });
        await store.put(idemKey, { route: "cctp", ref: burnTx }); // confirmed (post tx.wait)
        log(`fundRip ${idemKey} burned on Base: ${burnTx}`);
      }

      const att = await attest(DOMAIN.base, burnTx); // Base is the SOURCE domain (6)
      const mintRef = await cfg.solana.receive(att);
      await store.put(idemKey, { route: "cctp", ref: burnTx, mintRef });
      log(`fundRip ${idemKey} minted on Solana: ${mintRef}`);
      return { route: "cctp", burnRef: burnTx, mintRef, available: true };
    },
  };
}
