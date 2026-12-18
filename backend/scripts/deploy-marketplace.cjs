// =====================================================================================
// MARKETPLACE CUTOVER RUNBOOK — plans the swap to the fixed Marketplace and REFUSES to
// plan it while the old one still holds anything. It EXECUTES NO CUTOVER CALL, ever.
//
//   Step 1 (plan / deploy):   npx hardhat run scripts/deploy-marketplace.cjs --network robinhood
//   Step 2 (revoke old):      STEP=revoke-old NEW_MARKET=0x... \
//                             npx hardhat run scripts/deploy-marketplace.cjs --network robinhood
//
//   Local dry run:            DEPLOY=1 npx hardhat run scripts/deploy-marketplace.cjs
//
// -------------------------------------------------------------------------------------
// WHY THIS SCRIPT EXISTS: the naive cutover permanently bricks a card.
// -------------------------------------------------------------------------------------
// A mirror escrowed in a marketplace is owned BY that marketplace and sits in
// State.ListedBase (MirrorCard.sol:63). Every exit from that state — Marketplace.cancel(),
// buy(), acceptOffer() — is the old marketplace calling
// `mirror.transferFrom(address(this), someone, tokenId)`.
//
// MirrorCard._update (MirrorCard.sol:276-287) authorises that call in exactly one of two ways:
//
//     if (isMover[auth])            -> allowed, no state check          <-- the escrow exit
//     else if (auth == from)        -> require(state == Free)           <-- "card locked"
//     else                          -> revert("external transfers disabled")
//
// Here auth == msg.sender == the old marketplace == `from` (it owns the token). So the moment
// the old marketplace loses its mover bit, EVERY exit falls into the `auth == from` branch,
// which requires State.Free — and the token is ListedBase. It reverts "card locked".
//
// There is NO admin unlock for ListedBase. `lockForListing` only ever sets ListedBase
// (MirrorCard.sol:217-219) and the only paths that clear it are the marketplace's own
// transfers and a Solana VAA settlement. A mirror stranded this way is stranded FOREVER:
// not sellable, not cancellable, not giftable, not recoverable by the owner EOA.
//
// -------------------------------------------------------------------------------------
// THE TRAP INSIDE setMarketplace — read this before writing your own ordering.
// -------------------------------------------------------------------------------------
// `setMarketplace(new)` is NOT a neutral pointer swap. MirrorCard.sol:130-141:
//
//     function setMarketplace(address m) external onlyOwner {
//         if (marketplace != address(0)) { isMover[marketplace] = false; ... }   // <-- HERE
//         marketplace = m;
//         if (m != address(0)) { isMover[m] = true; ... }
//     }
//
// It ATOMICALLY REVOKES the outgoing marketplace's mover bit. So "keep the old one a mover
// until it is provably empty" cannot be achieved by merely deferring `setMover(old, false)`
// — that call is already redundant; the damage is done by setMarketplace itself. The old
// marketplace's mover rights must be RE-GRANTED right after, as an explicit step 3.
//
// -------------------------------------------------------------------------------------
// THE SAFE ORDER (and why each step is where it is)
// -------------------------------------------------------------------------------------
//   0. VERIFY EMPTY (this script, on chain, right now)
//        MIRRORS: MirrorCard.balanceOf(old) == 0, STRICTLY. No tolerance, ever.
//        FUNDS:   no LIVE ESCROWED OFFERS. Residue beyond that is tolerated as dust.
//        Non-zero => refuse to print a cutover, and name the tokens / funds to drain.
//
//   WHY THE TWO HALVES ARE NOT SYMMETRIC — this is deliberate, not sloppiness:
//     A stranded MIRROR is an UNRECOVERABLE loss of a real graded card that belongs to a
//     customer. There is no amount of it that is acceptable, so that half is `== 0`.
//     Stranded settlement DUST is a rounding-scale loss of our own money that nobody is
//     owed. Worse, the funds half is not even ours to clear: anyone can `transfer` 1 wei of
//     the settlement token into the old marketplace at any time, and there is no sweep on
//     that contract. An absolute `funds == 0` gate therefore hands a griefer — or an
//     ordinary fat-fingered airdrop — a permanent veto over the cutover, while the actual
//     risk it was written to catch (a bidder's escrow being orphaned) is measured by
//     `offers[tokenId][bidder]`, not by the raw balance.
//     So the funds half asks the question that actually matters: does any bidder still have
//     USDC escrowed here? It sums the live `offers` mapping from the OfferMade log set and
//     refuses while that is non-zero. Anything above that sum is unowned dust — no
//     `cancelOffer` can ever pay it out, because each refund is exactly the recorded amount
//     — and it is waved through up to DUST_TOLERANCE with a LOUD warning naming the exact
//     balance. It is never waved through silently.
//
//   1. mirror.setMarketplace(NEW)
//        Points listings at the fixed contract AND — the important half — makes
//        `lockForListing` reject the old marketplace (MirrorCard.sol:217, gated on
//        `msg.sender == marketplace`). From this tx onward the OLD marketplace can no longer
//        create a listing, so the set of tokens escrowed in it is FROZEN and can only shrink.
//        This is what closes the check-then-cutover race: a listing can slip in between the
//        step-0 read and this tx, but not after it.
//
//   2. mirror.setMover(NEW, true)
//        Belt and braces; setMarketplace already did it. Harmless, and it makes the new
//        marketplace's mover bit an explicit grant rather than a side effect.
//
//   3. mirror.setMover(OLD, true)      <-- THE STEP EVERYONE FORGETS
//        Re-arms the old marketplace's ESCROW EXIT, which step 1 silently took away. Bounded
//        risk: after step 1 the old contract cannot take custody of anything new, so this bit
//        only lets it hand back what it already holds. If a listing raced in at step 1, this
//        is the ONLY thing standing between that seller and a permanently bricked card.
//        Run it in the SAME session as step 1 — do not go to bed between them.
//
//   4. drain, if step 0 or the post-cutover re-check found anything
//        Sellers call old.cancel(tokenId); bidders call old.cancelOffer(tokenId). Both need
//        step 3 to have landed. Front-end must point at the OLD address for this.
//
//   5. LATER, as a SEPARATE RUN:  STEP=revoke-old
//        Re-reads emptiness on chain and only then prints `mirror.setMover(OLD, false)`.
//        This is the step that is unsafe to guess at, so it is the step that gets its own
//        invocation and its own fresh on-chain check.
//
// Reversing 1 and 3 does not help: setMarketplace clobbers the mover bit either way, so the
// re-grant must come AFTER. Doing 3 before 1 is a pure no-op.
//
// -------------------------------------------------------------------------------------
// 45 of the live mirrors are USER-BACKED — real customer property. A single stranded token
// is an unrecoverable loss of someone else's card. That is why this script refuses rather
// than warns, and why it prints calls instead of sending them.
// -------------------------------------------------------------------------------------
//
// Env:
//   MIRROR_ADDR   (required on a real network) the live MirrorCard
//   OLD_MARKET    old marketplace            (default: read MirrorCard.marketplace())
//   NEW_MARKET    already-deployed new one   (skips deployment; REQUIRED for STEP=revoke-old)
//   SETTLEMENT    settlement ERC-20 (USDG)   (default: read Marketplace.usdc() off-chain state)
//   DEPLOY=1      opt in to deploying the new Marketplace (the ONLY tx this script may send;
//                 it is a fresh unwired contract and cannot strand anything)
//   STEP          "plan" (default) | "revoke-old"
//   OWNER         marketplace owner            (default: deployer)
//   FEE_WALLET    take-rate recipient          (default: TREASURY, else deployer)
//   FEE_BPS       take rate, hard-capped 10%   (default: 0 — no take rate on P2P sales)
//   DUST_TOLERANCE  settlement dust to wave through, in WHOLE TOKENS (default "1").
//                 Applies ONLY to balance in excess of the live escrowed-offer sum, and
//                 only ever with a loud printed warning. "0" restores the old absolute gate.
//   OFFER_FROM_BLOCK  first block to scan for OfferMade (default 0). Set it if the RPC
//                 refuses a full-history getLogs; it only needs to predate the old
//                 marketplace's deployment.
// =====================================================================================

