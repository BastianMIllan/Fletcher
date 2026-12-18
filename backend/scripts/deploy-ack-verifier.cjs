// =====================================================================================
// ACK VERIFIER CUTOVER RUNBOOK — deploys FletcherAckVerifierV2 and PRINTS the ordered
// swap into MirrorCard.wormhole(). It EXECUTES NO CUTOVER CALL on a live network, ever.
//
//   Plan only (reads chain, prints):
//     MIRROR=0x95f075bEcc129c1f410D8221fe4855d13Bf20dBB BURN_SIGNER=0x... \
//       npx hardhat run scripts/deploy-ack-verifier.cjs --network robinhood
//
//   Deploy the verifier (the ONLY tx this script may send on mainnet):
//     DEPLOY=1 BURN_SIGNER=0x... \
//       npx hardhat run scripts/deploy-ack-verifier.cjs --network robinhood
//
//   Plan the cutover for an already-deployed V2:
//     VERIFIER_ADDR=0x... BURN_SIGNER=0x... \
//       npx hardhat run scripts/deploy-ack-verifier.cjs --network robinhood
//
//   REHEARSE THE WHOLE THING against an anvil fork of Robinhood Chain (executes everything —
//   deploy, setWormhole, a real thaw, and the rollback — against real mainnet state):
//     anvil --fork-url $ROBINHOOD_RPC --port 8546 --chain-id 4663      # in another terminal
//     FORK_RH=1 BURN_SIGNER=0x... \
//       npx hardhat run scripts/deploy-ack-verifier.cjs --network robinhoodFork
//
//   It MUST be anvil, not hardhat's own fork engine: hardhat ignores `networks.hardhat.chains`
//   when executing on a forked block, so every eth_call against the real MirrorCard fails with
//   "No known hardfork … in chain with id 4663". Same reason scripts/sim-anvil.cjs exists.
//
//   Local dry run with no chain at all (stands up a throwaway MirrorCard + incumbent):
//     npx hardhat run scripts/deploy-ack-verifier.cjs
//
//   ...and the same walkthrough with the rehearsal EXECUTED against that synthetic world —
//   no anvil, no RPC, no real state, but the identical rehearsal code path:
//     REHEARSE=1 DEPLOY=1 npx hardhat run scripts/deploy-ack-verifier.cjs
//
// -------------------------------------------------------------------------------------
// WHY THIS SCRIPT EXISTS: the naive cutover freezes every card in flight, forever.
// -------------------------------------------------------------------------------------
// The verifier's address is INSIDE the signed digest:
//
//     inner = abi.encode(block.chainid, address(this), chain, emitter, seq, payload)
//                                       ^^^^^^^^^^^^^
//
// so an ack signed for verifier A recovers a garbage address when checked by verifier B.
// `setWormhole(V2)` therefore invalidates, atomically and permanently, every ack the keeper
// is about to produce — unless the keeper is signing against V2's address too.
//
// It will not be, because BOTH keepers cache the verifier for their process lifetime:
//
//   src/mirror-thaw.ts       resolveConfig() reads MirrorCard.wormhole() ONCE and latches
//                            `ready = true`; VERIFIER is never re-read while the worker lives.
//   scripts/sync-keeper.mjs  takes VERIFIER from env and only compares it to wormhole() at boot.
//
// A worker that keeps running across the swap signs against V1 forever. Every settle() reverts
// "bad ack signer", the keeper logs a failure per card per tick, and every card in State.Syncing
// stays frozen with no admin unlock. THAT IS THE FAILURE THAT BRICKED 33 CARDS. It is not a
// theoretical ordering nit; it is the same bug wearing a different hat.
//
// The swap window itself is safe: a card that freezes while the keeper is DOWN is picked up by
// the restarted keeper's boot full-scan (mirror-thaw.ts `didBootScan` -> fullScan, which is
// block-range-independent precisely so downtime cannot lose a freeze). Stopping the keeper costs
// minutes of latency. Not stopping it costs cards.
//
// -------------------------------------------------------------------------------------
// THE PREFLIGHT THAT MATTERS MOST: thawSigner
// -------------------------------------------------------------------------------------
// V2 is constructed with an explicit `thawSigner_`. If that address is not the key the running
// keeper actually signs with, the cutover succeeds, nothing reverts at swap time, and thaws stop
// dead the next time a card freezes — a silent, delayed brick that looks like an RPC problem for
// however long it takes someone to read a log. So this script reads the LIVE verifier
// (MirrorCard.wormhole()), calls its `signer()`, and refuses to plan a cutover whose thawSigner
// differs. There is no override for that check.
//
// -------------------------------------------------------------------------------------
// Env:
//   MIRROR / MIRROR_ADDR   live MirrorCard          (default 0x95f0…0dBB)
//   BURN_SIGNER            the COLD burn key        [REQUIRED — no safe default exists]
//   THAW_SIGNER            hot keeper ack key       (default: adopted from the live verifier)
//   OWNER                  MirrorCard owner         (default 0x6425…9760)
//   VERIFIER_ADDR          an already-deployed V2   (skips deployment)
//   CONSISTENCY            setWormhole's 2nd arg    (default: MirrorCard.consistencyLevel())
//   DEPLOY=1               opt in to sending the deploy tx
//   BURN_SIGNER_USED=1     acknowledge a burnSigner that already has transaction history
//   SCAN=0 / SCAN_MAX      skip / bound the Syncing-queue scan (default bound 1200 ids)
//   FORK_RH=1              rehearsal mode; requires --network robinhoodFork (an anvil fork)
//   FORK_RPC               where that anvil is listening   (default http://127.0.0.1:8546)
//   REHEARSE=1             run the rehearsal against the LOCAL synthetic world (local nets only)
//   ACK_SIGNER_KEY         rehearsal only: the REAL hot key, for a true end-to-end thaw. Without
//                          it the rehearsal substitutes a throwaway signer on the fork and says so.
// =====================================================================================

const { ethers, network } = require("hardhat");

const LIVE_MIRROR = "0x95f075bEcc129c1f410D8221fe4855d13Bf20dBB";
const MIRROR_OWNER = "0x6425615B5d011d04F71E353e9Cce6dF61C549760";
const RPC = "--rpc-url $ROBINHOOD_RPC --private-key $ROBINHOOD_PRIVATE_KEY";
const SOLANA_CHAIN = 1; // MirrorCard.SOLANA_CHAIN_ID
const ACK_OWNER_SYNCED = 1;
const FREE = 1, SYNCING = 6;
const STATE = ["None", "Free", "ListedBase", "ListedCC", "Redeeming", "SellingToScalpers", "Syncing"];

// The one function we need off the INCUMBENT verifier. V1's source is not in this repo (it was
// deployed from the pre-audit tree), so it is reached by ABI, not by artifact.
const V1_ABI = ["function signer() view returns (address)"];

