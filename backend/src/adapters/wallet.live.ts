// Live treasury wallet — Base-side USDC payouts (instant-sell payments, turbo
// auto-sell credits, rip refunds) via a direct ERC-20 transfer.
//
// EXACTLY-ONCE: a raw ERC-20 transfer is not idempotent on a key, and the engine's
// markExecuted is written only AFTER the executor returns — so a crash between
// broadcast and markExecuted would re-pay on resume. We close that by PINNING a
// nonce per idemKey in a durable store BEFORE broadcasting: a resumed payout re-sends
// with the SAME nonce, so the network mines AT MOST ONE tx for that idemKey. The
// recipient can never be paid twice. (Refunds still prefer Intake.refund, which is
// also idempotent on-chain via held[sagaId].)

import { Contract, type Signer } from "ethers";
import type { Chain, Hex } from "../orchestrator/types";
import type { TreasuryWallet } from "./wallet";
import { PermanentError } from "../orchestrator/runner";
import { toChainUnits } from "../domain/money";

const ERC20_ABI = [
  "function transfer(address to, uint256 amount) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
] as const;

type Tx = { hash: string; wait(): Promise<{ hash: string }> };
interface Erc20 {
  transfer(to: string, amount: bigint, overrides?: { nonce?: number }): Promise<Tx>;
  balanceOf(holder: string): Promise<bigint>;
}

/** Durable per-idemKey payout record: the pinned nonce + (once broadcast) the tx hash. */
export type PayoutStore = {
  get(idemKey: string): Promise<{ nonce: number; txHash?: string } | undefined>;
  put(idemKey: string, v: { nonce: number; txHash?: string }): Promise<void>;
};

/** File-backed PayoutStore (atomic temp+rename), required in production for exactly-once. */
export function filePayoutStore(path: string): PayoutStore {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("node:fs") as typeof import("node:fs");
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { dirname } = require("node:path") as typeof import("node:path");
  let m: Record<string, { nonce: number; txHash?: string }> = {};
  if (fs.existsSync(path)) {
    try {
      m = JSON.parse(fs.readFileSync(path, "utf8")) as Record<string, { nonce: number; txHash?: string }>;
    } catch (e) {
      throw new Error(`payout store ${path} is corrupt/unreadable — inspect before serving: ${String(e)}`);
    }
  } else {
    fs.mkdirSync(dirname(path), { recursive: true });
  }
  const flush = () => {
    const tmp = `${path}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(m, null, 2));
    fs.renameSync(tmp, path);
  };
  return {
    async get(k) {
      return m[k];
    },
    async put(k, v) {
      m[k] = v;
      flush(); // write-through before returning
    },
  };
}

export type WalletLiveConfig = {
  /** Connected ethers Signer for the EVM treasury (the float). For custody, pass a
   *  Turnkey-backed ethers Signer (`@turnkey/ethers`) instead of a raw key Wallet —
   *  same call site, policy-gated caps live in Turnkey. (Solana side: see TurnkeySigner.) */
  signer: Signer;
  /** The EVM stablecoin token address. */
  usdc: string;
  /** Its decimals (default 6; 18 for BSC USDT/USDC). Payout amounts arrive canonical 6-dec and
   *  are scaled to token units here — so 6-dec chains are a perfect no-op. */
  decimals?: number;
  /** Durable payout store — REQUIRED in production for exactly-once. Without it, payouts fall
   *  back to a plain (at-least-once) transfer. */
  payoutStore?: PayoutStore;
};

export function liveWallet(cfg: WalletLiveConfig): TreasuryWallet {
  const usdc = new Contract(cfg.usdc, ERC20_ABI as never, cfg.signer) as unknown as Erc20;
  const store = cfg.payoutStore;

  return {
    async sendUsdc({ chain, to, amount, idemKey }: { chain: Chain; to: string; amount: bigint; idemKey: string }) {
      if (chain !== "base") throw new Error(`liveWallet only pays on the EVM chain, got ${chain}`);
      const tokenAmount = toChainUnits(amount, cfg.decimals ?? 6); // canonical 6-dec -> the stablecoin's decimals

      if (!store) {
        // No durable store (tests/mocks): documented at-least-once transfer.
        const tx = await usdc.transfer(to, tokenAmount);
        const rcpt = await tx.wait();
        return { txHash: rcpt.hash as Hex };
      }

      const cached = await store.get(idemKey);
      if (cached?.txHash) return { txHash: cached.txHash as Hex }; // already paid — idempotent hit

      const nonce = cached?.nonce ?? Number(await cfg.signer.getNonce("pending"));
      if (!cached) await store.put(idemKey, { nonce }); // PIN the nonce before the first broadcast

      try {
        const tx = await usdc.transfer(to, tokenAmount, { nonce });
        await store.put(idemKey, { nonce, txHash: tx.hash }); // record the hash the instant it broadcasts
        const rcpt = await tx.wait();
        return { txHash: rcpt.hash as Hex };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // The pinned nonce was already consumed by a prior attempt that broadcast but crashed
        // before we stored the hash. The network mines AT MOST ONE tx for this nonce → the user
        // is NOT paid twice. We can't cleanly recover the original hash, so escalate for a human
        // to confirm on-chain rather than risk a fresh-nonce re-send.
        if (/nonce|already known|replacement transaction underpriced|already mined/i.test(msg)) {
          throw new PermanentError(
            `payout ${idemKey}: nonce ${nonce} already used by a prior broadcast — confirm the payout landed on-chain before re-paying (NOT auto-retried, to avoid double-pay)`
          );
        }
        throw e;
      }
    },
  };
}

/** Current USDC float held by `holder` (atomic units). For treasury monitoring. */
export async function usdcBalance(signer: Signer, usdcAddr: string, holder: string): Promise<bigint> {
  const usdc = new Contract(usdcAddr, ERC20_ABI as never, signer) as unknown as Erc20;
  return await usdc.balanceOf(holder);
}