const { ethers, network } = require("hardhat");

const MIRROR_OWNER = "0x6425615B5d011d04F71E353e9Cce6dF61C549760";
const RPC = "--rpc-url $ROBINHOOD_RPC --private-key $ROBINHOOD_PRIVATE_KEY";

const ERC20_ABI = ["function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)", "function symbol() view returns (string)"];
const OLD_MARKET_ABI = [
  "function usdc() view returns (address)",
  "function listings(uint256) view returns (address seller, uint96 price)",
  "function offers(uint256, address) view returns (uint256)",
  "event OfferMade(uint256 indexed tokenId, address indexed bidder, uint256 amount)",
];

const line = (c = "=") => console.log(c.repeat(86));
const log = (k, v) => console.log(`  ${String(k).padEnd(20)} ${v}`);
const isLocal = () => network.name === "hardhat" || network.name === "localhost";

/** Refusal that reads as a runbook stop, not a stack trace. */
class Refusal extends Error {}

// ---------------------------------------------------------------------------------------
// The LIVE ESCROWED OFFER sum — the number the funds half of step 0 actually cares about.
//
// A bidder's claim on the old marketplace is `offers[tokenId][bidder]`, not the contract's
// token balance. Every offer that has ever existed announced itself with an OfferMade log, so
// the (tokenId, bidder) pairs come from the logs and the AMOUNTS come from a fresh on-chain
// read of the mapping — logs alone would double-count re-prices and miss cancellations.
//
// Returns { ok, sum, live } — ok=false means the RPC would not serve the logs, in which case
// the caller must NOT conclude "no offers"; it degrades to the raw-balance gate instead.
// ---------------------------------------------------------------------------------------
async function sumLiveOffers(oldMarket, runner) {
  const old = new ethers.Contract(oldMarket, OLD_MARKET_ABI, runner);
  const from = Number(process.env.OFFER_FROM_BLOCK || 0);
  let logs;
  try {
    logs = await old.queryFilter(old.filters.OfferMade(), from, "latest");
  } catch (e) {
    return { ok: false, sum: 0n, live: [], why: String(e.message || e).slice(0, 110) };
  }

  const pairs = new Map(); // "tokenId:bidder" => { tokenId, bidder }
  for (const ev of logs) {
    const tokenId = ev.args[0];
    const bidder = ev.args[1];
    pairs.set(`${tokenId}:${String(bidder).toLowerCase()}`, { tokenId, bidder });
  }

  const live = [];
  let sum = 0n;
  for (const p of pairs.values()) {
    let amount;
    try {
      // eslint-disable-next-line no-await-in-loop
      amount = await old.offers(p.tokenId, p.bidder);
    } catch (e) {
      // One unreadable slot is enough to invalidate the whole sum — an under-counted sum is
      // exactly the mistake that orphans a bidder's escrow, so degrade rather than guess.
      return { ok: false, sum: 0n, live: [], why: `offers(${p.tokenId}, ${p.bidder}) unreadable: ${String(e.message || e).slice(0, 70)}` };
    }
    if (amount > 0n) {
      live.push({ tokenId: p.tokenId, bidder: p.bidder, amount });
      sum += amount;
    }
  }
  return { ok: true, sum, live, seen: pairs.size };
}