const line = (c = "=") => console.log(c.repeat(88));
const log = (k, v) => console.log(`  ${String(k).padEnd(22)} ${v}`);
const eq = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();
const isLocal = () => network.name === "hardhat" || network.name === "localhost";
const isFork = () => !!process.env.FORK_RH;

/// The rehearsal has to run somewhere that can EXECUTE against real Robinhood Chain state, and
/// hardhat's in-process fork provably cannot: it drops `networks.hardhat.chains` when executing
/// on a forked block, so the very first eth_call into MirrorCard dies with "No known hardfork …
/// in chain with id 4663". Catch that here and hand over the anvil recipe, rather than letting
/// an operator meet that error mid-cutover and conclude the fork is fine but the script is broken.
function assertForkTargetIsUsable() {
  if (network.name === "hardhat") {
    throw new Refusal(
      `FORK_RH=1 needs an ANVIL fork, and this is hardhat's in-process fork (--network was not given).\n\n` +
        `    1) in another terminal:\n` +
        `         anvil --fork-url $ROBINHOOD_RPC --port 8546 --chain-id 4663\n` +
        `    2) then re-run this with the fork network:\n` +
        `         FORK_RH=1 BURN_SIGNER=${process.env.BURN_SIGNER || "0x…"} \\\n` +
        `           npx hardhat run scripts/deploy-ack-verifier.cjs --network robinhoodFork\n\n` +
        `  Why: hardhat's fork engine ignores its own \`chains\` hardfork hints when executing on a\n` +
        `  forked block, so every call against the live MirrorCard reverts with "No known hardfork\n` +
        `  … in chain with id 4663". anvil auto-detects the schedule. This is the same limitation\n` +
        `  scripts/sim-anvil.cjs was written around for Base and BSC.\n\n` +
        `  --chain-id 4663 matters: block.chainid is a field of the ack digest, so a fork that\n` +
        `  renumbered itself would rehearse a different domain separator than mainnet uses.`
    );
  }
}

/** Refusal that reads as a runbook stop, not a stack trace. */
class Refusal extends Error {}

