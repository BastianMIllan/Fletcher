// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ERC2981} from "@openzeppelin/contracts/token/common/ERC2981.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title Fletchpals
/// @notice FLETCHPALS — the NFT that IS the hourly-giveaway ticket. Every Pass a wallet
///         holds is a standing entry in every hourly giveaway (1-3 tickets by rarity); the
///         backend worker snapshots holders each hour. Nothing about the giveaway lives on-chain
///         — this contract mints, holds the supply cap, takes payment, and nothing else.
///
///         Supply: 2222 Passes, token ids 1..2222, minted sequentially. 1..50 per transaction.
///         NO PER-WALLET CAP — deliberate: tickets are per-Pass, not per-wallet, so a cap would
///         add friction without adding fairness.
///
///         TWO WAYS TO PAY, BOTH REPRICEABLE
///         ---------------------------------
///         `mintWithEth` charges `ethPrice` per Pass; `mintWithFletcher` charges `fletcherPrice`
///         per Pass in $FLETCHER. Both prices are owner-settable at any time through the single
///         `setPrices` call, because $FLETCHER floats against ETH and the $FLETCHER lane is meant
///         to stay ~20% cheaper than the ETH lane. One setter, not two, so the pair can never be
///         left half-updated. Setting a price to 0 CLOSES that lane (its mint reverts) — that is
///         also how you pause a lane, or the whole mint.
///
///         Because the token price can move, `mintWithFletcher` takes a `maxUnitPrice` the minter
///         signs off on. Minters approve $FLETCHER once (the UI approves max), so without that
///         bound a repricing between approval and execution could pull more than the minter ever
///         saw. `mintWithEth` needs no equivalent: a raised price simply makes msg.value short
///         and the mint reverts, and any overpayment is refunded in the same transaction.
///
///         WHERE THE MONEY SITS
///         --------------------
///         Payments accumulate IN this contract, in ETH and in $FLETCHER. The owner sweeps them
///         out with `withdrawETH` / `withdrawERC20` whenever it wants. `withdrawERC20` takes any
///         token address, so a stray airdrop is recoverable too. This is an explicit trust
///         choice: the owner key controls both the prices and the balance, so treat it like a
///         treasury key, not a hot deploy key.
///
///         OPENSEA
///         -------
///         Plain ERC-721 with a `baseURI + tokenId` tokenURI, plus `contractURI()` for the
///         collection card and ERC-2981 for royalties — the three things a marketplace reads.
///         Nothing is enumerable-heavy or batch-minted, so indexers see one ordinary Transfer
///         per token (which is also what the giveaway snapshot replays). The art ships after
///         launch: deploy with a placeholder baseURI, `setBaseURI` when it lands, then
///         `freezeMetadata()` — a one-way switch that locks baseURI and contractURI forever.
contract Fletchpals is ERC721, ERC2981, Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice Hard cap. Token ids run 1..MAX_SUPPLY, minted sequentially.
    uint256 public constant MAX_SUPPLY = 2222;

    /// @notice Max Passes per mint tx — keeps the _safeMint loop's gas sane.
    uint256 public constant MAX_PER_TX = 50;

    /// @notice Royalty the collection launches with, in basis points (5%). Change with setRoyalty.
    uint96 public constant DEFAULT_ROYALTY_BPS = 500;

    /// @notice The $FLETCHER token accepted by mintWithFletcher. Immutable — set once at deploy.
    IERC20 public immutable fletcher;

    /// @notice Price of one Pass in ETH (wei). 0 = the ETH lane is closed.
    uint256 public ethPrice;

    /// @notice Price of one Pass in $FLETCHER (18 decimals). 0 = the $FLETCHER lane is closed.
    uint256 public fletcherPrice;

    /// @notice Passes minted so far; also the highest token id minted (ids start at 1).
    uint256 public totalSupply;

    /// @notice Metadata root; tokenURI = baseURI + tokenId. Owner-settable until frozen.
    string public baseURI;

    /// @notice Collection-level metadata JSON (name, description, image, external_link) that
    ///         OpenSea and other marketplaces read to build the collection card.
    string public contractURI;

    /// @notice One-way switch: once true, setBaseURI and setContractURI revert forever.
    bool public metadataFrozen;

    /// @param payToken address(0) for an ETH mint, else the ERC-20 that was charged.
    event Minted(address indexed minter, uint256 firstId, uint256 qty, address indexed payToken, uint256 unitPrice, uint256 paid);
    event PricesSet(uint256 ethPrice, uint256 fletcherPrice);
    /// @param token address(0) for ETH.
    event Withdrawn(address indexed token, address indexed to, uint256 amount);
    event BaseURISet(string baseURI);
    /// @dev Signature is fixed by the OpenSea contract-level metadata standard: no arguments.
    event ContractURIUpdated();
    event MetadataFrozen();

    constructor(
        address owner_,
        address fletcher_,
        uint256 ethPrice_,
        uint256 fletcherPrice_,
        string memory baseURI_,
        string memory contractURI_
    ) ERC721("FLETCHPALS", "PALS") Ownable(owner_) {
        require(fletcher_ != address(0), "fletcher=0");
        fletcher = IERC20(fletcher_);
        ethPrice = ethPrice_;
        fletcherPrice = fletcherPrice_;
        baseURI = baseURI_;
        contractURI = contractURI_;
        // Royalties start at 5% to the owner so the collection is never listed with none; retarget
        // to the treasury (and any bps) with setRoyalty before launch.
        _setDefaultRoyalty(owner_, DEFAULT_ROYALTY_BPS);
        emit PricesSet(ethPrice_, fletcherPrice_);
    }

    // ============================ mint ============================

    /// @notice Mint `qty` Passes paying in ETH. Overpayment is refunded in the same transaction,
    ///         so a wallet that pads msg.value never loses the difference.
    /// @param qty Passes to mint, 1..50.
    function mintWithEth(uint256 qty) external payable nonReentrant {
        uint256 unit = ethPrice;
        require(unit != 0, "eth mint closed");
        uint256 firstId = _reserve(qty);
        uint256 total = unit * qty;
        require(msg.value >= total, "underpaid");

        _deliver(msg.sender, firstId, qty);
        // Refund last: the id range is already claimed and the Passes already delivered, so this
        // external call can gain nothing by re-entering (and nonReentrant blocks it anyway).
        if (msg.value > total) Address.sendValue(payable(msg.sender), msg.value - total);
        emit Minted(msg.sender, firstId, qty, address(0), unit, total);
    }

    /// @notice Mint `qty` Passes paying in $FLETCHER (approve fletcherPrice x qty first).
    /// @param qty Passes to mint, 1..50.
    /// @param maxUnitPrice The highest per-Pass price the minter accepts — pass the price the UI
    ///        displayed. Reverts if the owner repriced above it, so a standing max approval can
    ///        never be charged more than what was on screen.
    function mintWithFletcher(uint256 qty, uint256 maxUnitPrice) external nonReentrant {
        uint256 unit = fletcherPrice;
        require(unit != 0, "fletcher mint closed");
        require(unit <= maxUnitPrice, "price moved");
        uint256 firstId = _reserve(qty);
        uint256 total = unit * qty;

        fletcher.safeTransferFrom(msg.sender, address(this), total);
        _deliver(msg.sender, firstId, qty);
        emit Minted(msg.sender, firstId, qty, address(fletcher), unit, total);
    }

    /// @dev Claims an id range up front — the effects half of checks-effects-interactions, so a
    ///      reentrant caller (via the token or an ERC721Receiver) can never re-use ids. Runs
    ///      before any external call in both mint paths.
    function _reserve(uint256 qty) private returns (uint256 firstId) {
        require(qty >= 1 && qty <= MAX_PER_TX, "bad qty");
        firstId = totalSupply + 1;
        require(totalSupply + qty <= MAX_SUPPLY, "sold out");
        totalSupply += qty;
    }

    /// @dev The interactions half: _safeMint calls out to contract receivers.
    function _deliver(address to, uint256 firstId, uint256 qty) private {
        for (uint256 i = 0; i < qty; i++) {
            _safeMint(to, firstId + i);
        }
    }

    // ============================ pricing ============================

    /// @notice Reprice both lanes in one transaction. 0 closes a lane. Keeping this a single
    ///         setter is the point: the $FLETCHER lane is priced relative to the ETH lane
    ///         (~20% cheaper), and a two-setter version invites leaving one of them stale.
    /// @param ethPrice_ New per-Pass price in wei (0 = ETH lane closed).
    /// @param fletcherPrice_ New per-Pass price in $FLETCHER base units (0 = lane closed).
    function setPrices(uint256 ethPrice_, uint256 fletcherPrice_) external onlyOwner {
        ethPrice = ethPrice_;
        fletcherPrice = fletcherPrice_;
        emit PricesSet(ethPrice_, fletcherPrice_);
    }

    /// @notice Total cost of `qty` Passes in each currency, for the UI. Reverts nothing — a
    ///         closed lane simply quotes 0.
    function quote(uint256 qty) external view returns (uint256 ethTotal, uint256 fletcherTotal) {
        return (ethPrice * qty, fletcherPrice * qty);
    }

    // ============================ treasury ============================

    /// @notice Sweep the contract's whole ETH balance to `to`.
    function withdrawETH(address to) external onlyOwner nonReentrant {
        require(to != address(0), "to=0");
        uint256 amount = address(this).balance;
        require(amount != 0, "nothing to withdraw");
        Address.sendValue(payable(to), amount);
        emit Withdrawn(address(0), to, amount);
    }

    /// @notice Sweep the contract's whole balance of `token` to `to`. Works for $FLETCHER and for
    ///         any other ERC-20 that lands here by accident.
    function withdrawERC20(address token, address to) external onlyOwner nonReentrant {
        require(to != address(0), "to=0");
        uint256 amount = IERC20(token).balanceOf(address(this));
        require(amount != 0, "nothing to withdraw");
        IERC20(token).safeTransfer(to, amount);
        emit Withdrawn(token, to, amount);
    }

    // ============================ metadata ============================

    /// @notice Point tokenURI at the real art when it lands. Reverts once frozen.
    function setBaseURI(string calldata baseURI_) external onlyOwner {
        require(!metadataFrozen, "metadata frozen");
        baseURI = baseURI_;
        emit BaseURISet(baseURI_);
    }

    /// @notice Update the collection card marketplaces read. Reverts once frozen.
    function setContractURI(string calldata contractURI_) external onlyOwner {
        require(!metadataFrozen, "metadata frozen");
        contractURI = contractURI_;
        emit ContractURIUpdated();
    }

    /// @notice Marketplace royalty, in basis points of the sale price (500 = 5%, max 10000).
    function setRoyalty(address receiver, uint96 bps) external onlyOwner {
        _setDefaultRoyalty(receiver, bps);
    }

    /// @notice One-way: permanently lock baseURI and contractURI. There is no unfreeze. Pricing,
    ///         withdrawals and royalties are unaffected — this locks the art, not the business.
    function freezeMetadata() external onlyOwner {
        require(!metadataFrozen, "already frozen");
        metadataFrozen = true;
        emit MetadataFrozen();
    }

    /// @dev ERC721's default tokenURI concatenates this with the token id.
    function _baseURI() internal view override returns (string memory) {
        return baseURI;
    }

    function supportsInterface(bytes4 interfaceId) public view override(ERC721, ERC2981) returns (bool) {
        return super.supportsInterface(interfaceId);
    }
}