// ---------------------------------------------------------------------------------------
// STEP 0 — emptiness, read fresh off chain. Returns { empty, tokens, funds }.
//
// ASYMMETRIC ON PURPOSE (see the header): the MIRROR half is `== 0` with no tolerance because
// a stranded card is an unrecoverable loss of someone else's property; the FUNDS half is
// "nobody is still owed an escrow", because stranded dust is recoverable-by-nobody but also
// owed-to-nobody, and anyone can push 1 wei in at any time to veto the cutover otherwise.
// ---------------------------------------------------------------------------------------
async function checkEmpty(mirror, oldMarket, settlementAddr) {
  const nftBal = await mirror.balanceOf(oldMarket);
  const tokens = [];

  // MirrorCard is not ERC721Enumerable, so name the stranded tokens by scanning
  // 1..nextId-1. Only worth doing when the balance is actually non-zero.
  if (nftBal > 0n) {
    const nextId = await mirror.nextId();
    const old = new ethers.Contract(oldMarket, OLD_MARKET_ABI, mirror.runner);
    for (let id = 1n; id < nextId && BigInt(tokens.length) < nftBal; id++) {
      let owner;
      try {
        owner = await mirror.ownerOf(id);
      } catch {
        continue; // burned / never minted
      }
      if (owner.toLowerCase() !== oldMarket.toLowerCase()) continue;
      let seller = null;
      let price = null;
      try {
        const l = await old.listings(id);
        if (l.seller !== ethers.ZeroAddress) {
          seller = l.seller;
          price = l.price;
        }
      } catch {
        /* old contract may not expose listings() — the tokenId alone is enough to act on */
      }
      let st = null;
      try {
        st = Number(await mirror.state(id));
      } catch {
        /* state() unavailable — non-fatal */
      }
      tokens.push({ id, seller, price, state: st });
    }
  }

  let funds = 0n;
  let symbol = "TOKEN";
  let decimals = 18;
  if (settlementAddr && settlementAddr !== ethers.ZeroAddress) {
    const erc20 = new ethers.Contract(settlementAddr, ERC20_ABI, mirror.runner);
    funds = await erc20.balanceOf(oldMarket);
    try {
      symbol = await erc20.symbol();
    } catch {
      /* optional metadata */
    }
    try {
      decimals = Number(await erc20.decimals());
    } catch {
      /* optional metadata */
    }
  }

  // ---- the funds half: live escrowed offers first, raw balance only as the fallback -----
  // DUST_TOLERANCE is given in WHOLE settlement tokens so the operator never has to reason in
  // base units about a number that is allowed to be non-zero.
  const tolHuman = process.env.DUST_TOLERANCE ?? "1";
  let tolerance;
  try {
    tolerance = ethers.parseUnits(String(tolHuman), decimals);
  } catch {
    throw new Refusal(`DUST_TOLERANCE "${tolHuman}" is not a decimal amount of ${symbol}`);
  }

  let offers = { ok: false, sum: 0n, live: [], why: "no settlement token to check" };
  if (settlementAddr && settlementAddr !== ethers.ZeroAddress && funds > 0n) {
    offers = await sumLiveOffers(oldMarket, mirror.runner);
  } else if (funds === 0n) {
    offers = { ok: true, sum: 0n, live: [], seen: 0 };
  }

  // Balance in excess of what bidders are owed. Unowed, unsweepable, and — crucially —
  // pushable by anyone, which is why it must not be able to veto the cutover on its own.
  let owed = 0n;
  let dust = funds;
  let underCollateralised = false;
  if (offers.ok) {
    owed = offers.sum;
    dust = funds > owed ? funds - owed : 0n;
    // funds < owed means the contract cannot honour the refunds it has recorded. That is not
    // a dust question at all; it is a broken invariant, and it must stop the runbook cold.
    underCollateralised = funds < owed;
  }

  const fundsClear = !underCollateralised && owed === 0n && dust <= tolerance;
  const dustWaived = fundsClear && dust > 0n;

  return {
    empty: nftBal === 0n && fundsClear,
    nftBal,
    tokens,
    funds,
    symbol,
    decimals,
    settlementAddr,
    // funds-half detail
    offers,
    owed,
    dust,
    tolerance,
    fundsClear,
    dustWaived,
    underCollateralised,
  };
}

