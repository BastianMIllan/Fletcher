// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IMirrorCard {
    function ownerOf(uint256 tokenId) external view returns (address);
    function transferFrom(address from, address to, uint256 tokenId) external;
    function lockForListing(uint256 tokenId) external;
    function state(uint256 tokenId) external view returns (uint8);
}

/// @title SCALPERS Marketplace
/// @notice Escrow-based USDC marketplace for MirrorCards. Listing locks the mirror
///         (Free -> ListedBase via MirrorCard) and escrows it here; buying pays the
///         seller (minus fee) and delivers the mirror to the buyer, whose ownership
///         then re-syncs to the Solana vault via MirrorCard's transfer hook.
contract Marketplace is Ownable, ReentrancyGuard {
    IMirrorCard public immutable mirror;
    IERC20 public immutable usdc;

    uint16 public feeBps; // take rate in basis points (e.g. 250 = 2.5%)
    address public feeWallet;

    // MirrorCard.State mirrored as raw uint8 (we read the public `state` mapping, not the enum,
    // to keep this a thin interface — same shape Buyback.sol uses).
    uint8 private constant STATE_FREE = 1; //        MirrorCard.State.Free
    uint8 private constant STATE_LISTED_BASE = 2; // MirrorCard.State.ListedBase (escrowed here)

    struct Listing {
        address seller;
        uint96 price; // USDC (6 decimals)
    }
    mapping(uint256 => Listing) public listings;
    // tokenId => bidder => escrowed USDC (standing bids; held by this contract until accepted/cancelled)
    mapping(uint256 => mapping(address => uint256)) public offers;

    event Listed(uint256 indexed tokenId, address indexed seller, uint256 price);
    event Bought(uint256 indexed tokenId, address indexed buyer, address indexed seller, uint256 price, uint256 fee);
    event Cancelled(uint256 indexed tokenId, address indexed seller);
    event FeeSet(uint16 feeBps, address feeWallet);
    event OfferMade(uint256 indexed tokenId, address indexed bidder, uint256 amount);
    event OfferCancelled(uint256 indexed tokenId, address indexed bidder, uint256 amount);
    event OfferAccepted(uint256 indexed tokenId, address indexed seller, address indexed bidder, uint256 amount, uint256 fee);

    constructor(address owner_, address mirror_, address usdc_, address feeWallet_, uint16 feeBps_) Ownable(owner_) {
        require(mirror_ != address(0) && usdc_ != address(0) && feeWallet_ != address(0), "zero addr");
        require(feeBps_ <= 1000, "fee too high");
        mirror = IMirrorCard(mirror_);
        usdc = IERC20(usdc_);
        feeWallet = feeWallet_;
        feeBps = feeBps_;
    }

    function setFee(uint16 feeBps_, address feeWallet_) external onlyOwner {
        require(feeBps_ <= 1000, "fee too high"); // hard cap 10%
        require(feeWallet_ != address(0), "zero feeWallet");
        feeBps = feeBps_;
        feeWallet = feeWallet_;
        emit FeeSet(feeBps_, feeWallet_);
    }

    /// @notice List a mirror for sale. Seller must own it and have approved this
    ///         marketplace. Locks the token (reverts unless Free) and escrows it.
    /// @dev LIFECYCLE-SAFE: `lockForListing` runs MirrorCard._requireFree, so a card that is
    ///      ListedCC / Redeeming / Syncing can never enter escrow here in the first place.
    function list(uint256 tokenId, uint96 price) external nonReentrant {
        require(price > 0, "price=0");
        require(mirror.ownerOf(tokenId) == msg.sender, "not owner");
        listings[tokenId] = Listing(msg.sender, price);
        mirror.lockForListing(tokenId); // Free -> ListedBase (only the marketplace may call)
        mirror.transferFrom(msg.sender, address(this), tokenId); // escrow
        emit Listed(tokenId, msg.sender, price);
    }

    /// @notice Buy a listed mirror with USDC. Pays the seller (minus fee) and
    ///         delivers the mirror; the transfer hook re-syncs ownership to Solana.
    /// @dev LIFECYCLE-SAFE: only reachable for a token with a live `listings` entry, which by
    ///      construction is escrowed HERE in state ListedBase. The seller no longer holds it,
    ///      so they cannot have it in flight on CC / in a redeem at the same time.
    function buy(uint256 tokenId) external nonReentrant {
        Listing memory l = listings[tokenId];
        require(l.seller != address(0), "not listed");
        require(l.seller != msg.sender, "self buy");
        delete listings[tokenId];

        uint256 price = l.price;
        uint256 fee = (price * feeBps) / 10000;
        require(usdc.transferFrom(msg.sender, l.seller, price - fee), "pay seller");
        if (fee > 0) require(usdc.transferFrom(msg.sender, feeWallet, fee), "pay fee");

        mirror.transferFrom(address(this), msg.sender, tokenId); // deliver -> hook emits OwnerUpdate
        emit Bought(tokenId, msg.sender, l.seller, price, fee);
    }

    /// @notice Cancel a listing and return the mirror to the seller.
    /// @dev LIFECYCLE-SAFE: same as buy() — the token is escrowed here in ListedBase, and the
    ///      return leg hands it back to its own seller, so no third party can be short-changed.
    function cancel(uint256 tokenId) external nonReentrant {
        Listing memory l = listings[tokenId];
        require(l.seller == msg.sender, "not seller");
        delete listings[tokenId];
        mirror.transferFrom(address(this), l.seller, tokenId); // return -> hook re-syncs
        emit Cancelled(tokenId, msg.sender);
    }

    // ============================ offers (standing bids) ============================
    /// @notice Make (or re-price) a standing USDC offer on a mirror; funds are escrowed
    ///         here until the offer is accepted or cancelled. One offer per bidder per token.
    /// @dev LIFECYCLE-SAFE: moves no token, only the bidder's own USDC, and the bidder can
    ///      always withdraw via cancelOffer. Deliberately NOT state-gated — a standing bid on a
    ///      card that is currently ListedCC / Syncing is fine; acceptOffer is where the
    ///      lifecycle check bites, so such a bid simply cannot be filled until the card is Free.
    function makeOffer(uint256 tokenId, uint256 amount) external nonReentrant {
        require(amount > 0, "amount=0");
        require(mirror.ownerOf(tokenId) != msg.sender, "own token");
        require(listings[tokenId].seller != msg.sender, "own listing");
        uint256 prev = offers[tokenId][msg.sender];
        offers[tokenId][msg.sender] = amount;
        if (amount > prev) {
            require(usdc.transferFrom(msg.sender, address(this), amount - prev), "escrow");
        } else if (amount < prev) {
            require(usdc.transfer(msg.sender, prev - amount), "refund");
        }
        emit OfferMade(tokenId, msg.sender, amount);
    }

    /// @notice Withdraw a standing offer and refund the escrow.
    /// @dev LIFECYCLE-SAFE: refunds the caller's own escrow, touches no token.
    function cancelOffer(uint256 tokenId) external nonReentrant {
        uint256 amount = offers[tokenId][msg.sender];
        require(amount > 0, "no offer");
        delete offers[tokenId][msg.sender];
        require(usdc.transfer(msg.sender, amount), "refund");
        emit OfferCancelled(tokenId, msg.sender, amount);
    }

    /// @notice Accept a bidder's standing offer. Works whether the mirror is listed (escrowed
    ///         here) or held live by the owner (who must have approved this marketplace).
    ///         Pays the seller from the escrowed offer (minus fee), delivers the mirror to the
    ///         bidder (the transfer hook re-syncs ownership to Solana), and clears the offer
    ///         plus any listing. `minAmount` guards the seller against a last-second re-price.
    /// @dev DOUBLE-PAY FIX: the live-owner branch MUST check the card's lifecycle state.
    ///      This marketplace is an allowlisted MirrorCard `mover`, so MirrorCard._update waves
    ///      our transfers through with no state check — that gate only exists on the paths a
    ///      holder drives themselves. Without the check below, a holder could call
    ///      `listOnCC(tokenId, …)` (state -> ListedCC, but the token STAYS in their wallet) and
    ///      then immediately acceptOffer: paid once by the bidder here and once by Collector
    ///      Crypt when the real card sells, leaving the bidder holding a mirror that the
    ///      ACK_CC_SOLD settle will burn out from under them. The same shape applies to a
    ///      Redeeming card (burn-to-release in flight) and to a Syncing card (ownership already
    ///      re-pointed on Solana, ack pending). Requiring Free closes all three.
    function acceptOffer(uint256 tokenId, address bidder, uint256 minAmount) external nonReentrant {
        uint256 amount = offers[tokenId][bidder];
        require(amount > 0, "no offer");
        require(amount >= minAmount, "amount < min");

        address from;
        address seller;
        Listing memory l = listings[tokenId];
        if (l.seller != address(0)) {
            require(l.seller == msg.sender, "not seller");
            // Escrowed here by list(), which locked it Free -> ListedBase. Asserted rather than
            // assumed: a listing entry with the token in any other state is a broken invariant.
            require(mirror.state(tokenId) == STATE_LISTED_BASE, "listing not locked");
            seller = l.seller;
            from = address(this); // escrowed here
            delete listings[tokenId];
        } else {
            require(mirror.ownerOf(tokenId) == msg.sender, "not owner");
            require(mirror.state(tokenId) == STATE_FREE, "card not free"); // no in-flight CC listing / redeem / sync
            seller = msg.sender;
            from = msg.sender; // pulled from the live owner
        }
        delete offers[tokenId][bidder];

        uint256 fee = (amount * feeBps) / 10000;
        require(usdc.transfer(seller, amount - fee), "pay seller"); // from escrowed offer funds
        if (fee > 0) require(usdc.transfer(feeWallet, fee), "pay fee");

        mirror.transferFrom(from, bidder, tokenId); // deliver -> hook re-syncs owner to Solana
        emit OfferAccepted(tokenId, seller, bidder, amount, fee);
    }
}