// ---------------------------------------------------------------------------------------
// PREFLIGHT — every check that, if skipped, produces a silent failure after the swap.
// Returns the resolved plan. Throws Refusal rather than warning: this cutover has one
// blast radius and it is "every card that freezes from now on".
// ---------------------------------------------------------------------------------------
async function preflight(mirror, mirrorAddr, deployer) {
  line();
  console.log("PREFLIGHT");
  line();

  // ---- 1. the MirrorCard is real -----------------------------------------------------
  const code = await ethers.provider.getCode(mirrorAddr);
  if (code === "0x") {
    throw new Refusal(
      `no contract code at MIRROR ${mirrorAddr} on network "${network.name}". Every call against it ` +
        `would return zero and this script would happily "verify" a cutover against nothing. ` +
        `Check MIRROR and the network.`
    );
  }
  log("MirrorCard", `${mirrorAddr}  (${(code.length - 2) / 2} bytes of code)`);

  // ---- 2. the wiring MirrorCard already has ------------------------------------------
  let owner, consistency, emitter, nextId, v1Addr;
  try {
    [owner, consistency, emitter, nextId, v1Addr] = await Promise.all([
      mirror.owner(),
      mirror.consistencyLevel(),
      mirror.solanaEmitter(),
      mirror.nextId(),
      mirror.wormhole(),
    ]);
  } catch (e) {
    throw new Refusal(`${mirrorAddr} does not answer the MirrorCard ABI (${String(e.message || e).slice(0, 120)})`);
  }
  log("owner", owner);
  log("consistencyLevel", consistency);
  log("solanaEmitter", emitter);
  log("nextId", `${nextId}  (${nextId - 1n} mirrors ever minted)`);

  if (emitter === ethers.ZeroHash) {
    throw new Refusal(
      "MirrorCard.solanaEmitter is unset. settle() reverts 'emitter unset' regardless of which " +
        "verifier is wired, so the cutover could not be verified even if it worked. Set the emitter first."
    );
  }
  if (!eq(owner, process.env.OWNER || MIRROR_OWNER)) {
    console.log(`  NOTE: MirrorCard.owner() is ${owner}, not the expected ${process.env.OWNER || MIRROR_OWNER}.`);
    console.log("        The cutover calls below are onlyOwner — they must be sent from THAT address.");
  }
  if (deployer.address === ethers.ZeroAddress) {
    console.log("  NOTE: no signer configured — read-only plan. Nothing can be deployed from this run.");
  } else if (!eq(owner, deployer.address)) {
    console.log(`  NOTE: this signer (${deployer.address}) is NOT the MirrorCard owner, so it could not`);
    console.log("        execute the cutover even if this script tried to. It only deploys and prints.");
  }

  // ---- 3. the LIVE verifier, and the thaw signer it actually enforces -----------------
  if (v1Addr === ethers.ZeroAddress) {
    throw new Refusal(
      "MirrorCard.wormhole() is the zero address — there is no incumbent verifier to read the live " +
        "thaw signer from, which is the check this entire preflight is built around. If the collection " +
        "is genuinely unwired, this is a first wiring and not a cutover: set THAW_SIGNER deliberately, " +
        "confirm it against the keeper's ACK_SIGNER_KEY by hand, and wire it with setWormhole."
    );
  }
  log("incumbent verifier", `${v1Addr}  (V1 — this is what gets replaced)`);

  let liveThawSigner;
  try {
    liveThawSigner = await new ethers.Contract(v1Addr, V1_ABI, ethers.provider).signer();
  } catch (e) {
    throw new Refusal(
      `could not read signer() off the incumbent verifier ${v1Addr} (${String(e.message || e).slice(0, 100)}). ` +
        `Without it there is no way to prove the new thawSigner matches the running keeper, and a ` +
        `mismatch is a SILENT brick: the swap succeeds and thaws stop the next time a card freezes.`
    );
  }
  log("live thaw signer", `${liveThawSigner}  (read from V1.signer())`);

  // ---- 4. thawSigner: assert, or adopt from chain -------------------------------------
  // Adopting is the provably-correct default; asserting is for an operator who typed one in.
  let thawSigner = process.env.THAW_SIGNER;
  if (!thawSigner) {
    thawSigner = liveThawSigner;
    console.log("  THAW_SIGNER not given — ADOPTED FROM CHAIN (the only value guaranteed to match the keeper).");
  } else {
    if (!ethers.isAddress(thawSigner)) throw new Refusal(`THAW_SIGNER "${thawSigner}" is not an address`);
    if (!eq(thawSigner, liveThawSigner)) {
      throw new Refusal(
        `THAW_SIGNER MISMATCH — refusing to deploy.\n\n` +
          `    you passed:        ${thawSigner}\n` +
          `    V1.signer() is:    ${liveThawSigner}\n\n` +
          `  The running keeper signs with the key behind V1.signer(). If V2 is constructed with a\n` +
          `  different thawSigner, the cutover LOOKS FINE — setWormhole succeeds, nothing reverts,\n` +
          `  no alert fires — and then the next card to freeze never thaws, because every settle()\n` +
          `  reverts "bad ack signer". Cards accumulate in State.Syncing with no admin unlock while\n` +
          `  the failure reads like an RPC problem.\n\n` +
          `  If you are ROTATING the key, do not do it here. Deploy V2 with the CURRENT signer, cut\n` +
          `  over, confirm thaws work, and then rotate deliberately with V2.setThawSigner(new)\n` +
          `  followed by a keeper restart carrying the new ACK_SIGNER_KEY. One risky change at a time.`
      );
    }
    console.log("  THAW_SIGNER matches V1.signer() — the keeper will keep signing valid acks. OK");
  }

  // ---- 5. burnSigner: a genuinely cold, genuinely separate key ------------------------
  const burnSigner = process.env.BURN_SIGNER;
  if (!burnSigner) {
    throw new Refusal(
      "BURN_SIGNER is required and has no default. It is the key that can DESTROY a mirror — and " +
        "therefore a holder's claim on a real graded card. Generate it offline, on a machine that is " +
        "not this one, and pass only its address."
    );
  }
  if (!ethers.isAddress(burnSigner)) throw new Refusal(`BURN_SIGNER "${burnSigner}" is not an address`);
  if (burnSigner === ethers.ZeroAddress) throw new Refusal("BURN_SIGNER is the zero address");
  if (eq(burnSigner, thawSigner)) {
    throw new Refusal(
      "BURN_SIGNER equals the thaw signer. The separation IS the security property: with one key, a " +
        "leaked always-on server key burns cards. The constructor refuses this too ('signers must differ') " +
        "— this check just refuses it before you spend the gas."
    );
  }
  // The cold key must not be any key that lives on a server, in this .env, or on this laptop.
  for (const [label, addr] of [
    ["the MirrorCard owner/operator EOA", owner],
    ["this deployer signer", deployer.address],
    ["MirrorCard itself", mirrorAddr],
    ["the incumbent verifier", v1Addr],
  ]) {
    if (eq(burnSigner, addr)) {
      throw new Refusal(
        `BURN_SIGNER is ${label} (${addr}). That key is hot — it is loaded in this process, or it pays ` +
          `gas, or it is a contract. A cold burn key that shares a home with an operational key is not ` +
          `a cold burn key; it is a second name for the same blast radius.`
      );
    }
  }

  const [burnCode, burnNonce, burnBal] = await Promise.all([
    ethers.provider.getCode(burnSigner),
    ethers.provider.getTransactionCount(burnSigner),
    ethers.provider.getBalance(burnSigner),
  ]);
  if (burnCode !== "0x") {
    throw new Refusal(
      `BURN_SIGNER ${burnSigner} has contract code on this chain. The verifier recovers an EIP-191 ECDSA ` +
        `signature, which a contract cannot produce — every burn ack would be rejected and the burn path ` +
        `would be dead on arrival. (ERC-1271 is not implemented; adding it would be a new audit.)`
    );
  }
  log("burn signer", burnSigner);
  log("  nonce / balance", `${burnNonce} / ${ethers.formatEther(burnBal)} ETH`);

  if (burnNonce !== 0) {
    line("!");
    console.log("LOUD WARNING — BURN_SIGNER IS NOT A FRESH KEY");
    line("!");
    console.log(`  ${burnSigner} has sent ${burnNonce} transaction(s) on chain ${(await ethers.provider.getNetwork()).chainId}.`);
    console.log("");
    console.log("  A cold burn key should have NO history anywhere. History means the key has been loaded");
    console.log("  into a signer, on some machine, to pay gas — which is the one thing it must never do.");
    console.log("  It also means the address is already linked to whatever else that key has touched, so");
    console.log("  the burn authority is no longer an anonymous, single-purpose credential.");
    console.log("");
    console.log("  This is a WARNING and not an automatic refusal because a legitimate re-run of a cold");
    console.log("  key that has already been used for exactly one deliberate burn will land here too.");
    console.log("  If that is what this is, say so explicitly:");
    console.log("      BURN_SIGNER_USED=1 <the same command again>");
    line("!");
    if (!process.env.BURN_SIGNER_USED) {
      throw new Refusal(
        `BURN_SIGNER has ${burnNonce} transaction(s) of history. Use a fresh offline key, or re-run with ` +
          `BURN_SIGNER_USED=1 to record that you looked at this and meant it.`
      );
    }
    console.log("  BURN_SIGNER_USED=1 — acknowledged, continuing with a used key.\n");
  } else {
    console.log("  burn signer has no transaction history on this chain — consistent with a fresh cold key. OK");
  }

  const consistencyLevel = process.env.CONSISTENCY !== undefined ? Number(process.env.CONSISTENCY) : Number(consistency);
  if (!Number.isInteger(consistencyLevel) || consistencyLevel < 0 || consistencyLevel > 255) {
    throw new Refusal(`CONSISTENCY must be a uint8; got "${process.env.CONSISTENCY}"`);
  }
  if (consistencyLevel !== Number(consistency)) {
    console.log(`  NOTE: CONSISTENCY=${consistencyLevel} differs from the live ${consistency}. setWormhole sets BOTH`);
    console.log("        the verifier and the consistency level — pass the live value unless you mean to change it.");
  }

  console.log("\n  PREFLIGHT OK — every check that guards a silent post-cutover failure has passed.\n");
  return { owner, v1Addr, thawSigner, burnSigner, emitter, nextId, consistencyLevel };
}

// ---------------------------------------------------------------------------------------
// The Syncing queue — what is in flight right now, and which token the VERIFY step can use.
// Bounded and skippable: on a slow RPC this is `nextId` state() calls.
// ---------------------------------------------------------------------------------------
async function scanSyncing(mirror, nextId) {
  if (process.env.SCAN === "0") return null;
  const max = Number(process.env.SCAN_MAX || 1200);
  const last = Math.min(Number(nextId), max + 1);
  if (Number(nextId) > last) {
    console.log(`  (scan bounded to ids 1..${last - 1} of ${Number(nextId) - 1}; raise SCAN_MAX to widen)`);
  }
  const found = [];
  try {
    for (let s = 1; s < last; s += 40) {
      const ids = [];
      for (let i = s; i < Math.min(s + 40, last); i++) ids.push(i);
      // eslint-disable-next-line no-await-in-loop
      const states = await Promise.all(ids.map((i) => mirror.state(i).then(Number).catch(() => -1)));
      for (let k = 0; k < ids.length; k++) if (states[k] === SYNCING) found.push(ids[k]);
    }
  } catch (e) {
    console.log(`  (Syncing scan aborted: ${String(e.message || e).slice(0, 90)} — set SCAN=0 to skip it)`);
    return null;
  }
  return found;
}