/// The LOUD warning. A tolerated non-zero balance is never allowed to pass in silence — the
/// exact balance, the exact tolerance, and the exact reason it is considered unowed all get
/// printed, so "we cut over on a non-empty contract" can never be discovered after the fact.
function reportDustWaiver(r, oldMarket) {
  line("!");
  console.log("DUST WAIVED — THE OLD MARKETPLACE STILL HOLDS SETTLEMENT TOKENS");
  line("!");
  console.log(`  contract:        ${oldMarket}`);
  console.log(`  token:           ${r.symbol}  ${r.settlementAddr}`);
  console.log(`  EXACT BALANCE:   ${r.funds.toString()} base units  (= ${ethers.formatUnits(r.funds, r.decimals)} ${r.symbol})`);
  console.log(`  owed to bidders: ${ethers.formatUnits(r.owed, r.decimals)} ${r.symbol}  (sum of live offers[tokenId][bidder])`);
  console.log(`  unowed dust:     ${ethers.formatUnits(r.dust, r.decimals)} ${r.symbol}`);
  console.log(`  tolerance:       ${ethers.formatUnits(r.tolerance, r.decimals)} ${r.symbol}   (DUST_TOLERANCE, whole tokens)`);
  console.log("");
  console.log("  This is allowed through because NO BIDDER IS OWED IT: every live offer sums to zero,");
  console.log("  and cancelOffer only ever refunds the exact recorded amount, so this balance cannot");
  console.log("  be paid out to anyone by any code path on the old contract. It is stuck there whether");
  console.log("  we cut over or not — the cutover neither creates nor worsens the loss.");
  console.log("");
  console.log("  It is NOT the same class of problem as a stranded mirror: that would be an");
  console.log("  unrecoverable loss of a customer's real graded card, which is why the mirror half of");
  console.log("  this gate stays at exactly zero and has no tolerance knob at all.");
  console.log("");
  console.log("  If you did NOT expect a balance here, STOP and find out where it came from before");
  console.log("  continuing. Re-run with DUST_TOLERANCE=0 to restore the absolute gate.");
  line("!");
}

