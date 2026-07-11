// Live Intake adapter — the RIP deposit ingress.
//
// The user pays USDC into Intake.sol tagged by a bytes32 sagaId (== the rip
// saga's instance id). This adapter is how the worker learns the deposit
// landed: it watches the `Deposited` event live AND can replay past events on
// boot (so a deposit that arrived while the worker was down is never missed —
// durability). It also exposes the operator-gated refund/sweep, which are
// idempotent on-chain (held[sagaId] zeroes on the first call).

import { Contract, type Signer } from "ethers";
import type { Hex } from "../orchestrator/types";

export type DepositSeen = { sagaId: Hex; from: Hex; amount: bigint; txHash: Hex; block: number };

// Explicit typing for the slice of Intake we touch (events + calls), so strict
// mode doesn't trip on ethers' dynamic method/filter proxies.
type Tx = { wait(): Promise<{ hash: string }> };
type DepositPayload = { log: { transactionHash: string; blockNumber: number } };
type QueriedLog = { transactionHash: string; blockNumber: number; args: [string, string, bigint] };
interface IntakeContract {
  filters: { Deposited(): unknown };
  on(event: string, listener: (sagaId: string, from: string, amount: bigint, ev: DepositPayload) => void): unknown;
  off(event: string, listener: (sagaId: string, from: string, amount: bigint, ev: DepositPayload) => void): unknown;
  queryFilter(filter: unknown, from: number, to: number | string): Promise<QueriedLog[]>;
  refund(sagaId: string): Promise<Tx>;
  sweep(sagaId: string, to: string, fee: bigint): Promise<Tx>;
}

export type IntakeLiveConfig = {
  /** Operator signer (for refund/sweep). Reads use its provider. */
  signer: Signer;
  /** Deployed Intake address. */
  address: string;
  /** Intake ABI (from the hardhat artifact). */
  abi: ReadonlyArray<unknown>;
};

export function liveIntake(cfg: IntakeLiveConfig) {
  const intake = new Contract(cfg.address, cfg.abi as never, cfg.signer) as unknown as IntakeContract;

  return {
    /** Subscribe to live deposits. Returns an unsubscribe fn. */
    watch(onDeposit: (d: DepositSeen) => void): () => void {
      const handler = (sagaId: string, from: string, amount: bigint, ev: DepositPayload) => {
        onDeposit({ sagaId: sagaId as Hex, from: from as Hex, amount, txHash: ev.log.transactionHash as Hex, block: ev.log.blockNumber });
      };
      intake.on("Deposited", handler);
      return () => void intake.off("Deposited", handler);
    },

    /** Replay deposits from `fromBlock` to now — boot catch-up so nothing is missed.
     * Upper bound is the "latest" block tag (resolved server-side) rather than a
     * cached getBlockNumber(), so a deposit mined moments ago is never skipped. */
    async pastDeposits(fromBlock: number): Promise<DepositSeen[]> {
      const logs = await intake.queryFilter(intake.filters.Deposited(), fromBlock, "latest");
      return logs.map((l) => ({
        sagaId: l.args[0] as Hex,
        from: l.args[1] as Hex,
        amount: l.args[2],
        txHash: l.transactionHash as Hex,
        block: l.blockNumber,
      }));
    },

    /** Refund the original payer (compensation path, pre-purchase). Idempotent on-chain. */
    async refund(sagaId: Hex): Promise<{ txHash: Hex }> {
      const tx = await intake.refund(sagaId);
      const rcpt = await tx.wait();
      return { txHash: rcpt.hash as Hex };
    },

    /** Sweep a confirmed rip's funds forward: `fee` (our +$5 markup) to the fee
     * recipient, the rest to `to` (treasury, to refill the Solana float). */
    async sweep(sagaId: Hex, to: string, fee: bigint): Promise<{ txHash: Hex }> {
      const tx = await intake.sweep(sagaId, to, fee);
      const rcpt = await tx.wait();
      return { txHash: rcpt.hash as Hex };
    },
  };
}

export type LiveIntake = ReturnType<typeof liveIntake>;
