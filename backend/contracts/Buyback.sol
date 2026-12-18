// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IMirror {
    function ownerOf(uint256 tokenId) external view returns (address);
    function transferFrom(address from, address to, uint256 tokenId) external;
    function state(uint256 tokenId) external view returns (uint8);
    function solanaMint(uint256 tokenId) external view returns (bytes32);
}

/// @title Buyback
/// @dev ⚠️ DEPRECATED under capital model A (no house float, 2026-06-04). This desk pays the
///      holder from a PREFUNDED USDC float — which contradicts the chosen model where
///      instant-sell is funded by Collector Crypt's own buyback (sell the real card back to
///      CC → bridge proceeds → pay the user, via the SELL saga). The deploy script no longer
///      allowlists this contract as a MirrorCard mover, so it is INERT unless re-enabled.
///      Kept for reference / a possible future buffered-UX path (which must gate on CC's 72h
///      `/api/buyback/available` before paying). Do not fund or activate without revisiting
///      the capital model.
/// @notice Instant-sell desk. The house pre-signs a price quote off-chain (EIP-712); the
///         holder redeems it in ONE atomic tx — USDC out of the float to the holder, the
///         mirror into house inventory. Trustless on price (the signature binds
///         tokenId+payout+deadline+nonce, so a holder cannot overpay themselves) and instant
///         (Base-only, no bridge). The mirror is NOT burned: it becomes resaleable house
///         inventory, and the real card's owner re-points to the treasury via MirrorCard's
///         existing SetOwner Wormhole message. The Buyback must be an allowlisted MirrorCard
///         `mover` so it can pull the approved token.
contract Buyback is Ownable, EIP712, ReentrancyGuard {
    using ECDSA for bytes32;

    IERC20 public immutable usdc;
    IMirror public immutable mirror;
    address public quoteSigner; //  the house key authorized to price buybacks
    address public treasury; //     where bought mirrors land (house inventory)
    mapping(bytes32 => bool) public usedQuote;

    uint8 private constant STATE_FREE = 1; // MirrorCard.State.Free
    bytes32 private constant QUOTE_TYPEHASH =
        keccak256("Quote(uint256 tokenId,uint256 payout,uint256 deadline,uint256 nonce)");

    event QuoteSignerSet(address signer);
    event TreasurySet(address treasury);
    event FloatFunded(address indexed from, uint256 amount);
    event FloatWithdrawn(address indexed to, uint256 amount);
    event BoughtBack(uint256 indexed tokenId, address indexed seller, uint256 payout, bytes32 solanaMint);

    constructor(address owner_, address usdc_, address mirror_, address quoteSigner_, address treasury_)
        Ownable(owner_)
        EIP712("FLETCHER Buyback", "1")
    {
        require(usdc_ != address(0) && mirror_ != address(0) && treasury_ != address(0), "zero addr");
        usdc = IERC20(usdc_);
        mirror = IMirror(mirror_);
        quoteSigner = quoteSigner_;
        treasury = treasury_;
    }

    // ============================ admin ============================
    function setQuoteSigner(address s) external onlyOwner {
        quoteSigner = s;
        emit QuoteSignerSet(s);
    }

    function setTreasury(address t) external onlyOwner {
        require(t != address(0), "treasury=0");
        treasury = t;
        emit TreasurySet(t);
    }

    // ---- float: the house funds the desk with USDC, withdraws surplus ----
    function fundFloat(uint256 amount) external {
        require(usdc.transferFrom(msg.sender, address(this), amount), "fund failed");
        emit FloatFunded(msg.sender, amount);
    }

    function withdrawFloat(address to, uint256 amount) external onlyOwner {
        require(usdc.transfer(to, amount), "withdraw failed");
        emit FloatWithdrawn(to, amount);
    }

    function floatBalance() external view returns (uint256) {
        return usdc.balanceOf(address(this));
    }

    // ============================ buyback ============================
    /// The EIP-712 digest a quote signer must sign — exposed for off-chain quoting + tests.
    function quoteDigest(uint256 tokenId, uint256 payout, uint256 deadline, uint256 nonce)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(keccak256(abi.encode(QUOTE_TYPEHASH, tokenId, payout, deadline, nonce)));
    }

    /// Redeem a house-signed buyback quote. Atomic: USDC -> holder, mirror -> house inventory.
    function acceptBuyback(
        uint256 tokenId,
        uint256 payout,
        uint256 deadline,
        uint256 nonce,
        bytes calldata sig
    ) external nonReentrant {
        require(block.timestamp <= deadline, "quote expired");
        require(payout > 0, "payout=0");
        require(quoteSigner != address(0), "signer unset");
        require(mirror.ownerOf(tokenId) == msg.sender, "not owner");
        require(mirror.state(tokenId) == STATE_FREE, "mirror not free");

        bytes32 digest = quoteDigest(tokenId, payout, deadline, nonce);
        require(!usedQuote[digest], "quote used");
        require(digest.recover(sig) == quoteSigner, "bad quote sig");
        usedQuote[digest] = true; // effects before interactions

        bytes32 sol = mirror.solanaMint(tokenId);
        require(usdc.transfer(msg.sender, payout), "usdc transfer failed");
        mirror.transferFrom(msg.sender, treasury, tokenId); // -> house inventory; re-syncs owner on Solana
        emit BoughtBack(tokenId, msg.sender, payout, sol);
    }
}