function reportNotEmpty(r, oldMarket) {
  line();
  console.log("REFUSING TO CUT OVER — the old marketplace is NOT empty.");
  line();
  console.log(`\n  old marketplace: ${oldMarket}\n`);

  if (r.nftBal > 0n) {
    console.log(`  ${r.nftBal} MIRROR(S) ESCROWED — each one bricks PERMANENTLY if the cutover runs now:`);
    if (r.tokens.length === 0) {
      console.log("    (could not enumerate tokenIds — scan ownerOf(1..nextId-1) manually)");
    }
    for (const t of r.tokens) {
      const who = t.seller ? `seller ${t.seller}` : "seller unknown (no listings() entry)";
      const px = t.price != null ? ` price ${t.price}` : "";
      const st = t.state != null ? ` state=${t.state}` : "";
      console.log(`    - tokenId ${t.id}  ${who}${px}${st}`);
      if (t.seller) {
        console.log(`        drain:  cast send ${oldMarket} "cancel(uint256)" ${t.id} --rpc-url $ROBINHOOD_RPC --private-key <SELLER KEY>`);
      }
    }
    console.log("\n    Only the SELLER can cancel their own listing (Marketplace.cancel requires");
    console.log("    l.seller == msg.sender). Point the front-end at the OLD marketplace address and");
    console.log("    have each seller cancel — or let the listings sell — BEFORE cutting over.\n");
  }

  if (!r.fundsClear) {
    const human = ethers.formatUnits(r.funds, r.decimals);
    console.log(`  ${human} ${r.symbol} HELD (${r.settlementAddr}):`);

    if (r.underCollateralised) {
      console.log(`    BROKEN INVARIANT — the contract holds LESS than it owes.`);
      console.log(`      balance ${human} < live offer escrow ${ethers.formatUnits(r.owed, r.decimals)} ${r.symbol}.`);
      console.log("      Some bidder cannot be refunded. This is not a cutover question; stop and");
      console.log("      investigate before touching anything. DUST_TOLERANCE does not apply here.\n");
    } else if (r.owed > 0n) {
      console.log(`    ${ethers.formatUnits(r.owed, r.decimals)} ${r.symbol} is LIVE ESCROWED OFFERS — they do NOT migrate.`);
      console.log("    Each bidder must withdraw their own escrow:");
      for (const o of r.offers.live.slice(0, 20)) {
        console.log(`      - token ${o.tokenId}  bidder ${o.bidder}  ${ethers.formatUnits(o.amount, r.decimals)} ${r.symbol}`);
        console.log(`          cast send ${oldMarket} "cancelOffer(uint256)" ${o.tokenId} --rpc-url $ROBINHOOD_RPC --private-key <BIDDER KEY>`);
      }
      if (r.offers.live.length > 20) console.log(`      …and ${r.offers.live.length - 20} more`);
      if (r.dust > 0n) {
        console.log(`\n    (plus ${ethers.formatUnits(r.dust, r.decimals)} ${r.symbol} of unowed dust, which is tolerated on its own)`);
      }
      console.log("");
    } else if (!r.offers.ok) {
      // Could not prove the offer book is empty, so the raw balance is the only signal left and
      // it has to be read pessimistically: this balance MIGHT be somebody's escrow.
      console.log(`    Could not enumerate the offer book (${r.offers.why || "reason unknown"}), so this`);
      console.log("    balance cannot be shown to be unowed dust — it is treated as possibly-escrowed.");
      console.log(`      cast send ${oldMarket} "cancelOffer(uint256)" <tokenId> --rpc-url $ROBINHOOD_RPC --private-key <BIDDER KEY>`);
      console.log("    Enumerate bidders from the OfferMade / OfferCancelled / OfferAccepted logs, or set");
      console.log("    OFFER_FROM_BLOCK=<block before the old marketplace was deployed> and re-run so the");
      console.log("    live-offer sum can be computed instead of guessed.\n");
    } else {
      console.log(`    No bidder is owed any of it — it is ${ethers.formatUnits(r.dust, r.decimals)} ${r.symbol} of unowed dust,`);
      console.log(`    but that exceeds DUST_TOLERANCE (${ethers.formatUnits(r.tolerance, r.decimals)} ${r.symbol}).`);
      console.log("    Raise DUST_TOLERANCE deliberately if this balance is genuinely stuck and genuinely");
      console.log("    nobody's — the waiver prints loudly and names the exact figure.\n");
    }
  }

  console.log("  Re-run once the mirror half reads zero and no bidder is still owed an escrow.");
  console.log("  Nothing was printed as a cutover call.");
  line();
}

