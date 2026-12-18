// MIRROR THAW KEEPER — the always-on half of the settlement fix.
//
// Every gift, marketplace buy, buyback return, and RWA-machine win transfers a MirrorCard to a
// non-mover, which sets the token to State.Syncing (the old Solana owner-sync lock) and emits
// OwnerUpdate. Before the ack verifier was wired, that lock never cleared (settle() reverted
// "wormhole unset") and the card froze forever — this is the bug that bricked 33 cards. This keeper
// submits a FLETCHER-signed ACK_OWNER_SYNCED to settle(), flipping Syncing -> Free within a tick.
//
// THAW-ONLY: the FletcherAckVerifier rejects burn acks (ACK_REDEEMED / ACK_CC_SOLD), so the
// ack-signer key can only ever UNFREEZE a card — never move, take, freeze, or burn one. A leaked
// keeper key is therefore harmless; it still belongs in a vault/secret, reused nowhere else.
//
// Detection: poll OwnerUpdate logs (1:1 with a freeze) since a persisted block cursor — cheap, and
// getLogs-based so it can't go deaf like an expired Alchemy live filter (the deposit-watcher bug).
// A slower full state-scan (every FULL_SCAN_MS) is both the boot backlog catch-up (freezes that
// happened while the worker was down, regardless of block gap) and an ongoing safety net.
//
// Config is read FROM CHAIN so there is nothing to keep in sync: VERIFIER = MirrorCard.wormhole(),
// EMITTER = MirrorCard.solanaEmitter(). The only new secret is ACK_SIGNER_KEY (the verifier's
// signer). settle() is permissionless, so the worker's normal operator signer submits + pays the
// (~2-cent) gas; the ack key only signs off-chain and needs no gas and no provider.

import { AbiCoder, Contract, getBytes, keccak256, solidityPacked, Wallet, ZeroAddress, ZeroHash, type Signer } from "ethers";

const MIRROR_ABI = [
  "event OwnerUpdate(uint256 indexed tokenId, address indexed newOwner, bytes32 solanaMint)",
  "function nextId() view returns (uint256)",
  "function state(uint256) view returns (uint8)",
  "function solanaMint(uint256) view returns (bytes32)",
  "function wormhole() view returns (address)",
  "function solanaEmitter() view returns (bytes32)",
  "function settle(bytes) external",
];
const VERIFIER_ABI = ["function signer() view returns (address)"];

const SOLANA_CHAIN = 1; //     Wormhole chain id for Solana (matches MirrorCard.SOLANA_CHAIN_ID)
const ACK_OWNER_SYNCED = 1; // the ONLY ack this keeper ever sends (thaw); verifier rejects burns
const SYNCING = 6; //          MirrorCard.State.Syncing

export type MirrorThawerConfig = {
  mirrorAddress: string;
  signer: Signer; //      operator signer (has provider + gas); submits settle()
  ackSignerKey: string; // private key of the verifier's signer — SIGNS acks only, never sends
  dataDir: string;
  logsSpan?: number; //   getLogs window (<=10 on Alchemy free tier; default 9)
  fullScanMs?: number; // safety-net + boot full state scan cadence (default 5 min)
  log: (m: string) => void;
};

