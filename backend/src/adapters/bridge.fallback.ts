// Fallback BridgeRouter — wraps N providers (e.g. Relay + deBridge) and degrades to the next only
// when the current one fails BEFORE its deposit landed: a create-tx/quote failure, a thin-liquidity
// rejection, an EVM send revert / nonce collision, or a Solana simulation failure. All of those mean
// no funds moved, so re-attempting on the next provider is safe.
//
// A `bridgeDepositLanded` error (set by the providers via bridgeDepositLandedError) means the money
// already left into that provider's escrow — it refunds on the ORIGIN chain, so re-depositing on
// another provider would double-spend. In that case we rethrow and let the saga's auto-heal refund
// the user. So: a solver OUTAGE degrades to the other bridge; a solver that took-but-didn't-fill
// degrades to a safe refund. Never a stuck rip/sell, never a double-spend.
//
// Provider order is per-method: fundRip (rips, small + frequent) and bridge (sells/refunds/sweeps)
// can prefer different providers (e.g. cheap-first for rips, deep-first for payouts).

import { type BridgeRouter, isDepositLanded } from "./bridge";

export type NamedProvider = { name: string; router: BridgeRouter };

export function fallbackBridge(cfg: {
  bridgeOrder: NamedProvider[]; // provider order for bridge()  (sells / refunds / sweeps)
  fundRipOrder: NamedProvider[]; // provider order for fundRip() (rips)
  log?: (m: string) => void;
}): BridgeRouter {
  const log = cfg.log ?? (() => {});

  async function tryInOrder<T>(kind: string, idemKey: string, order: NamedProvider[], call: (r: BridgeRouter) => Promise<T>): Promise<T> {
    if (!order.length) throw new Error(`fallbackBridge: no ${kind} providers configured`);
    let lastErr: unknown;
    for (let i = 0; i < order.length; i++) {
      const p = order[i]!;
      try {
        // eslint-disable-next-line no-await-in-loop
        return await call(p.router);
      } catch (e) {
        lastErr = e;
        if (isDepositLanded(e)) {
          // Money already left into this provider (refundable on the origin). Re-depositing on the next
          // provider = double-spend. Stop; the saga's auto-heal refunds from here.
          log(`${kind} ${idemKey}: ${p.name} deposit landed but unfilled — NOT falling back (refundable on origin): ${String(e).slice(0, 140)}`);
          throw e;
        }
        const next = order[i + 1];
        log(`${kind} ${idemKey}: ${p.name} failed pre-deposit${next ? ` — falling back to ${next.name}` : " (no fallback left)"}: ${String(e).slice(0, 140)}`);
      }
    }
    throw lastErr;
  }

  return {
    bridge: (input) => tryInOrder("bridge", input.idemKey, cfg.bridgeOrder, (r) => r.bridge(input)),
    fundRip: (input) => tryInOrder("fundRip", input.idemKey, cfg.fundRipOrder, (r) => r.fundRip(input)),
  };
}