// ---------------------------------------------------------------------------------------
// STEP 5 — the deferred revocation, with its own fresh emptiness read.
// ---------------------------------------------------------------------------------------
async function stepRevokeOld(mirror, mirrorAddr, oldMarket, newMarket, settlementAddr) {
  console.log(`\nSTEP=revoke-old — re-checking the OLD marketplace before revoking its mover bit\n`);
  log("MirrorCard", mirrorAddr);
  log("old market", oldMarket);
  log("new market", newMarket || "(not given)");

  const wired = await mirror.marketplace();
  if (newMarket && wired.toLowerCase() !== newMarket.toLowerCase()) {
    throw new Refusal(
      `MirrorCard.marketplace() is ${wired}, not the NEW marketplace ${newMarket} — step 1 has not landed. ` +
        `Revoking the old mover bit now would strand escrow with no replacement wired. Aborting.`
    );
  }
  if (wired.toLowerCase() === oldMarket.toLowerCase()) {
    throw new Refusal(
      `MirrorCard.marketplace() is STILL ${oldMarket} — the cutover has not happened. Revoking its mover ` +
        `bit would brick every escrowed listing on the LIVE marketplace. Aborting.`
    );
  }

  const r = await checkEmpty(mirror, oldMarket, settlementAddr);
  if (!r.empty) {
    reportNotEmpty(r, oldMarket);
    throw new Refusal(
      "Old marketplace still holds mirrors and/or owed escrow. Keep isMover[old] = true until it is " +
        "empty — revoking now makes those cards unrecoverable."
    );
  }

  if (r.dustWaived) reportDustWaiver(r, oldMarket);

  line();
  console.log("OLD MARKETPLACE IS EMPTY — safe to revoke. Run as the MirrorCard OWNER:");
  console.log(`  (${MIRROR_OWNER})`);
  line();
  console.log(`\n  5) mirror.setMover("${oldMarket}", false)\n`);
  console.log(`     cast send ${mirrorAddr} "setMover(address,bool)" ${oldMarket} false ${RPC}\n`);
  console.log("  After this the old marketplace can move nothing. Verify:");
  console.log(`     cast call ${mirrorAddr} "isMover(address)(bool)" ${oldMarket} --rpc-url $ROBINHOOD_RPC   # -> false`);
  console.log(`     cast call ${mirrorAddr} "balanceOf(address)(uint256)" ${oldMarket} --rpc-url $ROBINHOOD_RPC # -> 0`);
  console.log("\nNOTHING WAS EXECUTED.");
}