function reportSyncing(found) {
  if (found === null) return;
  log("Syncing right now", found.length === 0 ? "0 (queue is clear)" : `${found.length} -> ${found.slice(0, 10).join(",")}${found.length > 10 ? ",…" : ""}`);
  if (found.length > 0) {
    console.log("        Let the keeper drain this to 0 BEFORE you stop it. Cards that freeze during the");
    console.log("        swap window are fine — the restarted keeper's boot full-scan sweeps them up — but");
    console.log("        a clear queue makes step 5's verification unambiguous instead of a guess.");
  }
}

// ---------------------------------------------------------------------------------------
// THE PRINTED CUTOVER. Nothing here is executed on a live network.
// ---------------------------------------------------------------------------------------
function printCutover(mirrorAddr, plan, v2Addr, syncing) {
  const { v1Addr, owner, thawSigner, burnSigner, emitter, consistencyLevel } = plan;
  const canary = syncing && syncing.length ? syncing[0] : "<a tokenId in State.Syncing>";

  console.log("");
  line();
  console.log(`CUTOVER — run these as the MirrorCard OWNER (${owner}).`);
  console.log("IN THIS ORDER. Step 1 is not optional and is not a formality.");
  line();
  console.log(`\n  MirrorCard:      ${mirrorAddr}`);
  console.log(`  V1 (outgoing):   ${v1Addr}`);
  console.log(`  V2 (incoming):   ${v2Addr}`);
  console.log(`  thaw signer:     ${thawSigner}   (unchanged — the keeper keeps working)`);
  console.log(`  burn signer:     ${burnSigner}   (COLD — new capability)\n`);

  console.log("  1) STOP THE THAW KEEPER. FIRST. BEFORE ANY OTHER STEP.");
  console.log("");
  console.log("       There are TWO processes that sign thaw acks and BOTH must be down:");
  console.log("         a. the worker's in-process keeper (src/mirror-thaw.ts) — stop the worker");
  console.log("            service itself (Render: suspend the backend service, or scale to 0).");
  console.log("         b. any standalone scripts/sync-keeper.mjs poller — Ctrl+C / kill it.");
  console.log("");
  console.log("       WHY THIS IS FIRST — this is the whole reason the script exists:");
  console.log("       the verifier's address is a field of the signed digest");
  console.log("           inner = abi.encode(chainid, VERIFIER, chain, emitter, seq, payload)");
  console.log("       and both keepers cache it for their process lifetime — mirror-thaw.ts latches");
  console.log("       `ready` after one resolveConfig() and never re-reads MirrorCard.wormhole();");
  console.log("       sync-keeper.mjs takes VERIFIER from env and only checks it at boot.");
  console.log("");
  console.log("       So a keeper left running across the swap signs against V1's address FOREVER.");
  console.log("       V2 recovers a different address from that signature, returns \"bad ack signer\",");
  console.log("       and every settle() reverts. Cards pile up in State.Syncing — which has NO admin");
  console.log("       unlock — while the logs look like an RPC flake. THIS IS THE FAILURE THAT BRICKED");
  console.log("       33 CARDS. The keeper being down for the swap window costs minutes of latency:");
  console.log("       mirror-thaw's boot full-scan is block-range-independent and sweeps up every");
  console.log("       freeze that happened while it was gone.");
  console.log("");
  console.log("       Confirm it is actually DOWN before continuing — not just that the dashboard says");
  console.log("       'suspended'. The worker answers GET /health while it lives:");
  console.log(`           curl -s $WORKER_URL/health`);
  console.log("       A connection refused / 502 is the proof. A 200 means it is still up and still");
  console.log("       signing, whatever the dashboard claims.\n");

  console.log("  2) point MirrorCard at V2");
  console.log(`       mirror.setWormhole("${v2Addr}", ${consistencyLevel})`);
  console.log(`       cast send ${mirrorAddr} "setWormhole(address,uint8)" ${v2Addr} ${consistencyLevel} ${RPC}`);
  console.log("       NOTE setWormhole sets the consistency level TOO — the value above is the live one,");
  console.log("       re-sent unchanged. Verify immediately:");
  console.log(`       cast call ${mirrorAddr} "wormhole()(address)" --rpc-url $ROBINHOOD_RPC   # -> ${v2Addr}`);
  console.log(`       cast call ${v2Addr} "signer()(address)" --rpc-url $ROBINHOOD_RPC          # -> ${thawSigner}`);
  console.log(`       cast call ${v2Addr} "mirror()(address)" --rpc-url $ROBINHOOD_RPC          # -> ${mirrorAddr}\n`);

  console.log("  3) RESTART THE THAW KEEPER");
  console.log("       a. the worker: no config change needed — mirror-thaw.ts resolves VERIFIER from");
  console.log("          MirrorCard.wormhole() at boot, so a plain restart picks up V2.");
  console.log("       b. the standalone poller pins VERIFIER from ENV and exits on a mismatch, so its");
  console.log("          env MUST be updated or it will refuse to start (by design):");
  console.log(`             VERIFIER=${v2Addr}`);
  console.log("       Both keepers hard-stop rather than sign against the wrong verifier. If one starts");
  console.log("       quietly and thaws nothing, that is the mismatch — do not 'fix' it by removing the check.\n");

  console.log("  4) PROVE THE WORKER KEEPER RE-ARMED ON V2 — do not infer it from 'the deploy went green'.");
  console.log("");
  console.log("       This is its own step because 'the service restarted' and 'the keeper is armed on");
  console.log("       V2' are different facts. The keeper resolves its verifier LAZILY, on the first");
  console.log("       tick, and latches it: a worker that boots while the RPC is flaky, or with");
  console.log("       ACK_SIGNER_KEY unset, or against a verifier whose signer() does not match the");
  console.log("       key, comes up perfectly healthy and thaws nothing. Read the armed verifier back.");
  console.log("");
  console.log("       MACHINE-READABLE — GET /health carries the keeper's own status():");
  console.log("           curl -s $WORKER_URL/health | jq .keepers.mirrorThaw");
  console.log("       Expect, once the first tick has run (<= 45s after boot):");
  console.log("           {");
  console.log("             \"ready\": true,          // resolveConfig() succeeded and latched");
  console.log("             \"disabled\": false,      // true => ACK_SIGNER_KEY is not V2.signer()");
  console.log(`             "verifier": "${v2Addr}",`);
  console.log("             \"lastBlock\": <recent>,  // cursor is advancing");
  console.log("             \"thawedCount\": <n>      // acks accepted since THIS process booted");
  console.log("           }");
  console.log("       THE FIELD THAT MATTERS IS `verifier`. If it still reads");
  console.log(`           ${v1Addr}`);
  console.log("       the process never restarted and is signing V1-addressed acks that V2 rejects —");
  console.log("       stop and restart it before any card freezes. `\"ready\": false` means it has not");
  console.log("       resolved yet (or MirrorCard.wormhole()/solanaEmitter reads unset); `\"disabled\":");
  console.log("       true` means the key/signer mismatch, which is the SILENT brick the preflight");
  console.log("       exists to prevent. `keepers.mirrorThaw` MISSING entirely => the keeper was never");
  console.log("       constructed at all, i.e. ACK_SIGNER_KEY is not set in this deploy's environment.");
  console.log("");
  console.log("       IN THE LOGS — the same fact, if /health is unreachable (older build, private");
  console.log("       network, keeper run standalone). mirror-thaw prints EXACTLY ONE line when it arms,");
  console.log("       from src/mirror-thaw.ts, and it names the verifier it latched:");
  console.log("");
  console.log(`           mirror-thaw: armed — verifier ${v2Addr}, signer ${thawSigner}, chain <chainid>`);
  console.log("");
  console.log("       (em dash, lower-case, one line — grep for `mirror-thaw: armed`.) It is printed");
  console.log("       ONCE PER PROCESS, on the first successful resolveConfig(), so it must appear AFTER");
  console.log("       the restart's boot banner. An armed line naming V1 is the failure. The other lines");
  console.log("       that mean 'not armed', verbatim:");
  console.log("           mirror-thaw: MirrorCard.wormhole is unset — verifier not wired yet; idling.");
  console.log("           mirror-thaw: solanaEmitter unset — idling.");
  console.log("           mirror-thaw: DISABLED — ACK_SIGNER_KEY (0x…) is not the verifier's signer (0x…). …");
  console.log("       and the line that proves it is actually working, one per card:");
  console.log("           mirror-thaw: thawed token <id> -> Free (tx 0x…)");
  console.log("       Absence of `mirror-thaw: armed` after a restart is NOT 'probably fine, nothing to");
  console.log("       do' — the keeper only arms on a tick, and every tick that does not arm is a card");
  console.log("       that will not thaw.\n");

  console.log("  5) VERIFY — thaw ONE real card end to end. Not a call, not a simulation: a settle().");
  console.log(`       target: token ${canary}${syncing && syncing.length ? "  (currently Syncing — read live just now)" : ""}`);
  if (!syncing || !syncing.length) {
    console.log("       Nothing is Syncing right now. Either wait for organic traffic (any gift/buy/");
    console.log("       buyback return freezes a card), or make one deliberately: gift a TREASURY-held");
    console.log("       mirror to a second treasury address — that transfer sets State.Syncing.");
  }
  console.log("");
  console.log("       RPC_URL=$ROBINHOOD_RPC \\");
  console.log(`         MIRROR=${mirrorAddr} \\`);
  console.log(`         VERIFIER=${v2Addr} \\`);
  console.log(`         EMITTER=${emitter} \\`);
  console.log("         ACK_SIGNER_KEY=$ACK_SIGNER_KEY \\");
  console.log(`         CANARY=${canary} \\`);
  console.log("         node scripts/sync-keeper.mjs");
  console.log("");
  console.log(`       then:  cast call ${mirrorAddr} "state(uint256)(uint8)" ${canary} --rpc-url $ROBINHOOD_RPC`);
  console.log("       MUST read 1 (Free). If it still reads 6 (Syncing), the ack was rejected — read the");
  console.log("       revert reason from the failed tx and ROLL BACK (below) rather than debugging live.");
  console.log("");
  console.log("       Only after this passes is the burn path usable at all:");
  console.log("         MINT=0x… npx hardhat run scripts/burn-ack.cjs --network robinhood   # prepare only");
  console.log("       (and that script refuses to submit anything the verifier would reject.)\n");

  line("-");
  console.log("ROLLBACK — V1 is untouched and setWormhole has no one-shot guard.");
  line("-");
  console.log("");
  console.log("  setWormhole is a plain owner-settable pointer (MirrorCard.sol:151):");
  console.log("      function setWormhole(address w, uint8 cl) external onlyOwner {");
  console.log("          wormhole = IWormhole(w); consistencyLevel = cl; ... }");
  console.log("  no `require(wormhole == address(0))`, no initializer, no timelock. Pointing it back at");
  console.log("  V1 restores the PREVIOUS BEHAVIOUR EXACTLY, because nothing about V1 changed: it was");
  console.log("  never called during the swap, holds no state that moved, and its signer is the same key.");
  console.log("");
  console.log("  Roll back in the same shape as the cutover — the keeper cache problem is symmetric:");
  console.log("");
  console.log("    R1) stop both keepers (same reason as step 1, in reverse: a keeper armed on V2 signs");
  console.log("        against V2's address and V1 will reject every one of those acks)");
  console.log(`    R2) cast send ${mirrorAddr} "setWormhole(address,uint8)" ${v1Addr} ${consistencyLevel} ${RPC}`);
  console.log(`    R3) restart the keepers (standalone poller back to VERIFIER=${v1Addr})`);
  console.log(`    R4) re-read the armed verifier (step 4) — /health keepers.mirrorThaw.verifier and`);
  console.log(`        the "mirror-thaw: armed" log line must BOTH now name ${v1Addr}`);
  console.log("    R5) thaw one card, exactly as in step 5, to prove V1 is serving again");
  console.log("");
  console.log("  What rolling back costs: the burn path. Any V2 burn ack signed in the meantime is dead");
  console.log("  (its digest names V2's address) — which is the correct outcome, not a loss: burn acks");
  console.log("  are hand-made one at a time and there is never a queue of them. Nothing else regresses.");
  console.log("  Cards burned while V2 was live stay burned; MirrorCard state is not the verifier's.");
  console.log("");
  console.log("  What rolling back does NOT need: no migration, no re-mint, no replay. Acks are pinned to");
  console.log("  a verifier address, so no ack ever crosses the boundary in either direction.");
  console.log("");
  line("-");
  console.log("DO NOT, EVER:");
  console.log("  - run setWormhole while a keeper is up (see step 1 — this is the 33-card failure)");
  console.log("  - deploy V2 with a thawSigner you did not read off the live V1.signer()");
  console.log("  - put the burn key anywhere near a server, a .env, or this machine");
  console.log("  - 45 of these mirrors are USER-BACKED customer property, and 101 more phantoms sit in");
  console.log("    user hands where only the holder can reach them. A frozen card is someone else's.");
  line("-");
}

