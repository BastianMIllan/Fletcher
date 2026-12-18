// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";

/// @notice The single MirrorCard view the verifier needs: the live mint -> tokenId map. Reading it
///         is what lets a burn ack be pinned to ONE lifecycle instance (see BURN ACK BINDING).
interface IMirrorCardView {
    function tokenOfMint(bytes32 mint) external view returns (uint256);
}

/// @title FletcherAckVerifierV2
/// @notice Drop-in replacement for the live FletcherAckVerifier: the contract MirrorCard is
///         pointed at via `setWormhole(...)`. It is NOT a bridge. Wormhole never shipped for
///         Robinhood Chain, so MirrorCard's `IWormhole` slot is filled by this house-signed
///         stand-in — it satisfies the same three functions MirrorCard calls
///         (`publishMessage`, `messageFee`, `parseAndVerifyVM`) and nothing else.
///
///         WHY V2 EXISTS
///         The V1 verifier is deliberately THAW-ONLY: it accepts exactly one ack action,
///         ACK_OWNER_SYNCED(1), so the always-on keeper key can only ever unfreeze a card.
///         That was the right call after the 33-card brick, but it also means there is no path
///         to RETIRE a mirror. The audit found 622 phantom mirrors (521 treasury, 101 user)
///         with no real card behind them in the Solana vault, all sitting in state Free(1).
///         Retiring them needs `settle()` to accept a burn ack — which V1 can never produce.
///
///         WHY TWO KEYS (this is half the security story)
///         The thaw keeper is a hot, always-on, gas-paying worker. Its key lives on a server
///         and signs unattended, thousands of times. A key like that WILL eventually leak.
///         Burning a mirror destroys a user's claim on a real graded card — it is the single
///         most destructive action in the system and must never be reachable from the hot key.
///         So the signer is routed BY ACTION:
///           action 1 ACK_OWNER_SYNCED -> must be signed by `thawSigner` (hot keeper key)
///           action 2 ACK_REDEEMED     -> must be signed by `burnSigner` (cold, manual, offline)
///           action 3 ACK_CC_SOLD      -> must be signed by `burnSigner`
///         A burn ack presented with a thaw signature is rejected, and a thaw ack presented
///         with a burn signature is rejected too (the cold key should never be used for routine
///         traffic — if it appears on the thaw path, something is wrong and we stop). Anything
///         else is rejected outright. Compromising the keeper still cannot destroy a card.
///
///         ---------------------------------------------------------------------------------
///         WIRE FORMAT — TWO SHAPES, AND WHY THEY DIFFER
///         ---------------------------------------------------------------------------------
///         Common envelope (identical to V1, both shapes):
///           inner = abi.encode(uint256 block.chainid, address verifier, uint16 chain,
///                              bytes32 emitter, uint64 seq, bytes payload)
///           sig   = EIP-191 personal_sign over keccak256(inner)
///           vaa   = abi.encode(uint16 chain, bytes32 emitter, uint64 seq, bytes payload,
///                              bytes sig)
///         `inner` is the domain separator: it binds the ack to THIS chain, THIS verifier
///         address, and the declared emitter, so a signature harvested from a testnet, from an
///         older verifier deployment, or for a different emitter cannot be replayed here.
///         `hash` is returned as keccak256(inner) — MirrorCard keys its `consumedVAA` replay
///         guard on it, so it must be unique per ack; `seq` (a monotonic, time-seeded counter
///         in the keeper) is what makes it unique. NOTE the payload is a field of `inner`, so
///         EVERY payload byte — including the burn shape's new deadline and tokenId — is
///         covered by the signature and by the replay hash. There is no unsigned tail.
///
///         THAW payload — EXACTLY 33 bytes, frozen forever:
///           abi.encodePacked(uint8 action, bytes32 mint)
///         DO NOT EXTEND THIS. It is byte-identical to V1 and to what the running keeper
///         builds in `src/mirror-thaw.ts` (`buildAck`) and `scripts/sync-keeper.mjs`. Those
///         are hot, unattended, already-deployed processes that we do not get to redeploy
///         atomically with this contract: the verifier is swapped in by a single
///         `setWormhole()` call while the keeper keeps running against the old binary. If the
///         thaw shape drifted by one byte, every card in State.Syncing at cutover would fail
///         `settle()` and stay frozen — that exact failure already cost us 33 cards once. So
///         thaw is length-checked `== 33`: not merely tolerated at 33, but REQUIRED to be 33,
///         which also stops a burn-shaped payload from being smuggled down the cheap hot-key
///         path. A future thaw extension needs a new verifier AND a keeper release, in that
///         order, with the keeper's `signer()` boot check as the interlock.
///
///         BURN payload — EXACTLY 73 bytes (new in V2):
///           abi.encodePacked(uint8 action, bytes32 mint, uint64 deadline, uint256 tokenId)
///           offsets:          0            1             33               41      (end 73)
///         Extending is safe because MirrorCard's `_parseAck` reads `payload[0]` and the next
///         32 bytes and IGNORES any trailing bytes (it only asserts `length >= 33`). So the
///         deployed, unchangeable MirrorCard consumes a 73-byte burn payload exactly as it
///         consumes a 33-byte one, and the extra fields are ours to enforce here. Burn acks
///         are produced by hand, by a human, with the cold key (`scripts/burn-ack.cjs`) — there
///         is no unattended process to break, which is precisely why the burn shape is the one
///         we get to change and the thaw shape is not.
///
///         ---------------------------------------------------------------------------------
///         BURN ACK BINDING — deadline + tokenId (the fix for the "permanently armed ack")
///         ---------------------------------------------------------------------------------
///         V1-shaped burn acks were unbounded in both time and target, and MirrorCard's
///         settle() makes that far worse than it looks:
///
///           consumedVAA[vm.hash] = true;      // <-- set BEFORE the state checks
///           ... require(state[tokenId] == State.Redeeming, "not redeeming");
///
///         A burn ack submitted while the token is in the wrong state REVERTS, and a reverted
///         transaction rolls back the `consumedVAA` write too. The ack is therefore NOT
///         consumed — it stays valid, permanently, with no expiry. Combined with routing by
///         mint alone (`tokenOfMint[mint] -> tokenId`), a burn ack signed today for a treasury
///         phantom could be held and replayed years later against a DIFFERENT lifecycle
///         instance of the same Solana mint: the phantom gets burned and re-mirrored to a real
///         user, that user later calls `redeem()` for the genuine card, and the stale ack — now
///         landing on their brand-new tokenId while it sits in Redeeming — burns it. That is a
///         real user's claim on a real graded card destroyed by a signature meant for a
///         phantom. Same shape of bug via the mover race: a mover can move a Redeeming token,
///         overwriting the state, leaving a pre-signed ack armed and waiting.
///
///         V2 binds each burn ack to one moment and one token:
///           * `deadline`  — `block.timestamp <= deadline` or the ack is dead. Burn acks are
///                           minted by hand for a runbook that executes in minutes; a short TTL
///                           (default 1 hour in the runbook script) means an ack that misses its
///                           window has to be re-signed by the cold key, deliberately, again.
///                           An ack can no longer sit armed indefinitely.
///                           AND, symmetrically, `deadline - block.timestamp <= maxBurnAckTtl`
///                           (default 24h). Without the upper bound the deadline is only a
///                           CONVENTION of the runbook script: the cold key could sign
///                           `deadline = type(uint64).max` and re-create the permanently-armed
///                           ack this field exists to kill — off-chain discipline enforcing an
///                           on-chain invariant, which is not enforcement at all. The cap is a
///                           contract-level ceiling on what ANY burn ack can commit to, so the
///                           blast radius of a compromised or coerced cold key is bounded to one
///                           day rather than forever. See MAX_BURN_ACK_TTL below.
///           * `tokenId`   — the signed tokenId must equal the LIVE `MirrorCard.tokenOfMint(mint)`
///                           at verification time. tokenIds are strictly increasing and never
///                           reused (`nextId++`), so a re-mirrored mint always has a different
///                           tokenId than the instance the cold key signed for. A stale ack
///                           therefore cannot cross a burn/re-mint boundary and reach an
///                           innocent holder. This lookup is a single `view` staticcall into
///                           MirrorCard, which is why `mirror` is bound at construction.
///         Both fields live inside the signed payload, so neither can be edited by a submitter.
///
///         ---------------------------------------------------------------------------------
///         OUTBOUND AUTHENTICATION — publishMessage is MirrorCard-only
///         ---------------------------------------------------------------------------------
///         V1's `publishMessage` was callable by anyone. `LogMessagePublished` is what the
///         Solana-side operator reads and acts on BY HAND, so an open publish let any EOA emit
///         a perfectly-shaped forged intent — e.g. a Redeem `[2][mint][attackerWallet]` naming
///         one of the 45 real vault-backed mirrors — and trick the operator into releasing a
///         genuine graded card to an address of the attacker's choosing. V2 requires
///         `msg.sender == mirror`. `mirror` is immutable and set in the constructor: the
///         verifier is deployed BEFORE it is wired in, and MirrorCard (0x95f0…0dBB) already
///         exists, so its address is known at deploy time. Immutable rather than owner-settable
///         on purpose — there is no legitimate reason to re-point it, and a settable pointer is
///         one compromised-owner transaction away from re-opening this exact hole. There is
///         consequently no setter for it and no setter event; the binding is announced once via
///         `MirrorSet` at construction so log tooling can index it.
contract FletcherAckVerifierV2 is Ownable {
    using ECDSA for bytes32;

    /// @dev Byte-for-byte the struct in MirrorCard's `IWormhole`. The ABI encoding of the
    ///      return tuple must match exactly or `settle()` reverts on decode. Do not reorder.
    struct Signature {
        bytes32 r;
        bytes32 s;
        uint8 v;
        uint8 guardianIndex;
    }

    struct VM {
        uint8 version;
        uint32 timestamp;
        uint32 nonce;
        uint16 emitterChainId;
        bytes32 emitterAddress;
        uint64 sequence;
        uint8 consistencyLevel;
        bytes payload;
        uint32 guardianSetIndex;
        Signature[] signatures;
        bytes32 hash;
    }

    // ---- ack actions (mirror of MirrorCard's private constants) ----
    uint8 private constant ACK_OWNER_SYNCED = 1; // thaw: Syncing -> Free   (hot key)
    uint8 private constant ACK_REDEEMED = 2; //     burn: Redeeming -> None (cold key)
    uint8 private constant ACK_CC_SOLD = 3; //      burn: ListedCC  -> None (cold key)

    // ---- payload shapes (see WIRE FORMAT above) ----
    /// `[action:u8][mint:bytes32]` — frozen; the running keeper's exact output.
    uint256 public constant THAW_PAYLOAD_LEN = 33;
    /// `[action:u8][mint:bytes32][deadline:u64][tokenId:u256]` — V2 burn shape.
    uint256 public constant BURN_PAYLOAD_LEN = 73;

    // ---- burn ack time-to-live cap (see BURN ACK BINDING) ----
    /// The shipped cap, and the value `maxBurnAckTtl` starts at. 24h is chosen to be far longer
    /// than any real runbook (`scripts/burn-ack.cjs` defaults to a 1-hour TTL and reads this cap
    /// off chain to refuse anything longer BEFORE the cold key is asked to sign) while still
    /// being short enough that a leaked, in-flight ack dies of old age rather than waiting out a
    /// re-mirror. It is a CEILING on the signed deadline, not a schedule: an ack signed with a
    /// 10-minute TTL is unaffected by it.
    uint64 public constant MAX_BURN_ACK_TTL = 24 hours;
    /// Absolute bound on what the owner may raise the cap to. The owner is already trusted with
    /// `setBurnSigner` — a strictly more powerful lever — so a settable TTL grants no new
    /// capability; this ceiling exists to make a fat-fingered `setBurnAckTtl(type(uint64).max)`
    /// impossible rather than merely unlikely. A window longer than a week is not a runbook.
    uint64 public constant BURN_ACK_TTL_CEILING = 7 days;
    /// And a floor, because a cap below the time it takes to get a signed ack from an air-gapped
    /// machine into a mined block would brick the burn path entirely — the same class of
    /// self-inflicted outage as the thaw drift, just reached through a config value.
    uint64 public constant BURN_ACK_TTL_FLOOR = 5 minutes;

    /// The LIVE cap. Settable so the burn path can be tightened (or, within the ceiling, relaxed
    /// for a slow signing ceremony) without redeploying the verifier — and redeploying the
    /// verifier means another `setWormhole` cutover, which is the single riskiest operation this
    /// system has. Checked at VERIFICATION time, so lowering it retroactively kills longer acks
    /// that are already signed and in flight. That is the desired direction: tightening is
    /// immediate, and there is no window in which an old, over-long ack is grandfathered in.
    uint64 public maxBurnAckTtl = MAX_BURN_ACK_TTL;

    /// The one MirrorCard this verifier serves. Immutable: the only address allowed to
    /// `publishMessage`, and the source of truth for the burn ack's tokenId binding.
    address public immutable mirror;

    /// Hot keeper key. Signs ACK_OWNER_SYNCED only. Leaking it can, at worst, unfreeze cards.
    address public thawSigner;
    /// Cold key. Signs burn acks only. Never on a server, never in a .env, never reused.
    address public burnSigner;

    /// Monotonic counter returned by `publishMessage`. MirrorCard ignores the value, but the
    /// real bridge returns an increasing sequence and callers/indexers may rely on it.
    uint64 public sequence;

    event ThawSignerSet(address indexed previous, address indexed current);
    event BurnSignerSet(address indexed previous, address indexed current);
    /// Emitted at construction (previous = 0) and on every owner change of the cap.
    event BurnAckTtlSet(uint64 previous, uint64 current);
    /// Announced once, at construction. There is no `setMirror` — the binding is immutable.
    event MirrorSet(address indexed mirror);
    /// Same shape as the core bridge's event so existing log tooling keeps working: every
    /// MirrorCard intent (SetOwner / Redeem / ListCc / CancelCc) still lands in the logs and
    /// is what the Solana-side operator acts on by hand.
    event LogMessagePublished(
        address indexed sender, uint64 sequence, uint32 nonce, bytes payload, uint8 consistencyLevel
    );

    /// @param owner_ the MirrorCard owner/operator multisig-or-EOA (0x6425…9760 in prod)
    /// @param mirror_ the LIVE MirrorCard (0x95f075bEcc129c1f410D8221fe4855d13Bf20dBB in prod).
    ///        It already exists at deploy time; this verifier is deployed second and wired in
    ///        afterwards with `MirrorCard.setWormhole(address(this), 1)`.
    /// @param thawSigner_ hot keeper ack key (must equal the keeper's ACK_SIGNER_KEY address)
    /// @param burnSigner_ cold burn-authority key — MUST be a different key than thawSigner_
    constructor(address owner_, address mirror_, address thawSigner_, address burnSigner_)
        Ownable(owner_)
    {
        require(mirror_ != address(0), "mirror=0");
        require(thawSigner_ != address(0), "thaw signer=0");
        require(burnSigner_ != address(0), "burn signer=0");
        // The separation IS the security property. If the two keys are the same address, a
        // leaked keeper key burns cards — refuse to deploy in that configuration.
        require(thawSigner_ != burnSigner_, "signers must differ");
        mirror = mirror_;
        thawSigner = thawSigner_;
        burnSigner = burnSigner_;
        emit MirrorSet(mirror_);
        emit ThawSignerSet(address(0), thawSigner_);
        emit BurnSignerSet(address(0), burnSigner_);
        // Announced, not parameterised: the constructor signature stays (owner, mirror, thaw,
        // burn) so the deploy runbook and every reviewer read the same four arguments they
        // already know. The cap ships at its documented default and is tuned, if ever, by tx.
        emit BurnAckTtlSet(0, maxBurnAckTtl);
    }

    // ============================ admin ============================
    /// Rotate the hot keeper key. The keeper reads `signer()` at boot and disables itself on a
    /// mismatch, so rotate here first, then restart the worker with the new key.
    function setThawSigner(address s) external onlyOwner {
        require(s != address(0), "thaw signer=0");
        require(s != burnSigner, "signers must differ");
        address prev = thawSigner;
        thawSigner = s;
        emit ThawSignerSet(prev, s);
    }

    /// Rotate the cold burn key. Setting it is the only lever that changes what can destroy a
    /// mirror; it stays onlyOwner and is expected to be exercised roughly never.
    function setBurnSigner(address s) external onlyOwner {
        require(s != address(0), "burn signer=0");
        require(s != thawSigner, "signers must differ");
        address prev = burnSigner;
        burnSigner = s;
        emit BurnSignerSet(prev, s);
    }

    /// Tighten (or, within BURN_ACK_TTL_CEILING, relax) the cap on how far out a burn ack's
    /// deadline may be signed. Takes effect immediately for acks not yet submitted, including
    /// ones already signed — see `maxBurnAckTtl`.
    function setBurnAckTtl(uint64 ttl) external onlyOwner {
        require(ttl >= BURN_ACK_TTL_FLOOR, "ttl below floor");
        require(ttl <= BURN_ACK_TTL_CEILING, "ttl above ceiling");
        uint64 prev = maxBurnAckTtl;
        maxBurnAckTtl = ttl;
        emit BurnAckTtlSet(prev, ttl);
    }

    /// V1 compatibility shim. `src/mirror-thaw.ts` calls `verifier.signer()` at boot and
    /// hard-disables itself ("not wasting gas on reverting settles") unless it equals its
    /// ACK_SIGNER_KEY address; `scripts/sync-keeper.mjs` pins its VERIFIER env against
    /// `MirrorCard.wormhole()` and exits on a mismatch. Dropping this getter would silently
    /// stop every thaw from the worker — it is load-bearing, keep it.
    function signer() external view returns (address) {
        return thawSigner;
    }

    // ==================== IWormhole: outbound (Base -> Solana) ====================
    /// No-op sink for MirrorCard's `_publish`. MirrorCard calls this on EVERY transfer, redeem,
    /// list and cancel — if it reverts for MirrorCard, all of those revert and the collection
    /// freezes. It must therefore stay cheap and non-reverting FOR MIRRORCARD.
    ///
    /// It is NOT unconditional: only `mirror` may publish. `LogMessagePublished` is a
    /// human-actioned instruction to the Solana vault operator, so an open publish is a forged
    /// custody instruction (see OUTBOUND AUTHENTICATION above). Every real caller is MirrorCard
    /// itself, so this gate costs the happy path one SLOAD-free immutable compare.
    function publishMessage(uint32 nonce, bytes memory payload, uint8 consistencyLevel)
        external
        payable
        returns (uint64)
    {
        require(msg.sender == mirror, "not mirror");
        uint64 s = ++sequence;
        emit LogMessagePublished(msg.sender, s, nonce, payload, consistencyLevel);
        return s;
    }

    /// Always zero. MirrorCard forwards exactly `messageFee()` wei with each publish; charging
    /// anything would drain the card contract's balance and revert transfers once it empties.
    function messageFee() external pure returns (uint256) {
        return 0;
    }

    // ==================== IWormhole: inbound (ack verification) ====================
    /// Decode a house-signed ack and report whether it is authentic. Returns `(vm, false,
    /// reason)` rather than reverting wherever possible, because MirrorCard does
    /// `require(valid, reason)` — surfacing the reason string makes a failed settle debuggable
    /// from the tx trace instead of an opaque revert.
    function parseAndVerifyVM(bytes calldata encodedVM)
        external
        view
        returns (VM memory vm, bool valid, string memory reason)
    {
        (uint16 chain, bytes32 emitter, uint64 seq, bytes memory payload, bytes memory sig) =
            abi.decode(encodedVM, (uint16, bytes32, uint64, bytes, bytes));

        // Rebuild the signed preimage from the fields as presented. Every field is inside the
        // digest, so tampering with any of them (chain, emitter, seq, payload) simply recovers
        // a different address and fails the signer check below. `address(this)` + `chainid`
        // pin the ack to this deployment on this chain.
        bytes32 innerHash =
            keccak256(abi.encode(block.chainid, address(this), chain, emitter, seq, payload));

        vm.emitterChainId = chain;
        vm.emitterAddress = emitter;
        vm.sequence = seq;
        vm.payload = payload;
        vm.hash = innerHash; // MirrorCard's replay key — unique per (chain, verifier, seq, payload)

        // MirrorCard re-parses the payload itself; we need the action byte to route the signer
        // check, so guard the length here rather than reading past the end.
        if (payload.length < THAW_PAYLOAD_LEN) return (vm, false, "short ack payload");
        uint8 action = uint8(payload[0]);

        // Which key is allowed to authorize THIS action, and what shape that action's payload
        // must be. Unknown actions never get a signer. The length is checked per-action and
        // EXACTLY, so a burn payload cannot be presented as a thaw (or vice versa) to pick up
        // the wrong signer or skip the burn bindings below.
        address expected;
        bool isBurn;
        if (action == ACK_OWNER_SYNCED) {
            if (payload.length != THAW_PAYLOAD_LEN) return (vm, false, "bad thaw ack length");
            expected = thawSigner;
            reason = "bad ack signer"; // pre-set: the keeper's docs quote this exact string
        } else if (action == ACK_REDEEMED || action == ACK_CC_SOLD) {
            if (payload.length != BURN_PAYLOAD_LEN) return (vm, false, "bad burn ack length");
            expected = burnSigner;
            isBurn = true;
            reason = "bad burn signer";
        } else {
            return (vm, false, "bad ack action");
        }

        // EIP-191 personal_sign over the 32-byte inner hash — this is what
        // `Wallet.signMessage(getBytes(keccak256(inner)))` produces off-chain.
        (address recovered, ECDSA.RecoverError err,) =
            MessageHashUtils.toEthSignedMessageHash(innerHash).tryRecover(sig);
        // tryRecover instead of recover: a malformed signature comes back as an error we can
        // report, and — critically — never as address(0) silently matching an unset signer.
        if (err != ECDSA.RecoverError.NoError || recovered == address(0)) {
            return (vm, false, "bad ack sig");
        }
        if (recovered != expected) return (vm, false, reason);

        // ---- burn-only bindings: the ack is authentic, now check it is still THIS ack's moment
        // and THIS ack's token. Deliberately after the signature check so these reasons only
        // ever describe an ack the cold key really did sign.
        // Split into its own frame: parseAndVerifyVM already carries the decoded VM fields plus
        // the signature locals, and inlining the four decodeAck outputs and the try/catch here
        // pushes solc past 16 stack slots ("Stack too deep") under the non-viaIR pipeline.
        if (isBurn) {
            string memory burnErr = _checkBurnBindings(payload);
            if (bytes(burnErr).length != 0) return (vm, false, burnErr);
        }

        return (vm, true, "");
    }

    /// Burn-only bindings. Returns "" when the ack is still valid for this moment and this
    /// token, or the failure reason. Callers must run this ONLY after the signature check, so
    /// every reason here describes an ack the cold key really did sign.
    function _checkBurnBindings(bytes memory payload) private view returns (string memory) {
        (, bytes32 mint, uint64 deadline, uint256 tokenId) = decodeAck(payload);

        // Time bound, LOWER half: a burn ack that missed its window is dead and must be
        // re-signed by the cold key. Without this, an ack that reverts on MirrorCard's state
        // check is never consumed (consumedVAA rolls back with the revert) and stays armed
        // forever.
        if (block.timestamp > deadline) return "burn ack expired";

        // Time bound, UPPER half: and the window itself is capped. The lower half alone only
        // works if the deadline is SHORT, and nothing but the runbook script's own politeness
        // made it short — the cold key signs the payload, so it also chooses the deadline, and
        // `type(uint64).max` would rebuild the permanently-armed ack exactly. Capping the
        // distance here moves that guarantee from a convention into the contract: no signature,
        // from any key, can commit this verifier to a burn more than `maxBurnAckTtl` away.
        // Evaluated against the CURRENT block, so an in-flight ack only ever gets closer to its
        // deadline and this check only loosens with time — it can never expire an ack early.
        // Subtraction is safe: the branch above guarantees deadline >= block.timestamp.
        if (uint256(deadline) - block.timestamp > maxBurnAckTtl) return "burn ack ttl too long";

        // Target bound: the signed tokenId must be the mint's CURRENT tokenId. tokenIds are
        // never reused, so this severs a stale ack from any later lifecycle instance of the
        // same mint — the re-mirror path that would otherwise burn an innocent holder's card.
        if (tokenId == 0) return "burn ack tokenId=0";
        uint256 live;
        try IMirrorCardView(mirror).tokenOfMint(mint) returns (uint256 t) {
            live = t;
        } catch {
            // MirrorCard is the only address we ever call and it is immutable, so this is
            // unreachable in practice; fail closed rather than burn on an unknown state.
            return "mirror lookup failed";
        }
        if (tokenId != live) return "burn ack tokenId mismatch";

        return "";
    }

    // ==================== payload helpers (runbook + tooling) ====================
    /// Decode either payload shape. `deadline` and `tokenId` are zero for a thaw payload, which
    /// carries neither. Exposed so `scripts/burn-ack.cjs` and any reviewer can read back exactly
    /// what a signed ack commits to without re-implementing the offsets.
    function decodeAck(bytes memory payload)
        public
        pure
        returns (uint8 action, bytes32 mint, uint64 deadline, uint256 tokenId)
    {
        require(payload.length >= THAW_PAYLOAD_LEN, "short ack payload");
        action = uint8(payload[0]);
        // `payload` points at its length word; data starts one word in, mint at data offset 1.
        assembly {
            mint := mload(add(add(payload, 0x20), 1))
        }
        if (payload.length >= BURN_PAYLOAD_LEN) {
            uint256 w;
            // 32 bytes read from data offset 33: the 8-byte deadline followed by the leading
            // 24 bytes of tokenId. Shift the deadline down out of the high end.
            assembly {
                w := mload(add(add(payload, 0x20), 33))
            }
            deadline = uint64(w >> 192);
            // tokenId occupies data offsets 41..72 — a clean 32-byte word.
            assembly {
                tokenId := mload(add(add(payload, 0x20), 41))
            }
        }
    }

    /// Build the V2 burn payload. The cold-key runbook uses this so the on-chain contract, not a
    /// local script, is the authority on the byte layout it is about to sign over.
    function encodeBurnPayload(uint8 action, bytes32 mint, uint64 deadline, uint256 tokenId)
        external
        pure
        returns (bytes memory)
    {
        require(action == ACK_REDEEMED || action == ACK_CC_SOLD, "not a burn action");
        return abi.encodePacked(action, mint, deadline, tokenId);
    }

    /// The exact bytes the cold key must sign for a given ack, and the digest MirrorCard will
    /// use as its replay key. `ethSignedHash` is what an offline signer (hardware wallet,
    /// air-gapped machine) should be shown before it approves a burn.
    function ackDigest(uint16 chain, bytes32 emitter, uint64 seq, bytes calldata payload)
        external
        view
        returns (bytes32 innerHash, bytes32 ethSignedHash)
    {
        innerHash = keccak256(abi.encode(block.chainid, address(this), chain, emitter, seq, payload));
        ethSignedHash = MessageHashUtils.toEthSignedMessageHash(innerHash);
    }
}
