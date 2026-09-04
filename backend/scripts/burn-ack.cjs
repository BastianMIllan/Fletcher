// BURN ACK RUNBOOK — mint one cold-key-signed burn ack for FletcherAckVerifierV2.
//
// This is the ONLY sanctioned way to produce a burn ack. It is deliberately one-card-at-a-time
// and deliberately slow: an ACK_REDEEMED / ACK_CC_SOLD ack destroys a mirror, which destroys a
// holder's claim on a real graded card. There is no batch mode. Retiring the 521 treasury
// phantoms means running this 521 times, each with a fresh, live-read tokenId.
//
// WHAT THIS SCRIPT GUARANTEES (and why the guarantees live here, not in the operator's head)
//   * tokenId is ALWAYS read live from MirrorCard.tokenOfMint(mint) — never typed, never cached,
//     never passed in. The verifier re-reads the same value at settle time and rejects a
//     mismatch, so a tokenId that went stale between signing and submitting is a dead ack
//     rather than someone else's burned card.
//   * deadline is ALWAYS set (default 60 minutes) AND is bounded by the verifier's own
//     `maxBurnAckTtl`, read from chain — not by a constant in this file. An unbounded burn ack is
//     the finding this exists to close: MirrorCard writes consumedVAA BEFORE its state checks, so
//     an ack that reverts on state is rolled back UN-consumed and, without an expiry, stays armed
//     forever. The contract now enforces the ceiling too, so a hand-edited TTL cannot get past it;
//     this check just turns "the settle reverted" into "the script refused, here is the cap".
//   * The payload layout comes from the CONTRACT (`encodeBurnPayload`) and the digest comes from
//     the CONTRACT (`ackDigest`), so this script cannot drift from what the verifier enforces.
//   * A state preflight runs first. Burning needs Redeeming(4) for action 2 or ListedCC(3) for
//     action 3; anything else is refused here rather than being discovered as a reverted tx
//     that leaves a live, un-consumed ack lying around.
//   * A dry-run `parseAndVerifyVM` must return valid==true before the script will submit.
//
// USAGE
//   npx hardhat run scripts/burn-ack.cjs --network robinhood
//
//   MIRROR            MirrorCard address (default: the live 0x95f0…0dBB)
//   MINT              0x-prefixed bytes32 Solana mint of the card to retire   [required]
//   ACTION            2 = ACK_REDEEMED (after redeem()), 3 = ACK_CC_SOLD      [default 2]
//   TTL_MINUTES       ack lifetime                                            [default 60]
//   SEQ               ack sequence; must be unused (default: time-seeded)
//   BURN_SIGNER_KEY   the COLD key. Omit to run in OFFLINE-PREPARE mode: the script prints the
//                     exact digest to sign on the air-gapped machine and stops.
//   SIG               a 0x signature produced offline for the printed digest — pair it with the
//                     SAME MINT/ACTION/SEQ/DEADLINE_AT that prepare mode printed.
//   DEADLINE_AT       explicit unix deadline (used when re-assembling with SIG)
//   SUBMIT            1 to send settle(); anything else just prints the ack
//
// THE COLD KEY SHOULD NOT TOUCH THIS MACHINE. The intended flow is two passes:
//   1) no BURN_SIGNER_KEY  -> prints tokenId, deadline, seq and the digest to sign
//   2) SIG=0x… DEADLINE_AT=… SEQ=… -> re-assembles, re-verifies on chain, optionally submits

const { ethers } = require("hardhat");

const LIVE_MIRROR = "0x95f075bEcc129c1f410D8221fe4855d13Bf20dBB";
const SOLANA_CHAIN = 1; // MirrorCard.SOLANA_CHAIN_ID
const ACK_REDEEMED = 2, ACK_CC_SOLD = 3;
const STATE = ["None", "Free", "ListedBase", "ListedCC", "Redeeming", "SellingToScalpers", "Syncing"];
const REQUIRED_STATE = { [ACK_REDEEMED]: 4 /* Redeeming */, [ACK_CC_SOLD]: 3 /* ListedCC */ };

const die = (m) => {
  console.error(`\n  ABORT: ${m}\n`);
  process.exit(1);
};