// ---------------------------------------------------------------------------------------
// FORK REHEARSAL — the same runbook, EXECUTED, against real Robinhood Chain state.
// Everything here is local to the fork. It cannot touch mainnet.
// ---------------------------------------------------------------------------------------
async function rehearse(mirror, mirrorAddr, plan, v2, v2Addr, synthetic) {
  const { v1Addr, owner, emitter, consistencyLevel, thawSigner } = plan;
  // anvil aliases the hardhat_* cheat codes, but not every build does; fall back to anvil_* so a
  // rehearsal never dies on the node's choice of namespace.
  const rpc = async (m, p = []) => {
    try {
      return await ethers.provider.send(m, p);
    } catch (e) {
      if (!m.startsWith("hardhat_")) throw e;
      return ethers.provider.send(m.replace("hardhat_", "anvil_"), p);
    }
  };
  const coder = ethers.AbiCoder.defaultAbiCoder();
  const chainId = (await ethers.provider.getNetwork()).chainId;
  const results = [];
  const check = (label, ok, detail = "") => {
    results.push({ label, ok });
    console.log(`  [${ok ? "PASS" : "FAIL"}] ${label}${detail ? " — " + detail : ""}`);
  };
  // Surface the REASON STRING, not the wrapper. "reverted with reason string" tells an operator
  // nothing; "bad ack signer" is the whole point of the check.
  const reverted = async (p) => {
    try { await p; return null; } catch (e) {
      const m = String(e.reason || e.shortMessage || e.message || e);
      return e.reason ? `reverted: ${e.reason}` : m;
    }
  };

  console.log("");
  line();
  console.log(synthetic
    ? "REHEARSAL — executing the full cutover on a SYNTHETIC local world"
    : "REHEARSAL — executing the full cutover on an ANVIL FORK of Robinhood Chain");
  line();
  console.log(synthetic
    ? "  Throwaway contracts, invented state. This proves the CODE PATH and the ordering; it says\n  nothing about mainnet. Rehearse on the anvil fork before you touch the real chain.\n"
    : "  Real mainnet state, local execution. Nothing here reaches the live chain.\n");

  // ---- impersonate the owner (the only account that can call setWormhole) -------------
  await rpc("hardhat_impersonateAccount", [owner]);
  await rpc("hardhat_setBalance", [owner, "0x21E19E0C9BAB2400000"]);
  const ownerSigner = await ethers.getSigner(owner);
  const mirrorAsOwner = mirror.connect(ownerSigner);
  const [funded] = await ethers.getSigners(); // pays for settle(); settle is permissionless

  // ---- the hot key. Real if we were given it; otherwise a labelled substitution. ------
  let ackKey;
  let substituted = false;
  if (process.env.ACK_SIGNER_KEY) {
    ackKey = new ethers.Wallet(process.env.ACK_SIGNER_KEY);
    if (!eq(ackKey.address, thawSigner)) {
      throw new Refusal(`ACK_SIGNER_KEY is ${ackKey.address} but the thaw signer is ${thawSigner} — the rehearsal would prove the wrong thing`);
    }
    check("ACK_SIGNER_KEY is the live thaw signer", true, ackKey.address);
  } else {
    ackKey = ethers.Wallet.createRandom();
    substituted = true;
    await (await v2.connect(ownerSigner).setThawSigner(ackKey.address)).wait();
    console.log("  REHEARSAL SUBSTITUTION — ACK_SIGNER_KEY was not provided, so this rehearsal's V2 had its");
    console.log(`  thawSigner rewritten to a throwaway wallet (${ackKey.address}) so an ack can actually be`);
    console.log("  signed here. Everything else is real. This proves the PATH, not the production key —");
    console.log("  re-run with ACK_SIGNER_KEY set for a true end-to-end rehearsal.\n");
  }

  const buildAck = async (mint, verifierAddr, seq) => {
    const payload = ethers.solidityPacked(["uint8", "bytes32"], [ACK_OWNER_SYNCED, mint]);
    const inner = coder.encode(
      ["uint256", "address", "uint16", "bytes32", "uint64", "bytes"],
      [chainId, verifierAddr, SOLANA_CHAIN, emitter, seq, payload]
    );
    const sig = await ackKey.signMessage(ethers.getBytes(ethers.keccak256(inner)));
    return coder.encode(["uint16", "bytes32", "uint64", "bytes", "bytes"], [SOLANA_CHAIN, emitter, seq, payload, sig]);
  };

  // ---- CUTOVER step 2 (step 1, stopping the keeper, has no on-chain half) -------------
  await (await mirrorAsOwner.setWormhole(v2Addr, consistencyLevel)).wait();
  check("setWormhole(V2) executed by the owner", eq(await mirror.wormhole(), v2Addr), v2Addr);
  check("consistencyLevel preserved", Number(await mirror.consistencyLevel()) === consistencyLevel, String(consistencyLevel));

  // ---- find or manufacture a frozen card ---------------------------------------------
  let tokenId = null;
  const syncing = await scanSyncing(mirror, await mirror.nextId());
  if (syncing && syncing.length) {
    tokenId = syncing[0];
    check("found a real Syncing card to thaw", true, `token ${tokenId}`);
  } else {
    // Freeze one deliberately, exactly as the runbook tells the operator to: gift a card the
    // TREASURY already holds. A gift to a non-mover sets State.Syncing. Treasury-held is
    // strongly preferred even on a throwaway fork — rehearsing on our own property keeps the
    // habit right for the day someone runs this against something that is not a fork.
    const nextId = Number(await mirror.nextId());
    let holderAddr = null;
    let fallback = null;
    for (let i = 1; i < nextId && tokenId === null; i++) {
      // eslint-disable-next-line no-await-in-loop
      const [st, holder] = await Promise.all([
        mirror.state(i).then(Number).catch(() => -1),
        mirror.ownerOf(i).catch(() => null),
      ]);
      if (st !== FREE || !holder) continue;
      if (eq(holder, MIRROR_OWNER)) { tokenId = i; holderAddr = holder; }
      else if (fallback === null) fallback = { id: i, holder };
    }
    if (tokenId === null && fallback) {
      ({ id: tokenId, holder: holderAddr } = fallback);
      console.log(`  (no Free TREASURY card; falling back to token ${tokenId} held by ${holderAddr} — fork-local only)`);
    }
    if (tokenId === null) {
      check("a Free card to freeze", false, "none found — rehearsal cannot reach the thaw step");
    } else {
      await rpc("hardhat_impersonateAccount", [holderAddr]);
      await rpc("hardhat_setBalance", [holderAddr, "0x21E19E0C9BAB2400000"]);
      const holderSigner = await ethers.getSigner(holderAddr);
      const sink = ethers.Wallet.createRandom().address;
      await (await mirror.connect(holderSigner).transferFrom(holderAddr, sink, tokenId)).wait();
      check("froze a card by gifting it (State.Syncing)", Number(await mirror.state(tokenId)) === SYNCING, `token ${tokenId}`);
    }
  }

  if (tokenId !== null && Number(await mirror.state(tokenId)) === SYNCING) {
    const mint = await mirror.solanaMint(tokenId);

    // ---- THE FAILURE, rehearsed: the keeper that was never stopped -------------------
    // An ack signed against V1's address is exactly what a stale keeper produces. This is the
    // 33-card failure, reproduced deliberately so nobody has to take it on faith.
    const staleErr = await reverted(mirror.connect(funded).settle(await buildAck(mint, v1Addr, 900001n)));
    check(
      "an ack signed against the OLD verifier address is REJECTED (the un-stopped keeper)",
      !!staleErr && /bad ack signer/.test(staleErr),
      staleErr ? staleErr.slice(0, 120) : "it SETTLED — the digest is not verifier-bound?!"
    );
    check("...and the card is still frozen after that failure", Number(await mirror.state(tokenId)) === SYNCING, `state ${STATE[Number(await mirror.state(tokenId))]}`);

    // ---- CUTOVER step 5, for real ---------------------------------------------------
    await (await mirror.connect(funded).settle(await buildAck(mint, v2Addr, 900002n))).wait();
    const after = Number(await mirror.state(tokenId));
    check("VERIFY: a correctly-addressed ack thaws the card Syncing -> Free", after === FREE, `state ${STATE[after]}`);
  }

  // ---- ROLLBACK, rehearsed ------------------------------------------------------------
  await (await mirrorAsOwner.setWormhole(v1Addr, consistencyLevel)).wait();
  check("ROLLBACK: setWormhole(V1) restores the incumbent", eq(await mirror.wormhole(), v1Addr), v1Addr);
  check("rollback needed no one-shot bypass (setWormhole is a plain pointer)", true);

  // and forward again, to show the pointer is genuinely free to move
  await (await mirrorAsOwner.setWormhole(v2Addr, consistencyLevel)).wait();
  check("and forward again to V2 — the swap is reversible in both directions", eq(await mirror.wormhole(), v2Addr));

  const fails = results.filter((r) => !r.ok);
  console.log("");
  line();
  console.log(`REHEARSAL: ${results.length - fails.length}/${results.length} checks passed${substituted ? "  (with a substituted thaw key — see above)" : ""}`);
  line();
  if (fails.length) {
    console.log("\nDO NOT CUT OVER ON MAINNET. Failed:");
    for (const f of fails) console.log(`  - ${f.label}`);
  } else {
    console.log("\nThe cutover, the failure mode it guards against, and the rollback all behave as printed.");
  }
  return fails.length === 0;
}

