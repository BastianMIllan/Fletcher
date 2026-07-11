// Settlement cranks — the background jobs that FINALIZE a cross-chain action so neither
// chain is left hanging:
//   - crankAcks(): the Solana vault queues a 1-byte `pending_ack` after each settlement
//     (owner-synced / redeemed / CC-sold). This publishes them to Base via Wormhole
//     (`publish_ack`) so MirrorCard.settle() can burn/unlock the mirror. Permissionless.
//   - relayCctp(): the vault's `settle_cc_sale` burns USDC on Solana via CCTP; that burn
//     only becomes spendable USDC on Base once a relayer fetches Circle's attestation and
//     calls `receiveMessage` on Base. This does that. Permissionless (recipient is fixed
//     in the burn, so a relayer can't redirect it).
//
// Pure loop logic here (best-effort, idempotent, retried each tick); the chain I/O is behind
// the injected `AckSource` / `CctpRelaySource` interfaces. The CCTP relay's `relay()` reuses
// the tested attest + EVM receiveMessage; the Solana `publishAck` tx-building validates on D1.

export interface AckSource {
  /** Vault cards with a queued ack (`pending_ack != 0`). */
  pendingAcks(): Promise<{ mint: string; ack: number }[]>;
  /** Publish one card's queued ack to Base (vault `publish_ack` CPI). Returns the tx sig. */
  publishAck(mint: string): Promise<string>;
}

export interface PendingBurn {
  id: string; // unique (e.g. the burn tx sig)
  sourceDomain: number; // where the burn happened (5 solana / 6 base)
  burnTx: string; // the burn tx signature/hash
}

export interface CctpRelaySource {
  /** Burns awaiting their destination-chain mint. */
  pendingBurns(): Promise<PendingBurn[]>;
  /** Fetch Circle's attestation for the burn + mint on the destination chain. Returns the
   *  mint (receiveMessage) tx ref. */
  relay(b: PendingBurn): Promise<string>;
  /** Mark a burn fully relayed (minted) so it isn't retried. */
  markRelayed(id: string, mintRef: string): Promise<void>;
}

/** Durable record of CCTP burns awaiting their destination mint. The vault-settle path
 *  `add()`s a burn; the relay crank `remove()`s it once minted. */
export interface PendingBurnStore {
  add(b: PendingBurn): Promise<void>;
  list(): Promise<PendingBurn[]>;
  remove(id: string): Promise<void>;
}

/** Publish every queued vault ack to Base. Best-effort: a failure is logged and retried
 *  next tick (the ack stays queued on-chain until publish_ack succeeds). Returns # published. */
export async function crankAcks(src: AckSource, log: (m: string) => void = () => {}): Promise<number> {
  const pending = await src.pendingAcks();
  let n = 0;
  for (const p of pending) {
    try {
      const sig = await src.publishAck(p.mint);
      log(`ack ${p.mint} (${p.ack}) published -> ${sig}`);
      n++;
    } catch (e) {
      log(`ack ${p.mint} publish failed (will retry): ${String(e)}`);
    }
  }
  return n;
}

/** Relay every pending CCTP burn to its destination mint. Best-effort + idempotent: a burn
 *  is only marked relayed after the mint succeeds, so a crash mid-relay just retries (Circle
 *  rejects a double-mint of the same message). Returns # relayed. */
export async function relayCctp(src: CctpRelaySource, log: (m: string) => void = () => {}): Promise<number> {
  const pending = await src.pendingBurns();
  let n = 0;
  for (const b of pending) {
    try {
      const ref = await src.relay(b);
      await src.markRelayed(b.id, ref);
      log(`cctp ${b.id} minted -> ${ref}`);
      n++;
    } catch (e) {
      log(`cctp ${b.id} relay failed (will retry): ${String(e)}`);
    }
  }
  return n;
}

/** In-memory pending-burns store (tests). Production wraps a durable file/db store. */
export function memPendingBurns(): PendingBurnStore {
  const m = new Map<string, PendingBurn>();
  return {
    async add(b) {
      m.set(b.id, b);
    },
    async list() {
      return [...m.values()];
    },
    async remove(id) {
      m.delete(id);
    },
  };
}