async function main() {
  const mirrorAddr = process.env.MIRROR || LIVE_MIRROR;
  const mint = process.env.MINT || "";
  const action = Number(process.env.ACTION || ACK_REDEEMED);
  const ttlMin = Number(process.env.TTL_MINUTES || 60);

  if (!ethers.isHexString(mint, 32)) die("MINT must be a 0x-prefixed 32-byte Solana mint");
  if (action !== ACK_REDEEMED && action !== ACK_CC_SOLD) die("ACTION must be 2 (redeemed) or 3 (cc sold)");
  if (!(ttlMin > 0)) die("TTL_MINUTES must be positive — a burn ack is a runbook step, not a standing permission");

  const mirror = await ethers.getContractAt("MirrorCard", mirrorAddr);

  // ---- resolve the wiring FROM CHAIN so there is nothing to keep in sync ----
  const verifierAddr = await mirror.wormhole();
  if (verifierAddr === ethers.ZeroAddress) die("MirrorCard.wormhole is unset — the verifier is not wired yet");
  const emitter = await mirror.solanaEmitter();
  if (emitter === ethers.ZeroHash) die("MirrorCard.solanaEmitter is unset");
  const verifier = await ethers.getContractAt("FletcherAckVerifierV2", verifierAddr);

  // The verifier must be bound to THIS MirrorCard, or its tokenId binding is checking a
  // different contract's map and the ack is meaningless.
  const bound = await verifier.mirror();
  if (bound.toLowerCase() !== (await mirror.getAddress()).toLowerCase()) {
    die(`verifier ${verifierAddr} is bound to mirror ${bound}, not ${await mirror.getAddress()}`);
  }

  // ---- ALWAYS live-read the tokenId. Never accept it from the operator. ----
  const tokenId = await mirror.tokenOfMint(mint);
  if (tokenId === 0n) die(`mint ${mint} is not mirrored (tokenOfMint == 0) — nothing to burn`);

  // ---- state preflight: refuse to mint an ack that cannot land ----
  const state = Number(await mirror.state(tokenId));
  const want = REQUIRED_STATE[action];
  if (state !== want) {
    die(
      `token ${tokenId} is ${STATE[state] ?? state}, but action ${action} needs ${STATE[want]}.\n` +
      `          A burn ack signed now would revert on settle() and — because MirrorCard sets\n` +
      `          consumedVAA before its state checks — would NOT be consumed. Get the token into\n` +
      `          ${STATE[want]} first (the holder of record calls redeem()), then re-run.`
    );
  }
  const holder = await mirror.ownerOf(tokenId);

  // ---- build the ack. Layout + digest both come from the contract. ----
  const now = BigInt((await ethers.provider.getBlock("latest")).timestamp);
  const deadline = process.env.DEADLINE_AT ? BigInt(process.env.DEADLINE_AT) : now + BigInt(ttlMin) * 60n;
  const seq = process.env.SEQ ? BigInt(process.env.SEQ) : BigInt(Date.now()) * 1000n;

  // The cap is the CONTRACT's, read live. Checking it here means a too-long TTL is refused before
  // the cold key is ever asked to sign, instead of after — an ack the verifier will reject is a
  // wasted signing ceremony at best, and at worst an operator who "fixes" it by widening the
  // window until something lands. Note this also catches a DEADLINE_AT carried over from an
  // offline-prepare run that has since gone stale in the other direction.
  const maxTtl = await verifier.maxBurnAckTtl();
  if (deadline < now) die(`deadline ${deadline} is already in the past (chain time ${now}) — re-run prepare for a fresh window`);
  if (deadline - now > maxTtl) {
    die(
      `deadline is ${(deadline - now) / 60n} minutes out, but the verifier caps a burn ack at ` +
      `${maxTtl / 60n} minutes (maxBurnAckTtl=${maxTtl}s).\n` +
      `          A burn ack is a runbook step, not a standing permission. Lower TTL_MINUTES, or —\n` +
      `          if the signing ceremony genuinely needs longer — the MirrorCard owner raises the\n` +
      `          cap deliberately with verifier.setBurnAckTtl(<seconds>) and it is logged on chain.`
    );
  }

  const payload = await verifier.encodeBurnPayload(action, mint, deadline, tokenId);
  const [innerHash, ethSignedHash] = await verifier.ackDigest(SOLANA_CHAIN, emitter, seq, payload);

  console.log("\nBURN ACK");
  console.log(`  mirror       ${await mirror.getAddress()}`);
  console.log(`  verifier     ${verifierAddr}`);
  console.log(`  burn signer  ${await verifier.burnSigner()}   (the COLD key — this must sign)`);
  console.log(`  mint         ${mint}`);
  console.log(`  tokenId      ${tokenId}   (read live from tokenOfMint; the verifier re-reads it)`);
  console.log(`  holder       ${holder}`);
  console.log(`  state        ${STATE[state]} (${state})`);
  console.log(`  action       ${action} (${action === ACK_REDEEMED ? "ACK_REDEEMED" : "ACK_CC_SOLD"})`);
  console.log(`  deadline     ${deadline}  (${new Date(Number(deadline) * 1000).toISOString()}, ${(deadline - now) / 60n}m out; cap ${maxTtl / 60n}m)`);
  console.log(`  seq          ${seq}`);
  console.log(`  payload      ${payload}   (${ethers.dataLength(payload)} bytes)`);
  console.log(`  vaa hash     ${innerHash}   (MirrorCard's replay key)`);

  let sig = process.env.SIG;
  if (!sig && !process.env.BURN_SIGNER_KEY) {
    console.log("\nOFFLINE-PREPARE MODE — no BURN_SIGNER_KEY set.");
    console.log("Sign THIS on the air-gapped machine (EIP-191 personal_sign over the 32 raw bytes):");
    console.log(`\n  digest to sign (raw 32 bytes):  ${innerHash}`);
    console.log(`  eth-signed hash (what a HW wallet will display):  ${ethSignedHash}`);
    console.log("\n  ethers:  await wallet.signMessage(getBytes(\"" + innerHash + "\"))");
    console.log("\nThen re-run with the SAME parameters plus the signature:");
    console.log(`  MINT=${mint} ACTION=${action} SEQ=${seq} DEADLINE_AT=${deadline} SIG=0x… SUBMIT=1 \\`);
    console.log("    npx hardhat run scripts/burn-ack.cjs --network " + (process.env.HARDHAT_NETWORK || "robinhood"));
    console.log("\n(Re-running re-reads tokenId and re-checks state, so a card that moved in the\n meantime is caught before anything is submitted.)\n");
    return;
  }
  if (!sig) {
    const cold = new ethers.Wallet(process.env.BURN_SIGNER_KEY);
    if (cold.address.toLowerCase() !== (await verifier.burnSigner()).toLowerCase()) {
      die(`BURN_SIGNER_KEY is ${cold.address}, but the verifier's burnSigner is ${await verifier.burnSigner()}`);
    }
    sig = await cold.signMessage(ethers.getBytes(innerHash));
  }

  const coder = ethers.AbiCoder.defaultAbiCoder();
  const vaa = coder.encode(
    ["uint16", "bytes32", "uint64", "bytes", "bytes"],
    [SOLANA_CHAIN, emitter, seq, payload, sig]
  );

  // ---- dry run against the real verifier before spending gas or burning anything ----
  const [, valid, reason] = await verifier.parseAndVerifyVM(vaa);
  if (!valid) die(`verifier rejected the assembled ack: "${reason}"`);
  if (await mirror.consumedVAA(innerHash)) die("this vaa hash is already consumed — pick a new SEQ");

  console.log(`\n  signature    ${sig}`);
  console.log(`  vaa          ${vaa}`);
  console.log("\n  verifier dry-run: VALID");

  if (process.env.SUBMIT !== "1") {
    console.log("\nNot submitting (set SUBMIT=1). settle() is permissionless — any funded key can send this.\n");
    return;
  }

  console.log("\nSubmitting settle()…");
  const tx = await mirror.settle(vaa);
  const rc = await tx.wait();
  console.log(`  tx ${tx.hash}  (block ${rc.blockNumber})`);
  console.log(`  token ${tokenId} state is now ${STATE[Number(await mirror.state(tokenId))]}`);
  console.log(`  tokenOfMint(${mint.slice(0, 12)}…) is now ${await mirror.tokenOfMint(mint)}\n`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
