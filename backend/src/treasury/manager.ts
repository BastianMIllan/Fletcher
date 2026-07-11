// Treasury manager — the background job that keeps the floats balanced and cranks the
// cross-chain settlement tail. Runs on its OWN schedule, never on a user's path.
//
// Responsibilities (each a separate, injectable seam so the rebalance core is testable
// with mocks while the chain-specific cranks plug into real RPCs in production):
//   - rebalance(): read both floats, alert if low, bridge surplus->deficit (policy.ts)
//   - crankAcks(): publish any queued vault settlement acks to Base (publish_ack)
//   - relayCctp(): fetch Circle attestations for burned proceeds and complete the mint
//
// The rebalance leg uses the same BridgeRouter the rest of the engine shares (intent
// bridge with CCTP fallback), so a solver outage degrades to "slower", never "stuck".

import type { BridgeRouter } from "../adapters/bridge";
import type { Usdc } from "../orchestrator/types";
import { type ChainBalances, type FloatTargets, planRebalance, floatAlerts } from "./policy";

export type BalanceReader = () => Promise<ChainBalances>;

export type TreasuryDeps = {
  balances: BalanceReader; // reads on-chain float balances (Base + Solana)
  bridge: BridgeRouter; // shared intent+CCTP bridge router
  targets: FloatTargets;
  log?: (l: string) => void;
  /** Crank queued vault->Base settlement acks (publish_ack). Returns # published. */
  crankAcks?: () => Promise<number>;
  /** Relay Circle CCTP attestations (burn->mint completion). Returns # relayed. */
  relayCctp?: () => Promise<number>;
};

export type RebalanceResult = { bridged: Usdc; alerts: string[] };

export class TreasuryManager {
  private readonly d: TreasuryDeps;
  private readonly log: (l: string) => void;
  private seq = 0;

  constructor(deps: TreasuryDeps) {
    this.d = deps;
    this.log = deps.log ?? (() => {});
  }

  /** One rebalancing pass: alert on low float, then bridge surplus->deficit if safe. */
  async rebalance(): Promise<RebalanceResult> {
    const b = await this.d.balances();
    const alerts = floatAlerts(b, this.d.targets);
    for (const a of alerts) this.log(`ALERT ${a}`);

    const plan = planRebalance(b, this.d.targets);
    if (!plan) {
      this.log("floats balanced — no bridge");
      return { bridged: 0n, alerts };
    }
    this.seq += 1;
    this.log(`rebalance: bridge ${plan.amount} ${plan.from}->${plan.to}`);
    const r = await this.d.bridge.bridge({ from: plan.from, to: plan.to, amount: plan.amount, idemKey: `rebalance:${plan.from}:${this.seq}` });
    this.log(`bridged via ${r.route} (${r.ref})`);
    return { bridged: plan.amount, alerts };
  }

  /** One full background tick: rebalance + crank acks + relay CCTP (each best-effort). */
  async tick(): Promise<RebalanceResult> {
    const res = await this.rebalance();
    if (this.d.crankAcks) {
      try {
        const n = await this.d.crankAcks();
        if (n > 0) this.log(`published ${n} settlement ack(s) to Base`);
      } catch (e) {
        this.log(`crankAcks error: ${String(e)}`);
      }
    }
    if (this.d.relayCctp) {
      try {
        const n = await this.d.relayCctp();
        if (n > 0) this.log(`relayed ${n} CCTP attestation(s)`);
      } catch (e) {
        this.log(`relayCctp error: ${String(e)}`);
      }
    }
    return res;
  }
}
