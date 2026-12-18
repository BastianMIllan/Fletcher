// ============================================================================
// TradableMirror — DEPLOY RUNBOOK (PLAN ONLY: this script prints, it never sends)
// ============================================================================
//
//   node scripts/deploy-tradable-mirror.cjs
//   VERIFY=1 node scripts/deploy-tradable-mirror.cjs      # + read-only on-chain preflight
//
// Nothing here signs, broadcasts, or mutates anything. Every state-changing call is
// printed as a command AND as raw calldata you can paste into a Safe / Blockscout.
//
// ---------------------------------------------------------------------------
// WHY THIS EXISTS
// ---------------------------------------------------------------------------
// MirrorCard 0x95f075bEcc129c1f410D8221fe4855d13Bf20dBB is IMMUTABLE and blocks external
// marketplaces: `setApprovalForAll` reverts unless the operator is an allowlisted `mover`,
// and movers bypass the lifecycle gate in `_update`. Allowlisting the OpenSea/Seaport
// conduit directly would open a theft path (list -> redeem the physical card -> the resting
// order still fills through the mover bypass -> the buyer holds a mirror for a card that
// shipped to the seller).
//
// TradableMirror routes around it: deposit the mirror, get a plain unrestricted ERC-721 twin
// (same tokenId) that trades on OpenSea. While wrapped the WRAPPER owns the mirror, so
// `redeem()` and `listOnCC()` revert on `_ownerOnly` for the human seller. The exploit
// closes itself.
//
// ---------------------------------------------------------------------------
// RUNBOOK
// ---------------------------------------------------------------------------
// STEP 0  Re-run the vault audit if mirror-audit-v3.json is older than a few days. The
//         allowlist is an assertion about physical custody; do not seed a stale one.
//
// STEP 1  Deploy TradableMirror(owner, mirror). Owner should be the multisig.
//           npx hardhat run scripts/deploy-tradable-mirror.cjs --network robinhood   # after
//           you flip EXECUTE support on, or just deploy from Remix/Blockscout with the
//           constructor args printed below.
//
// STEP 2  *** THE ONE REQUIRED CALL ON THE IMMUTABLE MIRRORCARD ***
//           mirror.setMover(<wrapper>, true)      (MirrorCard owner only)
//         Without it the wrapper is inert and users cannot even APPROVE it:
//         MirrorCard.setApprovalForAll REVERTS for any operator that is not a mover
//         (MirrorCard.sol:270-273). This is the single point of no-return — after it the
//         wrapper can move mirrors it has been approved for. It grants the mover bypass of
//         the state gate too, which is exactly why TradableMirror.wrap re-imposes
//         `state == Free` itself (same pattern as PrizeVault.deposit).
//
// STEP 3  Seed the backed allowlist from the audit (operator call, printed below).
//         ONLY the USER-BACKED ids. A phantom that slips onto this list becomes a freely
//         tradable OpenSea token backed by nothing.
//
// STEP 4  Spot-check on-chain before announcing: for 3 random seeded ids confirm
//         mirror.state(id) == 1 (Free) and mirror.ownerOf(id) matches the audit's evmOwner.
//         `VERIFY=1` does this for all of them.
//
// STEP 5  OpenSea: import the TradableMirror address on the `robinhood` chain, set
//         collection name/description/royalties. tokenURI proxies to MirrorCard so the art
//         and traits are already correct — no second metadata service.
//
// STEP 6  Tell holders the flow:
//           1. mirror.setApprovalForAll(<wrapper>, true)
//           2. ask the backend for a WrapPermit, then
//              wrapper.wrap(tokenId, deadline, permit)  -> twin minted, list it on OpenSea
//           3. wrapper.unwrap(tokenId)        -> twin burned, mirror back to you
//         NOTE: unwrapping moves the mirror OUT of a mover, which re-syncs Solana ownership.
//         The mirror lands in state `Syncing` and cannot be re-wrapped until the vault's ack
//         VAA settles. Say this out loud in the UI or you will get support tickets.
//         NOTE: unwrapping ALSO auto-revokes isBacked. A legitimate re-wrap needs ops to
//         re-audit the card and call setBacked([id], true) again. Do not treat that as a bug.
//
// STEP 0 (DO THIS FIRST, IT IS NOT OPTIONAL)  Ship the CC-listing interlock with the wrapper.
//         `wrap` demands a fresh operator-signed WrapPermit, so before ANY holder can wrap:
//           * wrapper.setOperator(<PERMIT_SIGNER>, true), and
//           * the backend must be running the version of worker.listCardForUser that refuses
//             to create a Collector Crypt listing unless the mirror is already in ListedCC,
//             and that declines to sign a permit for a card with a live CC listing.
//         WHY: the product's resale rail lists the PHYSICAL card on CC off-chain. Without the
//         interlock a holder can list on CC, wrap (the mirror is still Free), sell the twin on
//         OpenSea, and let the CC listing fill — the twin buyer ends up holding nothing. That
//         single hole defeats the wrapper's entire premise. Deploying the wrapper without the
//         signer wired is safe (nobody can wrap at all); deploying it with the signer wired but
//         the interlock NOT deployed is the dangerous combination.
//
// ROLLBACK / INCIDENTS
//   * bad wrap wave, bug, or a vault discrepancy: wrapper.setWrapPaused(true) — stops new
//     wraps instantly and never blocks unwrap.
//   * a specific card leaves the vault: wrapper.setBacked([id], false) — stops new wraps of
//     that id. It does NOT strand an outstanding twin; exit is always open, by design.
//   * mirror pushed in without wrapping: wrapper.rescue(id, holder) — operator only, and
//     it reverts with "twin live" on any mirror that backs an outstanding twin.
//   * killing the wrapper entirely: mirror.setMover(<wrapper>, false). This is SAFE for
//     outstanding twins: unwrap still works. The wrapper moves a token it owns, so
//     MirrorCard._update takes the `auth == from` (gift) branch, which only requires
//     state == Free — and a wrapped mirror is always Free. New wraps die at
//     setApprovalForAll instead. Covered by a test ("demoting the wrapper … unwrap").
//     setWrapPaused(true) is still the cleaner first move; demotion is the hard stop.
// ============================================================================