export function mirrorThawer(cfg: MirrorThawerConfig): { tick: () => Promise<void>; status: () => Record<string, unknown> } {
  const log = cfg.log;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("node:fs") as typeof import("node:fs");
  const statePath = `${cfg.dataDir}/mirror-thaw.json`;
  const SPAN = Math.max(1, Number(cfg.logsSpan ?? 9));
  const FULL_SCAN_MS = Math.max(60_000, Number(cfg.fullScanMs ?? 300_000));

  const rpc = cfg.signer.provider!;
  const mirror = new Contract(cfg.mirrorAddress, MIRROR_ABI, cfg.signer);
  const ackSigner = new Wallet(cfg.ackSignerKey); // no provider — signMessage only, never sends
  const coder = AbiCoder.defaultAbiCoder();

  let lastBlock = 0;
  try {
    if (fs.existsSync(statePath)) {
      const j = JSON.parse(fs.readFileSync(statePath, "utf8")) as { lastBlock?: number };
      if (typeof j.lastBlock === "number" && j.lastBlock >= 0) lastBlock = j.lastBlock;
    }
  } catch (e) {
    throw new Error(`mirror thaw state ${statePath} unreadable — fix/remove before serving: ${String(e)}`);
  }
  const persist = () => {
    const tmp = `${statePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ lastBlock, at: Date.now() }, null, 2));
    fs.renameSync(tmp, statePath); // atomic, same pattern as the other keepers
  };

  // config resolved from chain (lazy; retried until the verifier is wired)
  let CHAIN_ID = 0n;
  let VERIFIER = "";
  let EMITTER = "";
  let ready = false;
  let disabled = false; //     hard-off (signer mismatch): logged once, no gas wasted on reverts
  let warnedUnwired = false;
  let didBootScan = false;
  let lastFullScan = 0;
  let thawedCount = 0;

  // unique, monotonic seq so each ack's vm.hash is globally unique (verifier replay guard). Date-based
  // so it stays unique across restarts too. (Plain Node process — Date.now() is available here.)
  let seqBase = BigInt(Date.now()) * 1000n;
  const nextSeq = () => ++seqBase;

  async function resolveConfig(): Promise<boolean> {
    if (ready) return true;
    if (disabled) return false;
    const wh = (await mirror.getFunction("wormhole")()) as string;
    if (wh === ZeroAddress) {
      if (!warnedUnwired) { log("mirror-thaw: MirrorCard.wormhole is unset — verifier not wired yet; idling."); warnedUnwired = true; }
      return false;
    }
    const em = (await mirror.getFunction("solanaEmitter")()) as string;
    if (em === ZeroHash) {
      if (!warnedUnwired) { log("mirror-thaw: solanaEmitter unset — idling."); warnedUnwired = true; }
      return false;
    }
    // the ack key MUST be the verifier's configured signer, else every settle() reverts "bad ack
    // signer" and cards stay frozen while we burn gas. Fail loud + off instead.
    try {
      const verifier = new Contract(wh, VERIFIER_ABI, rpc);
      const onSigner = (await verifier.getFunction("signer")()) as string;
      if (onSigner.toLowerCase() !== ackSigner.address.toLowerCase()) {
        log(`mirror-thaw: DISABLED — ACK_SIGNER_KEY (${ackSigner.address}) is not the verifier's signer (${onSigner}). Fix the key; not wasting gas on reverting settles.`);
        disabled = true;
        return false;
      }
    } catch (e) {
      // an unexpected wormhole contract without signer() — idle this tick rather than misfire
      log(`mirror-thaw: could not read verifier.signer() (${String(e).slice(0, 80)}) — idling this tick.`);
      return false;
    }
    CHAIN_ID = (await rpc.getNetwork()).chainId;
    VERIFIER = wh;
    EMITTER = em;
    ready = true;
    log(`mirror-thaw: armed — verifier ${VERIFIER}, signer ${ackSigner.address}, chain ${CHAIN_ID}`);
    return true;
  }

  // Domain-separated preimage — MUST match FletcherAckVerifier.parseAndVerifyVM exactly:
  // keccak256(abi.encode(block.chainid, verifier, chain, emitter, seq, payload)), signed EIP-191.
  //
  // THE THAW PAYLOAD IS EXACTLY 33 BYTES AND MUST STAY THAT WAY. FletcherAckVerifierV2 checks
  // `payload.length == 33` for action 1 — not `>= 33`. This keeper is a hot, unattended process
  // that is NOT redeployed atomically with the verifier (the verifier is swapped in by a single
  // setWormhole() call while this keeps running), so a one-byte drift here freezes every card in
  // State.Syncing at cutover. That failure already cost 33 cards once. V2's burn acks DO carry
  // extra fields (deadline + tokenId, 73 bytes) precisely because they are hand-signed with the
  // cold key by scripts/burn-ack.cjs, where there is no live process to break. This keeper never
  // signs a burn ack and must never learn how to. test/ack-verifier-v2.test.cjs greps the
  // literals below to keep this honest.
  async function buildAck(mint: string): Promise<string> {
    const seq = nextSeq();
    const payload = solidityPacked(["uint8", "bytes32"], [ACK_OWNER_SYNCED, mint]);
    const inner = coder.encode(
      ["uint256", "address", "uint16", "bytes32", "uint64", "bytes"],
      [CHAIN_ID, VERIFIER, SOLANA_CHAIN, EMITTER, seq, payload]
    );
    const sig = await ackSigner.signMessage(getBytes(keccak256(inner)));
    return coder.encode(["uint16", "bytes32", "uint64", "bytes", "bytes"], [SOLANA_CHAIN, EMITTER, seq, payload, sig]);
  }

  async function thaw(tokenId: number): Promise<boolean> {
    if (Number(await mirror.getFunction("state")(tokenId)) !== SYNCING) return false; // re-check: may have left Syncing since the scan
    const mint = (await mirror.getFunction("solanaMint")(tokenId)) as string;
    if (mint === ZeroHash) { log(`mirror-thaw: token ${tokenId} has no solanaMint (burned?) — skip`); return false; }
    const tx = await mirror.getFunction("settle")(await buildAck(mint));
    await tx.wait();
    thawedCount += 1;
    log(`mirror-thaw: thawed token ${tokenId} -> Free (tx ${String(tx.hash).slice(0, 14)}…)`);
    return true;
  }

  // Full state scan — the boot backlog catch-up + periodic safety net. Independent of block ranges,
  // so a freeze during ANY downtime is caught. Advances the cursor to head (logs before head are
  // now moot — every current freeze has been handled).
  async function fullScan(head: number): Promise<void> {
    const next = Number(await mirror.getFunction("nextId")());
    let found = 0;
    for (let s = 1; s < next; s += 40) {
      const ids: number[] = [];
      for (let i = s; i < Math.min(s + 40, next); i++) ids.push(i);
      // eslint-disable-next-line no-await-in-loop
      const states = await Promise.all(ids.map((i) => mirror.getFunction("state")(i).then(Number).catch(() => -1)));
      for (let k = 0; k < ids.length; k++) {
        if (states[k] !== SYNCING) continue;
        found += 1;
        // eslint-disable-next-line no-await-in-loop
        try { await thaw(ids[k]!); } catch (e) { log(`mirror-thaw: token ${ids[k]} thaw failed: ${String((e as Error).message ?? e).slice(0, 120)}`); }
      }
    }
    lastFullScan = Date.now();
    lastBlock = head;
    persist();
    if (found) log(`mirror-thaw: full scan cleared ${found} Syncing token(s)`);
  }

  // Fast path — poll OwnerUpdate logs (emitted 1:1 with a freeze) since the cursor, thaw each token
  // still Syncing. Paged for the getLogs cap, like the grail keeper.
  async function logScan(head: number): Promise<void> {
    const from = lastBlock > 0 ? lastBlock + 1 : Math.max(0, head - SPAN);
    if (from > head) return;
    const seen = new Set<number>();
    const filter = mirror.filters.OwnerUpdate!();
    for (let start = from; start <= head; start += SPAN + 1) {
      const end = Math.min(start + SPAN, head);
      // eslint-disable-next-line no-await-in-loop
      const logs = await mirror.queryFilter(filter, start, end);
      for (const ev of logs) seen.add(Number((ev as unknown as { args: unknown[] }).args[0]));
    }
    for (const id of seen) {
      // eslint-disable-next-line no-await-in-loop
      try { await thaw(id); } catch (e) { log(`mirror-thaw: token ${id} thaw failed: ${String((e as Error).message ?? e).slice(0, 120)}`); }
    }
    lastBlock = head;
    persist();
  }

  let busy = false;
  return {
    status: () => ({ ready, disabled, lastBlock, thawedCount, verifier: VERIFIER || undefined }),

    async tick(): Promise<void> {
      if (busy) return; // in-flight latch: the host fires tick() on a bare interval with no await
      busy = true;
      try {
        if (!(await resolveConfig())) return;
        const head = await rpc.getBlockNumber();
        // boot backlog + periodic safety net: a full state scan (block-range-independent), which also
        // advances the cursor to head — so we skip the redundant log pass that same tick.
        if (!didBootScan || Date.now() - lastFullScan >= FULL_SCAN_MS) {
          didBootScan = true;
          await fullScan(head);
          return;
        }
        await logScan(head);
      } catch (e) {
        log(`mirror-thaw: tick error (retry next interval): ${String((e as Error).message ?? e).slice(0, 160)}`);
      } finally {
        busy = false;
      }
    },
  };
}
