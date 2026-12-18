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
type QueriedLog = { transactionHash: string; blockNumber: number; args: [string, string, bigint] };
interface IntakeContract {
  filters: { Deposited(): unknown };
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
  const provider = cfg.signer.provider; // resolves the chain head so a large replay can be paged
  // Blocks per getLogs window. Alchemy's free tier caps eth_getLogs at a ~10-block range, so a big
  // boot catch-up (e.g. after a multi-minute deploy) MUST be paged or it throws. Override if on a
  // paid RPC that lifts the cap (bigger windows = fewer calls).
  const SPAN = Math.max(1, Number(process.env.INTAKE_LOGS_SPAN || 9));

  return {
    /** Subscribe to live deposits. POLLS getLogs over new block ranges rather than using an ethers
     * event listener (`intake.on`). `.on` relies on a server-side `eth_newFilter` that Alchemy silently
     * expires ("filter not found" -32000) after a while — which made the worker go DEAF to deposits and
     * left every rip stuck at await_deposit until it refunded. getLogs is stateless: there is no filter
     * to expire. Idempotent — re-seeing a deposit is a downstream no-op. Returns an unsubscribe fn. */
    watch(onDeposit: (d: DepositSeen) => void): () => void {
      const map = (l: QueriedLog): DepositSeen => ({
        sagaId: l.args[0] as Hex,
        from: l.args[1] as Hex,
        amount: l.args[2],
        txHash: l.transactionHash as Hex,
        block: l.blockNumber,
      });
      const POLL_MS = Math.max(2000, Number(process.env.INTAKE_POLL_MS || 4000));
      let stopped = false;
      let cursor = -1; // last block scanned; -1 until the first poll seeds it
      let timer: ReturnType<typeof setTimeout> | undefined;

      const poll = async (): Promise<void> => {
        if (stopped || !provider) return;
        const head = await provider.getBlockNumber();
        // First poll starts a small window behind head so a deposit landing between the boot catch-up
        // and here is never skipped (overlap is harmless — onDeposit is idempotent).
        const from = cursor < 0 ? Math.max(0, head - SPAN) : cursor + 1;
        if (from > head) return; // no new blocks yet
        for (let start = from; start <= head; start += SPAN + 1) {
          const end = Math.min(start + SPAN, head);
          // eslint-disable-next-line no-await-in-loop
          const logs = await intake.queryFilter(intake.filters.Deposited(), start, end);
          for (const l of logs) onDeposit(map(l));
        }
        cursor = head;
      };

      const loop = (): void => {
        if (stopped) return;
        poll()
          .catch(() => {
            /* transient RPC hiccup — keep the cursor and retry next tick; never rely on a live filter */
          })
          .finally(() => {
            if (!stopped) timer = setTimeout(loop, POLL_MS);
          });
      };
      loop();
      return () => {
        stopped = true;
        if (timer) clearTimeout(timer);
      };
    },

    /** Replay deposits from `fromBlock` to the chain head — boot catch-up so a deposit that landed
     * while the worker was down (deploy, crash, RPC outage) is never missed. Paged into <=SPAN-block
     * windows so an arbitrarily large gap stays under the RPC's getLogs range cap. Re-seeing an
     * already-processed deposit is safe — the worker's onDeposit treats it as a no-op. */
    async pastDeposits(fromBlock: number, toBlock?: number): Promise<DepositSeen[]> {
      const map = (l: QueriedLog): DepositSeen => ({
        sagaId: l.args[0] as Hex,
        from: l.args[1] as Hex,
        amount: l.args[2],
        txHash: l.transactionHash as Hex,
        block: l.blockNumber,
      });
      const to = toBlock ?? (provider ? await provider.getBlockNumber() : undefined);
      // No numeric head available (no provider) — fall back to a single "latest" query. Only safe
      // for small ranges, which is the pre-cursor first-boot case.
      if (to === undefined) {
        const logs = await intake.queryFilter(intake.filters.Deposited(), fromBlock, "latest");
        return logs.map(map);
      }
      const out: DepositSeen[] = [];
      for (let start = Math.max(0, fromBlock); start <= to; start += SPAN + 1) {
        const end = Math.min(start + SPAN, to);
        // eslint-disable-next-line no-await-in-loop
        const logs = await intake.queryFilter(intake.filters.Deposited(), start, end);
        for (const l of logs) out.push(map(l));
      }
      return out;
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