// ---------------------------------------------------------------------------------------
async function main() {
  const [deployer] = await ethers.getSigners();
  const step = (process.env.STEP || "plan").toLowerCase();

  console.log(`\nMarketplace cutover runbook — network "${network.name}", signer ${deployer.address}`);
  console.log("This script SENDS NO CUTOVER TRANSACTION. It reads chain state and prints calls.\n");

  // ---- MirrorCard ------------------------------------------------------------------
  let mirrorAddr = process.env.MIRROR_ADDR;
  let mirror;
  if (!mirrorAddr) {
    if (!isLocal()) throw new Refusal("MIRROR_ADDR is required on a live network");
    // Local only: stand one up so the runbook is exercisable end-to-end in a dry run.
    const MirrorCard = await ethers.getContractFactory("MirrorCard");
    const m = await MirrorCard.deploy(deployer.address, "https://fletcher-worker.onrender.com/meta/");
    await m.waitForDeployment();
    mirrorAddr = await m.getAddress();
    mirror = m;
    log("MirrorCard (local)", mirrorAddr);
  } else {
    mirror = await ethers.getContractAt("MirrorCard", mirrorAddr);
    log("MirrorCard (given)", mirrorAddr);
  }

  // ---- the OLD marketplace, read from chain unless overridden -----------------------
  let oldMarket = process.env.OLD_MARKET || ethers.ZeroAddress;
  if (oldMarket === ethers.ZeroAddress) {
    try {
      oldMarket = await mirror.marketplace();
    } catch {
      throw new Refusal("could not read MirrorCard.marketplace() — pass OLD_MARKET explicitly");
    }
  }
  log("old marketplace", oldMarket === ethers.ZeroAddress ? "(none wired)" : oldMarket);

  // ---- settlement token: prefer the OLD marketplace's own immutable, not an env guess.
  // Checking the wrong ERC-20's balance is the same as not checking at all.
  let settlementAddr = process.env.SETTLEMENT || process.env.USDG || process.env.USDC || null;
  if (oldMarket !== ethers.ZeroAddress) {
    try {
      const old = new ethers.Contract(oldMarket, OLD_MARKET_ABI, ethers.provider);
      const onChain = await old.usdc();
      if (settlementAddr && settlementAddr.toLowerCase() !== onChain.toLowerCase()) {
        console.log(`  NOTE: settlement env (${settlementAddr}) != old marketplace's token (${onChain}) — using the on-chain one.`);
      }
      settlementAddr = onChain;
    } catch {
      if (!settlementAddr) {
        throw new Refusal(
          `could not read ${oldMarket}.usdc() and no SETTLEMENT/USDG env given — the funds half of the ` +
            `emptiness check cannot run, so the cutover cannot be certified safe. Aborting.`
        );
      }
    }
  }
  log("settlement token", settlementAddr || "(none)");

  // ---- the NEW marketplace: reuse, or deploy under explicit opt-in ------------------
  let newMarket = process.env.NEW_MARKET || null;

  if (step === "revoke-old") {
    if (oldMarket === ethers.ZeroAddress) throw new Refusal("nothing to revoke — no old marketplace");
    return stepRevokeOld(mirror, mirrorAddr, oldMarket, newMarket, settlementAddr);
  }

  // ================= STEP 0 — emptiness gate, BEFORE anything is printed =================
  if (oldMarket !== ethers.ZeroAddress) {
    const r = await checkEmpty(mirror, oldMarket, settlementAddr);
    log("escrowed mirrors", `${r.nftBal}  (must be exactly 0 — no tolerance)`);
    log("held funds", `${ethers.formatUnits(r.funds, r.decimals)} ${r.symbol}`);
    log("owed to bidders", r.offers.ok ? `${ethers.formatUnits(r.owed, r.decimals)} ${r.symbol}  (${r.offers.live.length} live offer(s))` : `UNKNOWN — ${r.offers.why || "offer book unreadable"}`);
    if (!r.empty) {
      reportNotEmpty(r, oldMarket);
      throw new Refusal(
        "Old marketplace is not empty — cutover plan withheld. Drain it (see above), then re-run."
      );
    }
    if (r.dustWaived) reportDustWaiver(r, oldMarket);
    console.log(
      r.dustWaived
        ? `\n  STEP 0 OK — 0 mirrors escrowed, no bidder owed an escrow (${ethers.formatUnits(r.dust, r.decimals)} ${r.symbol} of unowed dust waived, see above).\n`
        : "\n  STEP 0 OK — old marketplace holds 0 mirrors and 0 settlement funds.\n"
    );
  }

  // ---- deploy the replacement (the ONLY tx this script will ever send) --------------
  if (!newMarket) {
    if (!process.env.DEPLOY) {
      console.log("  NEW_MARKET not set and DEPLOY not set — nothing deployed (this is the safe default).");
      console.log("  Deploy the replacement with:");
      console.log(`     DEPLOY=1 MIRROR_ADDR=${mirrorAddr} npx hardhat run scripts/deploy-marketplace.cjs --network ${network.name}`);
      console.log("  ...then re-run with NEW_MARKET=<address> to print the cutover.\n");
      console.log("NOTHING WAS EXECUTED.");
      return;
    }
    const owner = process.env.OWNER || deployer.address;
    const treasury = process.env.TREASURY || deployer.address;
    const feeWallet = process.env.FEE_WALLET || treasury;
    const feeBps = Number(process.env.FEE_BPS || "0");

    let settlementForNew = settlementAddr;
    if (!settlementForNew) {
      if (!isLocal()) throw new Refusal("SETTLEMENT (USDG) is required to deploy on a live network");
      const MockUSDC = await ethers.getContractFactory("MockUSDC");
      const u = await MockUSDC.deploy();
      await u.waitForDeployment();
      settlementForNew = await u.getAddress();
      log("MockUSDC (local)", settlementForNew);
    }

    // Safe by construction: a brand-new Marketplace is wired to nothing, holds nothing, and
    // is not yet a mover. Deploying it cannot lock, move or strand a single mirror.
    const Marketplace = await ethers.getContractFactory("Marketplace");
    const market = await Marketplace.deploy(owner, mirrorAddr, settlementForNew, feeWallet, feeBps);
    await market.waitForDeployment();
    newMarket = await market.getAddress();
    log("Marketplace (NEW)", newMarket);
    log("owner", owner);
    log("feeWallet / feeBps", `${feeWallet} / ${feeBps}`);
  } else {
    log("Marketplace (NEW)", `${newMarket} (given)`);
    // A new marketplace settling in a different token than the old one silently orphans
    // every in-flight offer; catch it here rather than in production.
    try {
      const nm = new ethers.Contract(newMarket, OLD_MARKET_ABI, ethers.provider);
      const t = await nm.usdc();
      if (settlementAddr && t.toLowerCase() !== settlementAddr.toLowerCase()) {
        throw new Refusal(`NEW marketplace settles in ${t} but the old one settles in ${settlementAddr} — refusing to plan a token-changing cutover.`);
      }
    } catch (e) {
      if (e instanceof Refusal) throw e;
      /* not readable — non-fatal */
    }
  }

  // ================= the ordered cutover =================
  const hasOld = oldMarket !== ethers.ZeroAddress && oldMarket.toLowerCase() !== newMarket.toLowerCase();

  console.log("");
  line();
  console.log(`CUTOVER — run these as the MirrorCard OWNER (${MIRROR_OWNER}).`);
  console.log("IN THIS ORDER. Steps 1-3 in ONE session. NOT executed by this script, on purpose.");
  line();
  console.log(`\n  MirrorCard:      ${mirrorAddr}`);
  console.log(`  old market:      ${hasOld ? oldMarket : "(none / same as new — steps 3 and 5 do not apply)"}`);
  console.log(`  new market:      ${newMarket}\n`);

  console.log("  1) point MirrorCard at the fixed marketplace");
  console.log(`       mirror.setMarketplace("${newMarket}")`);
  console.log(`       cast send ${mirrorAddr} "setMarketplace(address)" ${newMarket} ${RPC}`);
  console.log("       ORDER RATIONALE: this also makes lockForListing reject the OLD marketplace,");
  console.log("       so from this tx on the old contract can take NO new escrow. The drain set is");
  console.log("       frozen here — that is what closes the check-then-cutover race.");
  console.log("       SIDE EFFECT: it ALSO clears isMover[old]. Step 3 puts it back.\n");

  console.log("  2) belt-and-braces: the new marketplace is an allowlisted mover");
  console.log(`       mirror.setMover("${newMarket}", true)`);
  console.log(`       cast send ${mirrorAddr} "setMover(address,bool)" ${newMarket} true ${RPC}`);
  console.log("       (setMarketplace already did this; the explicit grant survives a future swap.)\n");

  if (hasOld) {
    console.log("  3) RE-ARM the old marketplace's escrow exit — DO NOT SKIP");
    console.log(`       mirror.setMover("${oldMarket}", true)`);
    console.log(`       cast send ${mirrorAddr} "setMover(address,bool)" ${oldMarket} true ${RPC}`);
    console.log("       ORDER RATIONALE: step 1 silently revoked this bit. Without it, any listing that");
    console.log("       raced in between the emptiness check and step 1 is owned by the old contract in");
    console.log("       State.ListedBase, and cancel/buy/acceptOffer all revert \"card locked\" with NO");
    console.log("       admin unlock — the card is bricked forever. The old contract can no longer take");
    console.log("       custody of anything (step 1), so this bit can only ever hand things BACK.\n");

    console.log("  4) verify the old marketplace really is empty after the swap");
    console.log(`       cast call ${mirrorAddr} "balanceOf(address)(uint256)" ${oldMarket} --rpc-url $ROBINHOOD_RPC`);
    console.log("       MUST be 0. A mirror here is an unrecoverable customer card — sellers call");
    console.log("       old.cancel(tokenId), which works ONLY because step 3 landed.");
    if (settlementAddr) {
      console.log(`       cast call ${settlementAddr} "balanceOf(address)(uint256)" ${oldMarket} --rpc-url $ROBINHOOD_RPC`);
      console.log("       This one does NOT have to be 0 — see the DUST WAIVER note. What must be 0 is the");
      console.log("       LIVE OFFER ESCROW, which is what re-running this script sums for you:");
      console.log(`         cast call ${oldMarket} "offers(uint256,address)(uint256)" <tokenId> <bidder> --rpc-url $ROBINHOOD_RPC`);
      console.log("       Non-zero => that bidder calls old.cancelOffer(tokenId) (also needs step 3).\n");
    } else {
      console.log("");
    }

    console.log("  5) LATER, once step 4 reads zero — a SEPARATE run that re-checks on chain:");
    console.log(`       STEP=revoke-old MIRROR_ADDR=${mirrorAddr} OLD_MARKET=${oldMarket} NEW_MARKET=${newMarket} \\`);
    console.log(`         npx hardhat run scripts/deploy-marketplace.cjs --network ${network.name}`);
    console.log("       It prints setMover(old,false) only if the old marketplace is provably empty.");
    console.log("       Do NOT run setMover(old,false) by hand — the whole point of step 5 is the");
    console.log("       fresh read that a hand-typed cast command skips.\n");
  }

  console.log("  DO NOT, EVER:");
  console.log("    - run setMover(old,false) in the same breath as setMarketplace(new)");
  console.log("    - cut over on a stale emptiness check (this script re-reads it every run)");
  console.log("    - 45 of these mirrors are USER-BACKED customer property; one stranded token is");
  console.log("      an unrecoverable loss of someone else's card.\n");

  console.log("Then update .env / the worker config:");
  console.log(`  MARKET_ADDR=${newMarket}`);
  console.log(
    JSON.stringify(
      { network: network.name, mirror: mirrorAddr, settlement: settlementAddr, marketplace: newMarket, oldMarketplace: oldMarket },
      null,
      2
    )
  );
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
