// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @notice Wormhole core bridge (the parts we use): publish an authenticated message
///         (Base -> Solana) and verify a guardian-signed VAA (Solana -> Base).
interface IWormhole {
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

    function publishMessage(uint32 nonce, bytes memory payload, uint8 consistencyLevel)
        external
        payable
        returns (uint64 sequence);

    function messageFee() external view returns (uint256);

    function parseAndVerifyVM(bytes calldata encodedVM)
        external
        view
        returns (VM memory vm, bool valid, string memory reason);
}

/// @title MirrorCard
/// @notice Gold-standard mirror of a real Collector Crypt card held in the SCALPERS
///         Solana vault, 1:1. CANONICAL owner + lifecycle authority. Card-affecting
///         actions emit a **Wormhole message** that the Solana vault verifies + acts on
///         (guardian-signed VAA). See wrapper/PROTOCOL.md + wrapper/INTEGRATION.md.
///
///         Transfers are GATED — owner gift or the allowlisted marketplace only.
///         Any in-flight action locks the token (single-exit rule).
///
///         The Wormhole payload format (matches the vault's `parse_action`,
///         abi.encodePacked, big-endian): `[action:u8][mint:bytes32][..fields]`.
///           1 SetOwner : mint(32) + newOwner(address,20)
///           2 Redeem   : mint(32) + solDestination(bytes32,32)
///           3 ListCC   : mint(32) + price(uint64,8) + basePayout(address,20)
///           4 CancelCC : mint(32)
contract MirrorCard is ERC721, Ownable {
    enum State {
        None, //               0: doesn't exist / burned
        Free, //               1: held by owner, real card in vault, idle
        ListedBase, //         2: escrowed in the SCALPERS marketplace
        ListedCC, //           3: real card listed on CC; mirror frozen
        Redeeming, //          4: burn-to-release in flight
        SellingToScalpers, //  5: reserved (instant sell now goes through the Buyback desk)
        Syncing //             6: ownership changed; awaiting Solana owner-sync ack
    }

    mapping(uint256 => bytes32) public solanaMint; // tokenId => real card mint (raw Solana pubkey)
    mapping(uint256 => State) public state; //        per-token lifecycle
    mapping(address => bool) public isOperator; //    engine / relayer
    address public marketplace; //                    the primary allowlisted marketplace
    mapping(address => bool) public isMover; //        allowlisted transfer agents (marketplace, buyback desk)

    IWormhole public wormhole; //       Base core bridge; messages go to the Solana vault
    uint8 public consistencyLevel = 1; // 1 = finalized (safest for custody)

    uint256 public nextId = 1;
    string private _base;

    // ---- Solana -> Base settlement (VAA-verified) ----
    bytes32 public solanaEmitter; //                   the Solana vault's Wormhole emitter
    mapping(bytes32 => uint256) public tokenOfMint; //  raw Solana mint => tokenId (reverse map)
    mapping(bytes32 => bool) public consumedVAA; //     replay guard, keyed by VAA hash
    uint16 public constant SOLANA_CHAIN_ID = 1; //      Wormhole chain id for Solana
    // settlement ack actions from the vault — payload `[action:u8][mint:bytes32]`
    // (action 4 / buyback is intentionally absent: the Buyback desk transfers, never burns)
    uint8 private constant ACK_OWNER_SYNCED = 1;
    uint8 private constant ACK_REDEEMED = 2;
    uint8 private constant ACK_CC_SOLD = 3;

    // ---- lifecycle ----
    event Minted(uint256 indexed tokenId, address indexed to, bytes32 solanaMint);
    event Burned(uint256 indexed tokenId);
    event StateChanged(uint256 indexed tokenId, State state);
    event OperatorSet(address indexed op, bool allowed);
    event MarketplaceSet(address indexed marketplace);
    event MoverSet(address indexed mover, bool allowed);
    event WormholeSet(address indexed wormhole, uint8 consistencyLevel);
    event SolanaEmitterSet(bytes32 emitter);
    event Settled(uint256 indexed tokenId, uint8 action, bytes32 vaaHash);
    // ---- intent (also emitted as a Wormhole message when wired) ----
    event OwnerUpdate(uint256 indexed tokenId, address indexed newOwner, bytes32 solanaMint);
    event RedeemRequested(uint256 indexed tokenId, address indexed from, bytes32 solanaDestination, bytes32 solanaMint);
    event ListCCRequested(uint256 indexed tokenId, address indexed by, uint256 priceUsdc, address basePayout, bytes32 solanaMint);
    event CancelCCRequested(uint256 indexed tokenId, address indexed by, bytes32 solanaMint);

    constructor(address owner_, string memory baseURI_)
        ERC721("SCALPERS Mirror Card", "SCMC")
        Ownable(owner_)
    {
        _base = baseURI_;
    }

    modifier onlyOperator() {
        require(isOperator[msg.sender], "not operator");
        _;
    }

    /// Accept ETH to cover Wormhole message fees (0 on Base today, but be safe).
    receive() external payable {}

    // ============================ admin ============================
    function setOperator(address op, bool allowed) external onlyOwner {
        isOperator[op] = allowed;
        emit OperatorSet(op, allowed);
    }

    function setMarketplace(address m) external onlyOwner {
        if (marketplace != address(0)) {
            isMover[marketplace] = false;
            emit MoverSet(marketplace, false);
        }
        marketplace = m;
        if (m != address(0)) {
            isMover[m] = true;
            emit MoverSet(m, true);
        }
        emit MarketplaceSet(m);
    }

    /// Allowlist an additional transfer agent (e.g. the Buyback desk). Movers are the only
    /// addresses that may hold an approval or move a token they don't own.
    function setMover(address m, bool allowed) external onlyOwner {
        require(m != address(0), "mover=0");
        isMover[m] = allowed;
        emit MoverSet(m, allowed);
    }

    function setWormhole(address w, uint8 cl) external onlyOwner {
        wormhole = IWormhole(w);
        consistencyLevel = cl;
        emit WormholeSet(w, cl);
    }

    /// The canonical Solana vault emitter whose VAAs are the ONLY thing that can settle
    /// (burn / unlock) a mirror. Set once after the vault is deployed.
    function setSolanaEmitter(bytes32 emitter) external onlyOwner {
        solanaEmitter = emitter;
        emit SolanaEmitterSet(emitter);
    }

    function setBaseURI(string calldata baseURI_) external onlyOwner {
        _base = baseURI_;
    }

    // ============================ rip (mint) ============================
    function mint(address to, bytes32 solanaMint_) external onlyOperator returns (uint256 tokenId) {
        require(solanaMint_ != bytes32(0), "mint=0");
        require(tokenOfMint[solanaMint_] == 0, "already mirrored");
        tokenId = nextId++;
        solanaMint[tokenId] = solanaMint_;
        tokenOfMint[solanaMint_] = tokenId;
        _safeMint(to, tokenId);
        state[tokenId] = State.Free;
        emit Minted(tokenId, to, solanaMint_);
        emit StateChanged(tokenId, State.Free);
    }

    // ================= holder actions (owner + Free only) =================
    function redeem(uint256 tokenId, bytes32 solanaDestination) external {
        _ownerOnly(tokenId);
        _requireFree(tokenId);
        require(solanaDestination != bytes32(0), "dest=0");
        _setState(tokenId, State.Redeeming);
        emit RedeemRequested(tokenId, msg.sender, solanaDestination, solanaMint[tokenId]);
        _publish(abi.encodePacked(uint8(2), solanaMint[tokenId], solanaDestination));
        // mirror burns on settleRedeemed once the vault has released the real card (1:1)
    }

    // Instant sell is handled by the standalone Buyback desk (Buyback.sol): the house
    // pre-signs a price quote and the holder redeems it atomically (USDC out of the float,
    // mirror into house inventory). No burn, no Wormhole round-trip — the desk is a MirrorCard
    // `mover`, so the bought mirror just transfers to the treasury and re-syncs via SetOwner.

    function listOnCC(uint256 tokenId, uint256 priceUsdc, address basePayout) external {
        _ownerOnly(tokenId);
        _requireFree(tokenId);
        require(basePayout != address(0), "payout=0");
        require(priceUsdc <= type(uint64).max, "price overflow");
        _setState(tokenId, State.ListedCC);
        emit ListCCRequested(tokenId, msg.sender, priceUsdc, basePayout, solanaMint[tokenId]);
        _publish(abi.encodePacked(uint8(3), solanaMint[tokenId], uint64(priceUsdc), basePayout));
    }

    function cancelCC(uint256 tokenId) external {
        _ownerOnly(tokenId);
        require(state[tokenId] == State.ListedCC, "not listed on CC");
        _setState(tokenId, State.Free);
        emit CancelCCRequested(tokenId, msg.sender, solanaMint[tokenId]);
        _publish(abi.encodePacked(uint8(4), solanaMint[tokenId]));
    }

    // ============ marketplace hook (only the allowlisted marketplace) ============
    function lockForListing(uint256 tokenId) external {
        require(msg.sender == marketplace && marketplace != address(0), "not marketplace");
        _requireFree(tokenId);
        _setState(tokenId, State.ListedBase);
    }

    // ========= settlement: VAA-verified acks from the Solana vault =========
    /// The ONLY way a mirror is retired (burned) or an owner-sync lock is cleared: a
    /// guardian-signed Wormhole VAA from the canonical Solana vault emitter. No operator,
    /// owner, or relayer can burn a mirror or unlock a token — the vault's on-chain action
    /// is the sole authority. Permissionless to submit (the VAA is the gate); replay-guarded
    /// by VAA hash. Payload: `[action:u8][mint:bytes32]`.
    function settle(bytes calldata vaa) external {
        IWormhole w = wormhole;
        require(address(w) != address(0), "wormhole unset");
        require(solanaEmitter != bytes32(0), "emitter unset");

        (IWormhole.VM memory vm, bool valid, string memory reason) = w.parseAndVerifyVM(vaa);
        require(valid, reason);
        require(vm.emitterChainId == SOLANA_CHAIN_ID, "bad emitter chain");
        require(vm.emitterAddress == solanaEmitter, "bad emitter");
        require(!consumedVAA[vm.hash], "vaa replayed");
        consumedVAA[vm.hash] = true;

        (uint8 action, bytes32 cardMint) = _parseAck(vm.payload);
        require(cardMint != bytes32(0), "zero mint"); // defense-in-depth (token ids start at 1)
        uint256 tokenId = tokenOfMint[cardMint];
        require(tokenId != 0, "unknown mint");

        if (action == ACK_OWNER_SYNCED) {
            require(state[tokenId] == State.Syncing, "not syncing");
            _setState(tokenId, State.Free);
        } else if (action == ACK_REDEEMED) {
            require(state[tokenId] == State.Redeeming, "not redeeming");
            _burnCard(tokenId);
        } else if (action == ACK_CC_SOLD) {
            require(state[tokenId] == State.ListedCC, "not listed on CC");
            _burnCard(tokenId);
        } else {
            revert("bad ack action");
        }
        emit Settled(tokenId, action, vm.hash);
    }

    /// Parse `[action:u8][mint:bytes32]` (abi.encodePacked) from a VAA payload.
    function _parseAck(bytes memory payload) internal pure returns (uint8 action, bytes32 cardMint) {
        require(payload.length >= 33, "short payload");
        action = uint8(payload[0]);
        assembly {
            cardMint := mload(add(add(payload, 0x20), 1))
        }
    }

    // ============ approvals: only the marketplace may be an operator ============
    function setApprovalForAll(address operator, bool approved) public override {
        require(isMover[operator], "external operators disabled");
        super.setApprovalForAll(operator, approved);
    }

    // ============================ gated transfer hook ============================
    function _update(address to, uint256 tokenId, address auth) internal override returns (address from) {
        from = _ownerOf(tokenId);

        if (from != address(0) && to != address(0)) {
            if (isMover[auth]) {
                // allowlisted mover (marketplace escrow/buy/cancel-return, buyback desk) — allowed
            } else if (auth == from) {
                require(state[tokenId] == State.Free, "card locked"); // gift, only when Free
            } else {
                revert("external transfers disabled");
            }
        }

        from = super._update(to, tokenId, auth);

        // A token landing with a real user (gift / buy / cancel-return / buyback) re-points
        // the owner on Solana and locks until the vault acks (the sync-lock window). Moving
        // INTO a mover (marketplace escrow) is transient and does not re-sync.
        if (from != address(0) && to != address(0) && !isMover[to]) {
            state[tokenId] = State.Syncing;
            emit StateChanged(tokenId, State.Syncing);
            emit OwnerUpdate(tokenId, to, solanaMint[tokenId]);
            _publish(abi.encodePacked(uint8(1), solanaMint[tokenId], to));
        }
    }

    // ============================ internals ============================
    /// Publish a message to the Solana vault via Wormhole. No-op until `wormhole` is
    /// wired (incremental deploy). Pays the message fee from the contract's balance.
    function _publish(bytes memory payload) internal {
        IWormhole w = wormhole;
        if (address(w) == address(0)) return;
        w.publishMessage{value: w.messageFee()}(0, payload, consistencyLevel);
    }

    function _ownerOnly(uint256 tokenId) internal view {
        require(_ownerOf(tokenId) == msg.sender, "not owner");
    }

    function _requireFree(uint256 tokenId) internal view {
        require(state[tokenId] == State.Free, "card not free");
    }

    function _setState(uint256 tokenId, State s) internal {
        state[tokenId] = s;
        emit StateChanged(tokenId, s);
    }

    function _burnCard(uint256 tokenId) internal {
        _burn(tokenId);
        delete tokenOfMint[solanaMint[tokenId]];
        delete solanaMint[tokenId];
        state[tokenId] = State.None;
        emit StateChanged(tokenId, State.None);
        emit Burned(tokenId);
    }

    function _baseURI() internal view override returns (string memory) {
        return _base;
    }
}