// ---------------------------------------------------------------------------------------
async function main() {
  // A plan-only run is the SAFEST way to use this script and it should not require the deploy
  // key to be present. With no configured account, run read-only and refuse to deploy.
  const signers = await ethers.getSigners();
  const readOnly = signers.length === 0;
  const deployer = readOnly ? { address: ethers.ZeroAddress } : signers[0];
  if (readOnly && (process.env.DEPLOY || process.env.FORK_RH || process.env.REHEARSE)) {
    throw new Refusal(
      `no signer is configured for network "${network.name}" (ROBINHOOD_PRIVATE_KEY unset), so nothing ` +
        `can be deployed or executed. Drop DEPLOY/FORK_RH/REHEARSE to run the read-only plan.`
    );
  }
  const synthetic = process.env.REHEARSE === "1";
  if (synthetic && !isLocal()) {
    throw new Refusal(
      `REHEARSE=1 runs a rehearsal against a SYNTHETIC world and would be meaningless on "${network.name}". ` +
        `To rehearse against real state, use an anvil fork: FORK_RH=1 … --network robinhoodFork.`
    );
  }
  const rehearsal = isFork() || synthetic;

  console.log(`\nAck verifier cutover runbook — network "${network.name}", signer ${deployer.address}`);
  if (synthetic) {
    console.log("REHEARSE=1 — SYNTHETIC rehearsal on a throwaway local world. This exercises the same");
    console.log("cutover code path as the anvil fork does, but proves nothing about mainnet state.\n");
  } else if (rehearsal) {
    assertForkTargetIsUsable();
    const { chainId } = await ethers.provider.getNetwork();
    console.log("FORK_RH=1 — REHEARSAL MODE. The cutover is EXECUTED, against a local fork. Not mainnet.");
    console.log(`Fork RPC chain id ${chainId}.`);
    if (chainId !== 4663n) {
      console.log("  WARNING: that is not 4663. block.chainid is inside the ack digest, so this fork");
      console.log("  rehearses a DIFFERENT domain separator than mainnet. Restart anvil with --chain-id 4663.");
    }
    console.log("");
  } else {
    console.log("This script SENDS NO CUTOVER TRANSACTION. It reads chain state, deploys, and prints calls.\n");
  }

  // ---- MirrorCard --------------------------------------------------------------------
  let mirrorAddr = process.env.MIRROR || process.env.MIRROR_ADDR;
  let mirror;
  let syntheticIncumbent = null;

  if (!mirrorAddr && isLocal() && !isFork()) {
    // Plain local dry run: stand the whole world up so the runbook is exercisable with no chain.
    // The "incumbent" is a V2 instance standing in for V1 (V1's source is not in this repo, and
    // the only thing the preflight needs off it is signer()).
    const thaw = ethers.Wallet.createRandom();
    const burn = ethers.Wallet.createRandom();
    const MC = await ethers.getContractFactory("MirrorCard");
    const m = await MC.deploy(deployer.address, "https://fletcher-worker.onrender.com/meta/");
    await m.waitForDeployment();
    mirror = m;
    mirrorAddr = await m.getAddress();
    const V = await ethers.getContractFactory("FletcherAckVerifierV2");
    const incumbent = await V.deploy(deployer.address, mirrorAddr, thaw.address, burn.address);
    await incumbent.waitForDeployment();
    syntheticIncumbent = await incumbent.getAddress();
    await (await m.setWormhole(syntheticIncumbent, 1)).wait();
    await (await m.setSolanaEmitter(ethers.id("local-dry-run-emitter"))).wait();
    if (synthetic) {
      // Give the synthetic world something to freeze and thaw, held by the treasury address the
      // rehearsal prefers, so the walkthrough reaches the VERIFY step instead of stopping short.
      await (await m.setOperator(deployer.address, true)).wait();
      for (const seed of ["dry-run-card-1", "dry-run-card-2"]) {
        // eslint-disable-next-line no-await-in-loop
        await (await m.mint(MIRROR_OWNER, ethers.id(seed))).wait();
      }
      log("seeded mirrors", `2, held by ${MIRROR_OWNER}`);
    }
    console.log("  LOCAL DRY RUN — a throwaway MirrorCard and a stand-in incumbent verifier were deployed");
    console.log("  so the whole runbook can be walked with no chain. None of these addresses are real.");
    log("MirrorCard (local)", mirrorAddr);
    log("incumbent (local)", syntheticIncumbent);
    if (!process.env.THAW_SIGNER) process.env.THAW_SIGNER = thaw.address;
    if (!process.env.BURN_SIGNER) process.env.BURN_SIGNER = ethers.Wallet.createRandom().address;
    if (!process.env.OWNER) process.env.OWNER = deployer.address;
  } else {
    mirrorAddr = mirrorAddr || LIVE_MIRROR;
    mirror = await ethers.getContractAt("MirrorCard", mirrorAddr);
  }

  const plan = await preflight(mirror, mirrorAddr, deployer);
  const syncing = await scanSyncing(mirror, plan.nextId);
  reportSyncing(syncing);

  // ---- the new verifier: reuse an existing one, or deploy ------------------------------
  let v2Addr = process.env.VERIFIER_ADDR || null;
  let v2;

  console.log("");
  line();
  console.log("FletcherAckVerifierV2 — constructor arguments");
  line();
  log("owner_", plan.owner);
  log("mirror_", `${mirrorAddr}   (immutable; the only address allowed to publishMessage)`);
  log("thawSigner_", `${plan.thawSigner}   (== live V1.signer())`);
  log("burnSigner_", `${plan.burnSigner}   (cold)`);
  console.log("");

  if (v2Addr) {
    if (!ethers.isAddress(v2Addr)) throw new Refusal(`VERIFIER_ADDR "${v2Addr}" is not an address`);
    v2 = await ethers.getContractAt("FletcherAckVerifierV2", v2Addr);
    log("V2 (given)", v2Addr);
    // A pre-deployed V2 wired in with the wrong bindings is the same silent brick, one step later.
    const [boundMirror, boundThaw, boundBurn] = await Promise.all([v2.mirror(), v2.signer(), v2.burnSigner()]);
    if (!eq(boundMirror, mirrorAddr)) throw new Refusal(`V2 at ${v2Addr} is bound to mirror ${boundMirror}, not ${mirrorAddr}. Its burn tokenId binding would read the wrong contract and its publishMessage gate would lock out the real MirrorCard.`);
    if (!eq(boundThaw, plan.thawSigner)) throw new Refusal(`V2 at ${v2Addr} has thawSigner ${boundThaw}, not the live ${plan.thawSigner} — thaws would stop the next time a card freezes.`);
    if (!eq(boundBurn, plan.burnSigner)) throw new Refusal(`V2 at ${v2Addr} has burnSigner ${boundBurn}, not the ${plan.burnSigner} you passed. One of the two is wrong; find out which before wiring it.`);
    console.log("  existing V2 bindings check out against the live chain. OK");
  } else if (process.env.DEPLOY || rehearsal) {
    // Safe by construction: a fresh verifier is wired to nothing. MirrorCard does not know it
    // exists until setWormhole, so deploying it cannot freeze, move, or burn a single card.
    const V = await ethers.getContractFactory("FletcherAckVerifierV2");
    const c = await V.deploy(plan.owner, mirrorAddr, plan.thawSigner, plan.burnSigner);
    await c.waitForDeployment();
    v2 = c;
    v2Addr = await c.getAddress();
    log("V2 DEPLOYED", v2Addr);
    console.log(`  tx ${c.deploymentTransaction().hash}`);
  } else {
    console.log("  VERIFIER_ADDR not set and DEPLOY not set — nothing deployed (the safe default).");
    console.log("  Deploy it with:");
    console.log(`     DEPLOY=1 MIRROR=${mirrorAddr} BURN_SIGNER=${plan.burnSigner} \\`);
    console.log(`       npx hardhat run scripts/deploy-ack-verifier.cjs --network ${network.name}`);
    console.log("  ...or rehearse the ENTIRE cutover against an anvil fork first (strongly recommended):");
    console.log("     anvil --fork-url $ROBINHOOD_RPC --port 8546 --chain-id 4663");
    console.log(`     FORK_RH=1 BURN_SIGNER=${plan.burnSigner} \\`);
    console.log("       npx hardhat run scripts/deploy-ack-verifier.cjs --network robinhoodFork");
    console.log("\nNOTHING WAS EXECUTED.");
    return;
  }

  // ---- post-deploy assertions: read back what was actually built -----------------------
  const [rbMirror, rbThaw, rbBurn, rbOwner, rbTtl, rbSeq] = await Promise.all([
    v2.mirror(), v2.signer(), v2.burnSigner(), v2.owner(), v2.maxBurnAckTtl(), v2.sequence(),
  ]);
  console.log("\n  as deployed:");
  log("  mirror()", rbMirror);
  log("  signer()", `${rbThaw}   (the getter the keeper boots against)`);
  log("  burnSigner()", rbBurn);
  log("  owner()", rbOwner);
  log("  maxBurnAckTtl()", `${rbTtl}s   (burn acks cannot be signed further out than this)`);
  log("  sequence()", rbSeq);
  if (!eq(rbMirror, mirrorAddr) || !eq(rbThaw, plan.thawSigner) || !eq(rbBurn, plan.burnSigner)) {
    throw new Refusal("the deployed verifier does not read back the arguments it was given — do NOT wire it");
  }

  if (rehearsal) {
    const ok = await rehearse(mirror, mirrorAddr, plan, v2, v2Addr, synthetic);
    printCutover(mirrorAddr, plan, v2Addr, syncing);
    console.log(synthetic
      ? "\nSYNTHETIC REHEARSAL COMPLETE — no real chain was read or written. Run the anvil-fork\nrehearsal (FORK_RH=1 --network robinhoodFork) before doing this for real."
      : "\nREHEARSAL COMPLETE — this was a fork. Nothing above touched Robinhood Chain mainnet.");
    if (!ok) process.exitCode = 1;
    return;
  }

  printCutover(mirrorAddr, plan, v2Addr, syncing);

  console.log("\nRecord these:");
  console.log(
    JSON.stringify(
      {
        network: network.name,
        mirror: mirrorAddr,
        verifierV1: plan.v1Addr,
        verifierV2: v2Addr,
        thawSigner: plan.thawSigner,
        burnSigner: plan.burnSigner,
        consistencyLevel: plan.consistencyLevel,
        emitter: plan.emitter,
      },
      null,
      2
    )
  );
  console.log("\nVerify the source on Blockscout:");
  console.log(`  npx hardhat verify --network ${network.name} ${v2Addr} ${plan.owner} ${mirrorAddr} ${plan.thawSigner} ${plan.burnSigner}`);
  console.log("\nNO CUTOVER CALL WAS EXECUTED.");
}

main().catch((e) => {
  if (e instanceof Refusal) {
    console.error(`\nABORTED: ${e.message}\n`);
  } else {
    console.error(e);
  }
  process.exit(1);
});
