// FLETCHER sync keeper — thaws Syncing MirrorCards by submitting FLETCHER-signed acks to
// settle(), via the FletcherAckVerifier wired as MirrorCard.wormhole. THAW-ONLY: it can only
// unfreeze cards (the verifier rejects any burn ack), so this hot key is harmless if leaked.
//
// One-shot unbrick of everything stuck, then (unless ONCE=1) poll forever for new freezes.
// RUN EXACTLY ONE INSTANCE (acks are keyed by a time-based seq; two instances just waste gas).
//
//   RPC_URL           Robinhood Chain RPC
//   MIRROR            MirrorCard address (0x95f075bEcc129c1f410D8221fe4855d13Bf20dBB)
//   VERIFIER          FletcherAckVerifier address (must equal MirrorCard.wormhole on-chain)
//   EMITTER           bytes32 pinned via MirrorCard.setSolanaEmitter (must equal on-chain solanaEmitter)
//   ACK_SIGNER_KEY    private key of the verifier's `signer` (signs thaw acks — the trusted key)
//   SUBMITTER_KEY     funded key that sends settle() txs (settle is permissionless; may equal ACK_SIGNER_KEY if funded)
//   ONCE=1            unbrick current Syncing tokens and exit (default: also poll)
//   POLL_MS           poll interval when looping (default 60000)
//
//   node scripts/sync-keeper.mjs

import { ethers } from "ethers";

const need = (k) => { const v = process.env[k]; if (!v) { console.error(`missing env ${k}`); process.exit(1); } return v; };
const RPC = need("RPC_URL");
const MIRROR = need("MIRROR");
const VERIFIER = need("VERIFIER");
const EMITTER = need("EMITTER");
const SOLANA_CHAIN = 1;
const ACK_OWNER_SYNCED = 1;
const SYNCING = 6;

const provider = new ethers.JsonRpcProvider(RPC);
const ackSigner = new ethers.Wallet(need("ACK_SIGNER_KEY"));
const submitter = new ethers.Wallet(process.env.SUBMITTER_KEY || need("ACK_SIGNER_KEY"), provider);
const coder = ethers.AbiCoder.defaultAbiCoder();
let CHAIN_ID; // set at startup

const mc = new ethers.Contract(MIRROR, [
  "function nextId() view returns (uint256)",
  "function state(uint256) view returns (uint8)",
  "function solanaMint(uint256) view returns (bytes32)",
  "function wormhole() view returns (address)",
  "function solanaEmitter() view returns (bytes32)",
  "function settle(bytes) external",
], submitter);

// Unique, monotonic sequence so each ack's vm.hash is globally unique (replay guard).
let seqBase = BigInt(Date.now()) * 1000n;
const nextSeq = () => ++seqBase;

// Domain-separated preimage — MUST match FletcherAckVerifier.parseAndVerifyVM exactly:
// keccak256(abi.encode(block.chainid, verifier, chain, emitter, seq, payload)).
async function buildAck(mint) {
  const seq = nextSeq();
  const payload = ethers.solidityPacked(["uint8", "bytes32"], [ACK_OWNER_SYNCED, mint]);
  const inner = coder.encode(
    ["uint256", "address", "uint16", "bytes32", "uint64", "bytes"],
    [CHAIN_ID, VERIFIER, SOLANA_CHAIN, EMITTER, seq, payload]
  );
  const sig = await ackSigner.signMessage(ethers.getBytes(ethers.keccak256(inner)));
  return coder.encode(["uint16", "bytes32", "uint64", "bytes", "bytes"], [SOLANA_CHAIN, EMITTER, seq, payload, sig]);
}

async function findSyncing() {
  const next = Number(await mc.nextId());
  const stuck = [];
  for (let s = 1; s < next; s += 40) {
    const ids = []; for (let i = s; i < Math.min(s + 40, next); i++) ids.push(i);
    const states = await Promise.all(ids.map((i) => mc.state(i).then(Number).catch(() => -1)));
    for (let k = 0; k < ids.length; k++) if (states[k] === SYNCING) stuck.push(ids[k]);
  }
  return stuck;
}

async function thaw(tokenId) {
  // re-read state right before acting (it may have left Syncing since the scan)
  if (Number(await mc.state(tokenId)) !== SYNCING) return false;
  const mint = await mc.solanaMint(tokenId);
  if (mint === ethers.ZeroHash) { console.warn(`  token ${tokenId}: no solanaMint (burned?) — skip`); return false; }
  const tx = await mc.settle(await buildAck(mint));
  await tx.wait();
  console.log(`  thawed token ${tokenId}  tx ${tx.hash}`);
  return true;
}

async function sweep() {
  const stuck = await findSyncing();
  console.log(`[${new Date().toISOString()}] Syncing: ${stuck.length}${stuck.length ? " -> " + stuck.join(",") : ""}`);
  let ok = 0;
  for (const id of stuck) {
    try { if (await thaw(id)) ok++; }
    catch (e) { console.error(`  token ${id} FAILED: ${String(e.message || e).slice(0, 160)}`); }
  }
  if (stuck.length > 0 && ok === 0) console.error("ALERT: found stuck tokens but thawed 0 — check EMITTER/VERIFIER/signer wiring");
  return { found: stuck.length, ok };
}

(async () => {
  CHAIN_ID = (await provider.getNetwork()).chainId;
  // Wiring guard: if the on-chain config doesn't match what we sign, every settle() would fail
  // silently (or reject) and cards would stay frozen. Hard-exit instead.
  const onWh = await mc.wormhole();
  const onEm = await mc.solanaEmitter();
  if (onWh.toLowerCase() !== VERIFIER.toLowerCase()) {
    console.error(`WIRING MISMATCH: MirrorCard.wormhole=${onWh} but VERIFIER=${VERIFIER} — did you setWormhole(verifier)?`);
    process.exit(1);
  }
  if (onEm.toLowerCase() !== EMITTER.toLowerCase()) {
    console.error(`WIRING MISMATCH: MirrorCard.solanaEmitter=${onEm} but EMITTER=${EMITTER}`);
    process.exit(1);
  }
  console.log(`sync-keeper  chain=${CHAIN_ID}  mirror=${MIRROR}  verifier=${VERIFIER}  signer=${ackSigner.address}  submitter=${submitter.address}`);

  // CANARY=<tokenId>: thaw exactly one card and exit — the safe first step before the batch.
  if (process.env.CANARY) {
    const id = Number(process.env.CANARY);
    const done = await thaw(id).catch((e) => { console.error(`canary token ${id} FAILED:`, String(e.message || e).slice(0, 160)); return false; });
    console.log(done ? `canary token ${id} thawed OK` : `canary token ${id} not thawed (was it Syncing?)`);
    return;
  }

  const first = await sweep();
  console.log(`initial unbrick: ${first.ok}/${first.found} thawed`);
  if (process.env.ONCE === "1") return;
  const POLL = Number(process.env.POLL_MS || 60000);
  console.log(`polling every ${POLL}ms for new freezes (Ctrl+C to stop)`);
  // eslint-disable-next-line no-constant-condition
  while (true) {
    await new Promise((r) => setTimeout(r, POLL));
    try { await sweep(); } catch (e) { console.error("sweep error:", String(e.message || e).slice(0, 160)); }
  }
})().catch((e) => { console.error("fatal:", e); process.exit(1); });
