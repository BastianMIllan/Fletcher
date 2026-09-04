// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

/// @notice The slice of MirrorCard this wrapper needs. MirrorCard is IMMUTABLE and already
///         deployed at 0x95f075bEcc129c1f410D8221fe4855d13Bf20dBB (Robinhood Chain, 4663),
///         so we adapt to it rather than change it.
interface IMirrorCard is IERC721 {
    /// MirrorCard.State — 0 None, 1 Free, 2 ListedBase, 3 ListedCC, 4 Redeeming,
    /// 5 SellingToScalpers, 6 Syncing.
    function state(uint256 tokenId) external view returns (uint8);

    function tokenURI(uint256 tokenId) external view returns (string memory);

    /// tokenId => the raw Solana pubkey of the card this mirror stands for. ZERO for an id
    /// that was never minted, and zeroed again by MirrorCard._burnCard on redeem settlement.
    /// This is the ONLY on-chain proof that a mirror id is real; `setBacked` leans on it.
    function solanaMint(uint256 tokenId) external view returns (bytes32);

    /// The next id `mint()` will hand out — so `id < nextId()` means "has ever been minted".
    function nextId() external view returns (uint256);
}

/// @title TradableMirror ("FLETCHER Vault Card", FVC)
/// @notice A plain, fully-standard, UNRESTRICTED ERC-721 twin of a FLETCHER MirrorCard,
///         minted 1:1 against a mirror escrowed in this contract. This is the token that
///         actually trades on OpenSea (Robinhood Chain, slug `robinhood`).
///
/// ---------------------------------------------------------------------------
/// WHY A WRAPPER AND NOT AN OPENSEA ALLOWLIST
/// ---------------------------------------------------------------------------
/// MirrorCard gates everything:
///   * `setApprovalForAll` REVERTS unless the operator is an allowlisted `mover`
///     (MirrorCard.sol:270-273) — so OpenSea literally cannot be approved today;
///   * `_update` lets a `mover` BYPASS the lifecycle state gate (MirrorCard.sol:276-300).
///
/// Allowlisting the Seaport conduit as a mover would open a real theft path:
///   1. holder lists the mirror on OpenSea;
///   2. holder calls `redeem()` — the token stays in their wallet, state becomes Redeeming,
///      and the physical card is released from the Solana vault and shipped to THEM;
///   3. the resting OpenSea order fills anyway, because a mover bypasses the state gate;
///   4. the buyer pays for a mirror whose real card has already left the vault.
///
/// The wrapper closes that by construction. While wrapped, THIS CONTRACT is the mirror's
/// owner, so `redeem()` and `listOnCC()` both fail their `_ownerOnly` check (MirrorCard.sol:311)
/// for the human seller. There is no code path in this contract that calls either one, so
/// the physical card cannot be pulled while a tradable twin is outstanding. The exploit
/// closes itself: to get the redeem right back you must first `unwrap`, which burns the twin.
///
/// ---------------------------------------------------------------------------
/// WHY THE TWIN REUSES THE MIRROR'S tokenId
/// ---------------------------------------------------------------------------
/// A full migration (mint a fresh sequential id per deposit) needs a two-way id map and a
/// stale-map audit forever. Here the twin id IS the mirror id, and that is safe because:
///   * `wrap` is the ONLY mint path, and it mints exactly `mirrorTokenId`;
///   * `unwrap` is the ONLY burn path, and it returns exactly that mirror;
///   * ERC721._mint reverts on an existing id, so at most ONE live twin can exist per
///     mirror id at any time — there is no second id space to collide with;
///   * every off-chain consumer (metadata, the audit file, support tickets, the Solana
///     vault's per-mint mapping) can key on one number instead of two.
/// The invariant to hold in your head: `_ownerOf(id) != 0` (a live twin) IFF this contract
/// holds mirror `id` on behalf of a wrap. `rescue()` is written against exactly that.
///
/// ---------------------------------------------------------------------------
/// PHANTOMS — THE REASON THE ALLOWLIST EXISTS
/// ---------------------------------------------------------------------------
/// The 2026 vault audit (backend/mirror-audit-v3.json) found that of 667 mirrors only 45 are
/// verifiably BACKED by a card sitting in the SCALPERS Solana vault
/// (EREwC2kgFMT6PhFD19dtefwDz66TMXEfmjCS9cbCXPf2), spread over 22 wallets. 101 user-held
/// mirrors are PHANTOMS: the backing card is gone, or is at Collector Crypt custody, or was
/// never there. A phantom is a worthless claim.
///
/// Wrapping a phantom would turn a worthless claim into a freely tradable OpenSea listing
/// sold to a stranger. So wrapping is gated to an explicit, operator-curated allowlist of
/// audited ids (`isBacked`). NOT allowlisted => NOT wrappable. There is no override, no
/// owner bypass, no "wrap anyway" flag anywhere in this contract.
///
/// ---------------------------------------------------------------------------
/// STATE NOTE (READ BEFORE OPS)
/// ---------------------------------------------------------------------------
/// Moving a mirror INTO this contract does not re-sync Solana ownership (MirrorCard._update
/// skips the sync when `to` is a mover), so a wrapped mirror stays `Free` while escrowed.
/// Moving it OUT to a human on `unwrap` DOES trigger the sync: the mirror lands in the
/// unwrapper's wallet in state `Syncing` and stays there until the Solana vault's ack VAA is
/// settled. That is the same window a normal marketplace purchase produces. Practical
/// consequence: you cannot unwrap and immediately re-wrap — `wrap` re-imposes `Free`.
///
/// ---------------------------------------------------------------------------
/// THE OFF-CHAIN COLLECTOR CRYPT LISTING HOLE, AND THE TWO LAYERS THAT CLOSE IT
/// ---------------------------------------------------------------------------
/// The safety claim above ("while wrapped we own the mirror, so the seller cannot pull the
/// physical card") assumed every way of selling the physical card goes through MirrorCard.
/// It did not. The product's real resale rail (backend/src/worker.ts `listCardForUser`)
/// listed the card on Collector Crypt PURELY OFF-CHAIN, through CC's marketplace API, and
/// never touched MirrorCard. The mirror therefore stayed `Free`, and:
///
///   1. user lists the physical card on CC through our UI      (mirror still Free)
///   2. user wraps                                             (allowed — Free + backed)
///   3. user sells the twin on OpenSea to a stranger
///   4. the CC listing fills; CC ships the PHYSICAL card and pays the SELLER
///   5. the twin buyer unwraps and gets a mirror pointing at a card that is gone
///
/// That is the exact double-claim this contract exists to prevent, arriving through a door
/// the contract could not see. Two independent layers now close it:
///
/// LAYER 1 — MAKE THE OFF-CHAIN LISTING VISIBLE ON CHAIN (the real fix).
/// `listCardForUser` now REFUSES to create the CC listing unless the mirror is already in
/// state `ListedCC`, which only the mirror's owner can do (`MirrorCard.listOnCC` is
/// `_ownerOnly`), so the frontend prompts the holder for that transaction first. Delisting
/// runs the other way round: CC listing is pulled FIRST, then the holder's `cancelCC`
/// returns the mirror to `Free`. Ordering is deliberate — at every instant, "a live CC
/// listing exists" implies "state == ListedCC", and `wrap`'s pre-existing `Free` check then
/// rejects step 2 above with "mirror not free". No new contract surface needed; the state
/// machine we already had simply stopped being lied to.
///
/// LAYER 2 — A FAIL-CLOSED OPERATOR ATTESTATION (`WrapPermit`).
/// Layer 1 cannot retroactively fix CC listings created BEFORE it shipped: those mirrors are
/// live on CC and sitting in `Free` right now, and there is no on-chain record of them. It
/// also fails open on any future drift (a CC listing placed out of band, a `cancelCC` sent
/// while the CC listing is still up, an operator reconciling by hand). So `wrap` additionally
/// requires a fresh EIP-712 `WrapPermit` signed by an operator key, which the backend issues
/// only after re-checking, at signing time, that:
///   * our listings store shows no live CC listing for that mirror's mint, AND
///   * CC itself reports no live listing for it, AND
///   * the mirror is `Free` on chain.
/// The permit is bound to (mirrorTokenId, wrapper, per-mirror nonce, deadline) and the
/// deadline may not exceed `MAX_PERMIT_TTL` in the future, so the "no live listing" fact it
/// encodes can never be more than an hour stale. Missing/stale/forged permit => no wrap.
///
/// TRADEOFF, STATED PLAINLY. Layer 2 means `wrap` is NOT permissionless: if our signer is
/// down, nobody can wrap. We accepted that for two reasons. First, it costs no new trust —
/// entry was ALREADY fully operator-curated by `isBacked`, so the same key that could
/// withhold a permit could already withhold an allowlist entry; the permit adds freshness,
/// not authority. Second, the failure mode is the safe one: a wrapper that will not let you
/// IN is an inconvenience, a wrapper that lets you mint a tradable claim on a card that is
/// simultaneously for sale elsewhere is a theft. Note what layer 2 deliberately does NOT
/// touch: `unwrap` needs no permit, no signature and no operator. Exit stays unconditional,
/// so a dead signer key can never strand a deposited mirror.
///
/// The rejected alternative was an operator-pushed `ccListed[id]` mapping the backend writes
/// on list and clears on delist. It is cheaper and keeps `wrap` permissionless, but it fails
/// OPEN — every mirror the backend never got around to flagging (all of the pre-existing
/// listings, plus anything written during an outage) is wrappable by default. For a contract
/// whose entire premise is "the card cannot be sold out from under you", defaulting to
/// "wrappable unless we remembered to say otherwise" is the wrong direction to fail.
contract TradableMirror is ERC721, Ownable, ReentrancyGuard, IERC721Receiver, EIP712 {
    /// The immutable MirrorCard this wrapper escrows.
    IMirrorCard public immutable mirror;

    /// MirrorCard.State.Free — the only state a mirror may be wrapped from.
    uint8 private constant MIRROR_FREE = 1;

    /// Audited-backed allowlist. Only these mirror ids may EVER be wrapped.
    mapping(uint256 => bool) public isBacked;

    /// Allowlist curators (the audit worker / ops key). Separate from `owner` so the
    /// allowlist can be maintained without touching the pause or ownership keys.
    mapping(address => bool) public isOperator;

    /// Depositor of record, kept for support/forensics only. It is NOT an authority:
    /// `unwrap` is gated on holding the twin, never on being the original wrapper.
    mapping(uint256 => address) public wrappedBy;

    /// Emergency stop for NEW wraps. Never blocks `unwrap` (see below).
    bool public wrapPaused;

    /// Per-mirror permit nonce. Bumped on every successful `wrap`, so a `WrapPermit` is
    /// single-use: replaying yesterday's signature hashes against a nonce that has moved on.
    mapping(uint256 => uint256) public wrapNonce;

    /// EIP-712 struct hash for the operator attestation `wrap` demands. See LAYER 2 above.
    bytes32 public constant WRAP_PERMIT_TYPEHASH =
        keccak256("WrapPermit(uint256 mirrorTokenId,address wrapper,uint256 nonce,uint256 deadline)");

    /// A permit may not claim validity further than this into the future. This is the real
    /// security parameter: it caps how stale the "no live CC listing for this card" fact the
    /// operator asserted is allowed to be by the time it is consumed.
    uint256 public constant MAX_PERMIT_TTL = 1 hours;

    event BackedSet(uint256 indexed mirrorTokenId, bool backed);
    event OperatorSet(address indexed operator, bool allowed);
    event WrapPausedSet(bool paused);
    event Wrapped(uint256 indexed tokenId, address indexed by);
    event Unwrapped(uint256 indexed tokenId, address indexed to);
    event MirrorRescued(uint256 indexed mirrorTokenId, address indexed to);

    constructor(address owner_, IMirrorCard mirror_)
        ERC721("FLETCHER Vault Card", "FVC")
        Ownable(owner_)
        EIP712("FLETCHER Vault Card", "1")
    {
        require(address(mirror_) != address(0), "mirror=0");
        mirror = mirror_;
    }

    modifier onlyOperator() {
        require(isOperator[msg.sender] || msg.sender == owner(), "not operator");
        _;
    }

    // ============================ admin ============================

    function setOperator(address op, bool allowed) external onlyOwner {
        require(op != address(0), "op=0");
        isOperator[op] = allowed;
        emit OperatorSet(op, allowed);
    }

    /// @notice Seed / revoke the audited-backed allowlist, one event per id so the whole
    /// allowlist history is reconstructable from logs (this is the auditable record that
    /// says "we asserted, at block N, that card `id` was in the vault").
    ///
    /// REVOCATION IS DELIBERATELY ASYMMETRIC:
    ///   * setBacked(id, false) stops any NEW wrap of `id` immediately — the card left the
    ///     vault, shipped, or failed a re-audit, so nobody should be able to mint a fresh
    ///     tradable claim against it;
    ///   * it does NOT touch an already-wrapped twin, and `unwrap` never reads `isBacked`.
    /// Making revocation also block `unwrap` would let an operator strand a user's mirror
    /// inside this contract forever — an admin-key rug wearing a safety hat. The twin holder
    /// deposited a real MirrorCard; their right to take it back is unconditional. The
    /// allowlist governs ENTRY only. Exit is always open.
    ///
    /// GRANTS ARE VALIDATED AGAINST THE MIRROR; REVOCATIONS ARE NOT.
    /// Granting used to accept ANY uint256, including ids that do not exist yet. That silently
    /// pre-authorised the future: seed `[1..1000]` from a spreadsheet today and every mirror
    /// minted tomorrow — none of them audited, none of them in the vault — is born wrappable.
    /// Given that only 45 of 667 existing mirrors are actually backed, an allowlist that
    /// auto-approves unminted ids inverts the entire safety posture. So a grant now requires
    /// `mirror.solanaMint(id) != 0`, which is true only for an id MirrorCard has really minted
    /// and not yet burned — the operator must be asserting something about a card that exists.
    ///
    /// Revocation stays unconditional on purpose: a mirror that was redeemed and burned has
    /// had its `solanaMint` deleted by `MirrorCard._burnCard`, and that is precisely the id you
    /// most want to be able to strike off the list. Validating revocations would make the
    /// worst entries the only ones you could not remove.
    function setBacked(uint256[] calldata ids, bool ok) external onlyOperator {
        for (uint256 i = 0; i < ids.length; i++) {
            if (ok) require(mirror.solanaMint(ids[i]) != bytes32(0), "mirror not minted");
            isBacked[ids[i]] = ok;
            emit BackedSet(ids[i], ok);
        }
    }

    /// @notice Pause NEW wraps. `unwrap` is intentionally NOT pausable — see `unwrap`.
    function setWrapPaused(bool paused) external onlyOwner {
        wrapPaused = paused;
        emit WrapPausedSet(paused);
    }

    // ============================ wrap / unwrap ============================

    /// @notice Deposit a MirrorCard and mint its freely-tradable twin (same tokenId).
    /// Caller must `mirror.setApprovalForAll(address(this), true)` first — which is only
    /// possible once the MirrorCard owner has run `mirror.setMover(address(this), true)`,
    /// because MirrorCard.setApprovalForAll reverts for non-movers.
    ///
    /// Requirements, in the order they matter:
    ///   1. the id is on the audited-backed allowlist        (no phantoms, ever);
    ///   2. the caller actually owns the mirror;
    ///   3. the mirror is `Free`. We are a mover, and movers BYPASS MirrorCard's state gate
    ///      in `_update`, so the gate is re-imposed HERE (same reason PrizeVault.deposit
    ///      re-checks it). Without this line a holder could `redeem()` and then wrap the
    ///      Redeeming mirror, selling the twin while the physical card ships to them.
    ///      Since LAYER 1 this check ALSO catches a live Collector Crypt listing, because the
    ///      backend will not create one unless the holder first drove the mirror to ListedCC;
    ///   4. an unexpired, unused, operator-signed `WrapPermit` for exactly
    ///      (mirrorTokenId, msg.sender, wrapNonce[mirrorTokenId], deadline). See LAYER 2.
    ///
    /// @param deadline unix seconds the permit expires at; must be in (now, now + MAX_PERMIT_TTL].
    /// @param permit   EIP-712 signature over WRAP_PERMIT_TYPEHASH by an operator (or the owner).
    function wrap(uint256 mirrorTokenId, uint256 deadline, bytes calldata permit) external nonReentrant {
        require(!wrapPaused, "wraps paused");
        require(isBacked[mirrorTokenId], "not backed"); // PHANTOM GUARD — do not weaken
        require(mirror.ownerOf(mirrorTokenId) == msg.sender, "not mirror owner");
        require(mirror.state(mirrorTokenId) == MIRROR_FREE, "mirror not free");
        _consumeWrapPermit(mirrorTokenId, msg.sender, deadline, permit); // CC-LISTING GUARD

        wrappedBy[mirrorTokenId] = msg.sender;

        // Pull first (plain transferFrom: no receiver hook, no reentrancy), then mint.
        mirror.transferFrom(msg.sender, address(this), mirrorTokenId);
        _safeMint(msg.sender, mirrorTokenId);

        emit Wrapped(mirrorTokenId, msg.sender);
    }

    /// @notice Verify and burn a `WrapPermit`. Reverts unless the signature is by a current
    /// operator (or the owner) over the exact tuple being wrapped, right now.
    ///
    /// The nonce bump is what makes it single-use, and it lives here rather than in `unwrap`
    /// deliberately: a permit is spent by the wrap it authorises, so a user who obtains a
    /// permit and then does not use it cannot bank it against a LATER state of the world
    /// (they can hold it, but only until `deadline`, which is at most MAX_PERMIT_TTL away).
    function _consumeWrapPermit(uint256 mirrorTokenId, address wrapper, uint256 deadline, bytes calldata permit)
        internal
    {
        require(deadline >= block.timestamp, "permit expired");
        require(deadline <= block.timestamp + MAX_PERMIT_TTL, "permit deadline too far"); // staleness cap
        bytes32 digest = wrapPermitDigest(mirrorTokenId, wrapper, wrapNonce[mirrorTokenId], deadline);
        address signer = _recoverPermitSigner(digest, permit);
        require(signer != address(0) && (isOperator[signer] || signer == owner()), "bad wrap permit");
        wrapNonce[mirrorTokenId]++;
    }

    /// Try each attestor we know about. `SignatureChecker` covers both plain EOA signatures and
    /// ERC-1271 contract signers (so the ops key can be a Safe), but ERC-1271 verification is a
    /// per-address query, not a recovery — so recover the EOA case first and fall back to asking
    /// the owner/operator addresses directly. Returns address(0) when nothing validates.
    function _recoverPermitSigner(bytes32 digest, bytes calldata permit) internal view returns (address) {
        if (permit.length == 65) {
            bytes32 r;
            bytes32 s;
            uint8 v;
            bytes calldata p = permit;
            assembly {
                r := calldataload(p.offset)
                s := calldataload(add(p.offset, 32))
                v := byte(0, calldataload(add(p.offset, 64)))
            }
            // Reject the malleable high-s half and bogus v outright rather than recovering junk.
            if (v == 27 || v == 28) {
                if (uint256(s) <= 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) {
                    address rec = ecrecover(digest, v, r, s);
                    if (rec != address(0) && (isOperator[rec] || rec == owner())) return rec;
                }
            }
        }
        // ERC-1271 path: the only contract signer we will consult is the owner (a Safe/multisig).
        if (SignatureChecker.isValidERC1271SignatureNow(owner(), digest, permit)) return owner();
        return address(0);
    }

    /// @notice The exact EIP-712 digest the backend must sign for a given wrap. Exposed so ops
    /// tooling and tests never have to re-derive the domain separator by hand.
    function wrapPermitDigest(uint256 mirrorTokenId, address wrapper, uint256 nonce, uint256 deadline)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(
            keccak256(abi.encode(WRAP_PERMIT_TYPEHASH, mirrorTokenId, wrapper, nonce, deadline))
        );
    }

    /// @notice Burn the twin and take the mirror back. Gated ONLY on holding the twin, so
    /// whoever bought it on OpenSea can exit — the original wrapper has no special right.
    ///
    /// Deliberately reads NEITHER `wrapPaused` NOR `isBacked`: a pause is for stopping new
    /// risk, and a revocation is for stopping new mints. Neither is a reason to trap someone
    /// else's deposited asset. Exit is always open.
    function unwrap(uint256 tokenId) external nonReentrant {
        _unwrapTo(tokenId, msg.sender);
    }

    /// @notice Same as `unwrap`, but the twin holder names the recipient (useful when the
    /// holder is a contract or a custody wallet). Still gated on holding the twin.
    function unwrapTo(uint256 tokenId, address to) external nonReentrant {
        require(to != address(0), "to=0");
        _unwrapTo(tokenId, to);
    }

    /// AUTO-REVOKES `isBacked`. The allowlist entry is an assertion with an implicit scope:
    /// "as of the audit, this card is in the SCALPERS Solana vault AND this wrapper is holding
    /// the mirror, so it cannot leave". Unwrapping ends the second half. The mirror goes back
    /// to a human who is now free to `redeem()` it — the physical card ships out, the vault no
    /// longer holds it — and NOTHING on chain would have told this contract. Leaving `isBacked`
    /// true across that boundary meant a stale, permanent pre-authorisation: unwrap, redeem the
    /// card, wait for the mirror to settle out of `Syncing`, then re-wrap the now-empty mirror
    /// and sell the twin. That is the phantom guard defeating itself with its own memory.
    ///
    /// So backing expires at the vault boundary. A LEGITIMATE re-wrap is still possible and is
    /// not even hard — it just costs a FRESH operator attestation: ops re-confirms the card is
    /// still in the vault and calls `setBacked([id], true)` again, exactly the audited assertion
    /// that let the id in the first time. Re-auditing one card is cheap; assuming a card that
    /// left our custody is still there is not.
    function _unwrapTo(uint256 tokenId, address to) internal {
        require(_ownerOf(tokenId) == msg.sender, "not twin owner");
        _burn(tokenId);
        delete wrappedBy[tokenId];
        if (isBacked[tokenId]) {
            isBacked[tokenId] = false;
            emit BackedSet(tokenId, false); // same event as a manual revoke: one auditable log stream
        }
        mirror.transferFrom(address(this), to, tokenId);
        emit Unwrapped(tokenId, to);
    }

    // ============================ metadata ============================

    /// @notice Proxy straight to MirrorCard so the twin shows the real graded-card art and
    /// traits on OpenSea. One metadata source of truth, no duplicate service to drift.
    function tokenURI(uint256 tokenId) public view override returns (string memory) {
        require(_ownerOf(tokenId) != address(0), "nonexistent token");
        return mirror.tokenURI(tokenId);
    }

    // ============================ escrow plumbing ============================

    /// @notice Accept `safeTransferFrom` deposits so a mirror pushed in that way does not
    /// revert on the receiver check. Only the MirrorCard is accepted — nothing else should
    /// ever be parked here. NOTE: arriving this way mints NO twin (we cannot verify the
    /// allowlist/state invariants from a push we did not initiate, and auto-minting from a
    /// hook would be a phantom-shaped hole). Such a mirror is recovered with `rescue`.
    function onERC721Received(address, address, uint256, bytes calldata) external view returns (bytes4) {
        require(msg.sender == address(mirror), "unexpected nft");
        return IERC721Receiver.onERC721Received.selector;
    }

    /// @notice Return a mirror that landed here WITHOUT going through `wrap` (a direct
    /// transferFrom / safeTransferFrom by a confused holder), which would otherwise sit here
    /// with no twin to redeem it.
    ///
    /// SAFETY: `_ownerOf(mirrorTokenId) == address(0)` — i.e. NO live twin carries this id —
    /// is the whole guard, and it is exact because the twin id IS the mirror id. If a twin
    /// exists, that mirror is somebody's collateral and this function cannot touch it, no
    /// matter who calls. There is no force flag and no owner override.
    function rescue(uint256 mirrorTokenId, address to) external onlyOperator {
        require(to != address(0), "to=0");
        require(_ownerOf(mirrorTokenId) == address(0), "twin live"); // backs a live twin — hands off
        require(mirror.ownerOf(mirrorTokenId) == address(this), "not held");
        mirror.transferFrom(address(this), to, mirrorTokenId);
        emit MirrorRescued(mirrorTokenId, to);
    }

    // ============================ views ============================

    /// @notice True iff mirror `id` is currently escrowed against a live twin.
    function isWrapped(uint256 tokenId) external view returns (bool) {
        return _ownerOf(tokenId) != address(0);
    }

    // ---------------------------------------------------------------------------
    // NO TRANSFER GATING. On purpose. There is deliberately no `_update` override, no
    // `setApprovalForAll` override, no operator filter, no royalty enforcement hook and no
    // pause on transfers. This contract is a vanilla ERC-721 so Seaport/OpenSea just work.
    // Every custody rule lives on the MirrorCard side, where the real card is.
    // ---------------------------------------------------------------------------
}