const fs = require("fs");
const path = require("path");
const { Interface, getAddress, isAddress } = require("ethers");

const MIRROR_DEFAULT = "0x95f075bEcc129c1f410D8221fe4855d13Bf20dBB";
const AUDIT = path.join(__dirname, "..", "mirror-audit-v3.json");
const CHUNK = Number(process.env.CHUNK || 100); // ids per setBacked call
const MIRROR_FREE = 1;

const hr = (t) => console.log(`\n${"=".repeat(78)}\n${t}\n${"=".repeat(78)}`);
const line = (k, v) => console.log(`  ${String(k).padEnd(26)} ${v}`);

const mirrorIface = new Interface([
  "function setMover(address m, bool allowed)",
  "function isMover(address) view returns (bool)",
  "function state(uint256) view returns (uint8)",
  "function ownerOf(uint256) view returns (address)",
  "function owner() view returns (address)",
]);
const wrapperIface = new Interface([
  "function setBacked(uint256[] ids, bool ok)",
  "function setOperator(address op, bool allowed)",
  "function setWrapPaused(bool paused)",
]);

function chunk(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

async function main() {
  if (process.argv.includes("--execute") || process.env.EXECUTE) {
    console.error("refusing: this script is plan-only. Execute the printed calls deliberately.");
    process.exit(2);
  }

  const mirror = getAddress(process.env.MIRROR_ADDR || MIRROR_DEFAULT);
  const owner = process.env.OWNER && isAddress(process.env.OWNER) ? getAddress(process.env.OWNER) : null;
  const opsKey = process.env.OPS && isAddress(process.env.OPS) ? getAddress(process.env.OPS) : null;
  const wrapper = process.env.WRAPPER && isAddress(process.env.WRAPPER) ? getAddress(process.env.WRAPPER) : null;

  // ---------------------------------------------------------------- audit
  const audit = JSON.parse(fs.readFileSync(AUDIT, "utf8"));
  const backedRows = audit.filter((r) => r.bucket === "USER-BACKED");
  const ids = backedRows.map((r) => Number(r.id)).sort((a, b) => a - b);
  const buckets = audit.reduce((m, r) => ((m[r.bucket] = (m[r.bucket] || 0) + 1), m), {});
  const phantomRows = audit.filter((r) => r.bucket === "USER-card-gone" || r.bucket === "USER-card-elsewhere");
  const holders = [...new Set(backedRows.map((r) => getAddress(r.evmOwner)))];
  const notFree = backedRows.filter((r) => r.state !== MIRROR_FREE);

  hr("TradableMirror deploy plan  —  PLAN ONLY, NOTHING IS SENT");
  line("audit file", AUDIT);
  line("mirrors in audit", audit.length);
  Object.entries(buckets).forEach(([b, n]) => line(`  ${b}`, n));
  line("→ WRAPPABLE (USER-BACKED)", `${ids.length} ids across ${holders.length} wallets`);
  line("→ PHANTOMS (user-held)", `${phantomRows.length} ids — MUST NEVER be allowlisted`);
  if (notFree.length) {
    line("!! not Free in the audit", notFree.map((r) => `${r.id}(state=${r.state})`).join(", "));
    console.log("     ^ these cannot be wrapped until they return to Free; seeding them is harmless but useless.");
  }

  // ---------------------------------------------------------------- step 1
  hr("STEP 1 — deploy");
  line("contract", "contracts/TradableMirror.sol : TradableMirror");
  line("name / symbol", '"FLETCHER Vault Card" / FVC');
  line("constructor arg 1", `owner_   = ${owner || "<MULTISIG — set OWNER=0x… to pin it here>"}`);
  line("constructor arg 2", `mirror_  = ${mirror}`);
  console.log(`
  npx hardhat compile
  # then deploy with the args above (Blockscout/Remix, or your own send script)
  npx hardhat verify --network robinhood <WRAPPER> ${owner || "<OWNER>"} ${mirror}`);

  // ---------------------------------------------------------------- step 2
  hr("STEP 2 — THE SINGLE REQUIRED OWNER CALL ON THE IMMUTABLE MIRRORCARD");
  console.log(`
  mirror.setMover(<WRAPPER>, true)          // from the MirrorCard OWNER

  WHY: MirrorCard.setApprovalForAll(operator, true) REVERTS with "external operators
  disabled" for any operator that is not an allowlisted mover (MirrorCard.sol:270-273).
  Until this call lands, a holder cannot even approve the wrapper, so wrap() is unreachable.
  Being a mover also grants the _update state-gate bypass (MirrorCard.sol:276-300) — which
  is precisely why TradableMirror.wrap re-imposes state == Free itself.`);
  line("to", mirror);
  if (wrapper) {
    line("calldata", mirrorIface.encodeFunctionData("setMover", [wrapper, true]));
  } else {
    console.log("\n  (set WRAPPER=0x… to print the exact calldata for this call)");
  }
  console.log(`
  Existing helper for the send:  MIRROR_ADDR=${mirror} MOVER=<WRAPPER> node scripts/set-mover.cjs`);

  // ---------------------------------------------------------------- step 3
  hr("STEP 3 — seed the backed allowlist (operator call on the WRAPPER)");
  if (opsKey) line("first: setOperator", `wrapper.setOperator(${opsKey}, true)  // owner call`);
  else console.log("  (optional) wrapper.setOperator(<OPS_KEY>, true) — or just use the owner key\n");

  console.log(`
  ORDER MATTERS: setBacked(ids, true) now REVERTS with "mirror not minted" for any id whose
  MirrorCard.solanaMint(id) is zero — an id that was never minted, or was burned on a redeem
  settlement. That is deliberate (an allowlist that runs ahead of the mint pre-authorises
  unaudited cards), and every id below is a live mirror, so this should just pass. If one of
  them reverts, the card was redeemed since the audit — drop it from the batch, do not force it.`);

  const groups = chunk(ids, CHUNK);
  line("total ids", ids.length);
  line("calls", `${groups.length} × setBacked(ids, true)`);
  groups.forEach((g, i) => {
    console.log(`\n  --- setBacked call ${i + 1}/${groups.length}  (${g.length} ids) ---`);
    console.log(`  wrapper.setBacked([${g.join(",")}], true)`);
    console.log(`  calldata: ${wrapperIface.encodeFunctionData("setBacked", [g, true])}`);
  });

  console.log(`\n  EXACT USER-BACKED id list (copy/paste):\n  [${ids.join(",")}]`);
  console.log("\n  id -> holder -> solana mint (all cards verified in vault EREwC2kgFMT6PhFD19dtefwDz66TMXEfmjCS9cbCXPf2):");
  for (const r of backedRows.slice().sort((a, b) => a.id - b.id)) {
    console.log(`    ${String(r.id).padStart(3)}  ${getAddress(r.evmOwner)}  ${r.mint}`);
  }

  // ---------------------------------------------------------------- step 4
  hr("STEP 4 — preflight");
  console.log(`  For every id above, confirm on-chain: state(id) == 1 (Free) and
  ownerOf(id) == the audit's evmOwner. Run:  VERIFY=1 ROBINHOOD_RPC=<rpc> node ${path.relative(process.cwd(), __filename).replace(/\\/g, "/")}`);

  if (process.env.VERIFY) {
    const { JsonRpcProvider, Contract } = require("ethers");
    const rpc = process.env.ROBINHOOD_RPC || "https://rpc.mainnet.chain.robinhood.com";
    console.log(`\n  read-only preflight against ${rpc} …`);
    const mc = new Contract(mirror, mirrorIface.fragments, new JsonRpcProvider(rpc));
    let bad = 0;
    for (const r of backedRows) {
      try {
        const [st, own] = await Promise.all([mc.state(r.id), mc.ownerOf(r.id)]);
        const okState = Number(st) === MIRROR_FREE;
        const okOwner = getAddress(own) === getAddress(r.evmOwner);
        if (!okState || !okOwner) {
          bad++;
          console.log(`    ✗ ${r.id}  state=${st}${okState ? "" : " (NOT FREE)"}  owner=${own}${okOwner ? "" : ` (audit said ${r.evmOwner})`}`);
        }
      } catch (e) {
        bad++;
        console.log(`    ✗ ${r.id}  read failed: ${(e.message || e).toString().slice(0, 120)}`);
      }
    }
    console.log(bad === 0 ? `    ✓ all ${backedRows.length} ids match the audit` : `    ${bad} MISMATCH(ES) — do not seed until resolved`);
    if (wrapper) line("isMover(wrapper)", await mc.isMover(wrapper));
    line("mirror owner", await mc.owner());
  }

  // ---------------------------------------------------------------- steps 5/6
  hr("STEP 5 — OpenSea");
  console.log(`  Import <WRAPPER> on chain robinhood (4663). tokenURI proxies to
  MirrorCard.tokenURI(id), so art + traits are already right. Nothing else to host.`);

  hr("STEP 6 — holder flow (put this in the UI)");
  console.log(`  1. mirror.setApprovalForAll(<WRAPPER>, true)
  2. GET a WrapPermit from the backend (it re-checks that this card has no live Collector
     Crypt listing before signing), then
     wrapper.wrap(tokenId, deadline, permit)  -> FVC twin minted to you (same id).
  3. wrapper.unwrap(tokenId)   -> twin burned, mirror returned to whoever holds the twin.

  While wrapped: redeem() and listOnCC() are UNAVAILABLE (the wrapper owns the mirror).
  That is the safety property, not a bug — unwrap first.
  Listing on Collector Crypt now moves the mirror to ListedCC (the holder signs
  MirrorCard.listOnCC), which makes it un-wrappable. Delisting is: CC listing down first,
  then the holder's MirrorCard.cancelCC to thaw back to Free. Both directions fail closed.
  After unwrap: the mirror is in state Syncing until the Solana vault acks. It cannot be
  re-wrapped during that window — AND its isBacked entry was auto-revoked on the way out, so
  a genuine re-wrap needs ops to re-audit and setBacked([id], true) again.`);

  hr("KILL SWITCHES");
  console.log(`  wrapper.setWrapPaused(true)      stop all new wraps           (owner)
  wrapper.setBacked([id], false)   stop new wraps of one id     (operator)
  wrapper.rescue(id, to)           recover a non-wrap deposit   (operator; reverts "twin live")
  Neither pausing nor revoking can block unwrap. Exit is always open — on purpose.`);
  if (wrapper) {
    console.log(`\n  calldata: setWrapPaused(true)  ${wrapperIface.encodeFunctionData("setWrapPaused", [true])}`);
  }

  console.log("\nPLAN ONLY — nothing above was executed.\n");
}

main().catch((e) => {
  console.error("plan failed:", e.message || e);
  process.exit(1);
});
