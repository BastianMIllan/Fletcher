// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title FletcherPass
/// @notice The Fletcher Pass — the NFT that IS the hourly-giveaway ticket. Every Pass a
///         wallet holds is one entry in every hourly giveaway; the backend worker
///         snapshots holders each hour and weights by NFT count. Nothing about the
///         giveaway lives on-chain — this contract only mints, holds the supply cap,
///         and routes payment.
///
///         Supply + price: 2222 Passes, token ids 1..2222 sequential, 45,000 $FLETCHER
///         each. Payment is pulled via transferFrom straight to the PROCEEDS wallet
///         inside mint — this contract NEVER custodies funds, so there is nothing here
///         to sweep, skim, or rug. PROCEEDS is immutable for the same reason the stake
///         contract has no admin: the money path is fixed at deploy and no key
///         compromise can redirect it later.
///
///         NO PER-WALLET CAP — explicit product decision. Whales buying many Passes is
///         the point: more Passes = more tickets = more $FLETCHER through the mint.
///         Sybil-splitting across wallets changes nothing (tickets are per-Pass, not
///         per-wallet), so a cap would only add friction without adding fairness.
///
///         Art-later metadata plan: the art is not ready at deploy, so baseURI is
///         owner-settable (deploy with a placeholder, setBaseURI when the art lands).
///         Once the final URI is set, freezeMetadata() burns the ability to ever change
///         it again — a one-way switch that turns "trust the owner" into "verified
///         immutable". tokenURI is the ERC721 default: baseURI + tokenId.
///
///         Money path safety: SafeERC20 for the payment pull; payment happens BEFORE
///         any mint (checks-effects-interactions with the external token call first,
///         guarded by nonReentrant since _safeMint calls out to receivers); qty is
///         bounded 1..50 per tx so PRICE * qty stays far from overflow (0.8 checked
///         math would revert anyway) and gas stays sane.
contract FletcherPass is ERC721, Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice Hard cap. Token ids run 1..MAX_SUPPLY, minted sequentially.
    uint256 public constant MAX_SUPPLY = 2222;

    /// @notice Mint price per Pass: 45,000 $FLETCHER (18 decimals).
    uint256 public constant PRICE = 45_000 ether;

    /// @notice Max Passes per mint tx — keeps _safeMint loop gas sane.
    uint256 public constant MAX_PER_TX = 50;

    /// @notice The $FLETCHER token used for payment. Immutable — set once at deploy.
    IERC20 public immutable fletcher;

    /// @notice Where every mint payment lands, directly, inside mint. Immutable so no
    ///         later key compromise can redirect the money path.
    address public immutable proceeds;

    /// @notice Passes minted so far; also the highest token id minted (ids start at 1).
    uint256 public totalSupply;

    /// @notice Metadata root; tokenURI = baseURI + tokenId. Owner-settable until frozen.
    string public baseURI;

    /// @notice One-way switch: once true, setBaseURI reverts forever.
    bool public metadataFrozen;

    event Minted(address indexed minter, uint256 firstId, uint256 qty);
    event BaseURISet(string baseURI);
    event MetadataFrozen();

    constructor(address owner_, address fletcher_, address proceeds_, string memory baseURI_)
        ERC721("Fletcher Pass", "FPASS")
        Ownable(owner_)
    {
        require(fletcher_ != address(0), "fletcher=0");
        require(proceeds_ != address(0), "proceeds=0");
        fletcher = IERC20(fletcher_);
        proceeds = proceeds_;
        baseURI = baseURI_;
    }

    // ============================ mint ============================
    /// @notice Mint `qty` Passes (approve 45,000 $FLETCHER x qty first). Payment goes
    ///         straight to the proceeds wallet; ids are sequential from the current
    ///         supply. No per-wallet cap — see header.
    /// @param qty Passes to mint, 1..50 per tx.
    function mint(uint256 qty) external nonReentrant {
        require(qty >= 1 && qty <= MAX_PER_TX, "bad qty");
        uint256 firstId = totalSupply + 1;
        require(totalSupply + qty <= MAX_SUPPLY, "sold out");

        // Effects before interactions: claim the id range first so a reentrant call
        // (via an ERC721Receiver in _safeMint) cannot double-use ids. nonReentrant
        // blocks re-entering mint() anyway; this ordering is defense in depth.
        totalSupply += qty;

        // Pull payment straight to proceeds — this contract never holds funds.
        fletcher.safeTransferFrom(msg.sender, proceeds, PRICE * qty);

        for (uint256 i = 0; i < qty; i++) {
            _safeMint(msg.sender, firstId + i);
        }
        emit Minted(msg.sender, firstId, qty);
    }

    // ============================ metadata ============================
    /// @notice Point tokenURI at the real art when it lands. Reverts once frozen.
    function setBaseURI(string calldata baseURI_) external onlyOwner {
        require(!metadataFrozen, "metadata frozen");
        baseURI = baseURI_;
        emit BaseURISet(baseURI_);
    }

    /// @notice One-way: permanently lock the current baseURI. There is no unfreeze.
    function freezeMetadata() external onlyOwner {
        require(!metadataFrozen, "already frozen");
        metadataFrozen = true;
        emit MetadataFrozen();
    }

    /// @dev ERC721's default tokenURI concatenates this with the token id.
    function _baseURI() internal view override returns (string memory) {
        return baseURI;
    }
}
