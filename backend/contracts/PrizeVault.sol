// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @notice The slice of MirrorCard the vault needs: per-token lifecycle state.
interface IMirrorState {
    function state(uint256 tokenId) external view returns (uint8);
}

/// @title PrizeVault
/// @notice Holds the MirrorCard prize for a Grail Break round. The trust anchor of the
///         whole game: "Prize already vaulted" is only true because this contract holds
///         the mirror BEFORE a round can open, and nobody — not the owner, not the game
///         operator — can pull it back out once the round has consumed it.
///
///         Lifecycle per token:
///           Deposited — sponsor parked the prize; sponsor may still withdraw (no round yet).
///           Locked    — a Grail Break round bound it; ONLY the game contract can release
///                       it, and the game's own rules decide where it goes (winner, or
///                       sponsor on a zero-hit cancel).
///
///         The vault must be a MirrorCard `mover` so (a) the sponsor can approve it
///         (setApprovalForAll is mover-gated) and (b) escrow in/out works like the
///         marketplace: moving INTO the vault doesn't trigger a Solana owner re-sync,
///         the final transfer to the winner does.
contract PrizeVault is Ownable, IERC721Receiver {
    enum Status {
        None, //      0: not here
        Deposited, // 1: held, not yet bound to a round
        Locked, //    2: bound to a round; game-controlled
        Released //   3: terminal; left the vault (winner claim or sponsor return)
    }

    IERC721 public immutable mirror;
    uint8 private constant MIRROR_FREE = 1; // MirrorCard.State.Free

    address public game; // the GrailBreak contract — the only address that can lock/release

    mapping(uint256 => Status) public status; //  tokenId => lifecycle
    mapping(uint256 => address) public sponsor; // tokenId => who funded the prize

    event GameSet(address indexed game);
    event PrizeDeposited(uint256 indexed tokenId, address indexed sponsor);
    event PrizeWithdrawn(uint256 indexed tokenId, address indexed sponsor);
    event PrizeLocked(uint256 indexed tokenId);
    event PrizeReleased(uint256 indexed tokenId, address indexed to);

    constructor(address owner_, IERC721 mirror_) Ownable(owner_) {
        mirror = mirror_;
    }

    modifier onlyGame() {
        require(msg.sender == game, "not game");
        _;
    }

    /// @notice Wire the GrailBreak contract. Deliberately re-settable by the owner so the
    /// game can be upgraded BETWEEN rounds — but a swap can never free a Locked prize:
    /// only `game` can release, and a new game contract has no round bound to the token.
    function setGame(address g) external onlyOwner {
        require(g != address(0), "game=0");
        game = g;
        emit GameSet(g);
    }

    /// @notice Park a prize mirror in the vault (sponsor must setApprovalForAll first).
    /// Requires the mirror to be Free — the vault is a mover and movers bypass MirrorCard's
    /// state gate, so we re-impose it here rather than swallow a listed/redeeming card.
    function deposit(uint256 tokenId) external {
        require(status[tokenId] == Status.None || status[tokenId] == Status.Released, "already vaulted");
        require(IMirrorState(address(mirror)).state(tokenId) == MIRROR_FREE, "card not free");
        status[tokenId] = Status.Deposited;
        sponsor[tokenId] = msg.sender;
        mirror.transferFrom(msg.sender, address(this), tokenId);
        emit PrizeDeposited(tokenId, msg.sender);
    }

    /// @notice Sponsor takes an unbound prize back. Impossible once a round locked it.
    function withdraw(uint256 tokenId) external {
        require(status[tokenId] == Status.Deposited, "not withdrawable");
        require(msg.sender == sponsor[tokenId], "not sponsor");
        status[tokenId] = Status.Released;
        mirror.transferFrom(address(this), msg.sender, tokenId);
        emit PrizeWithdrawn(tokenId, msg.sender);
    }

    /// @notice Bind a deposited prize to a round. From here on the game's rules are law.
    function lock(uint256 tokenId) external onlyGame {
        require(status[tokenId] == Status.Deposited, "not deposited");
        status[tokenId] = Status.Locked;
        emit PrizeLocked(tokenId);
    }

    /// @notice Release a locked prize — to the winner on a crack, or back to the sponsor
    /// on a zero-hit cancel. The game decides `to`; the vault only enforces that it IS
    /// the game asking.
    function release(uint256 tokenId, address to) external onlyGame {
        require(status[tokenId] == Status.Locked, "not locked");
        require(to != address(0), "to=0");
        status[tokenId] = Status.Released;
        mirror.transferFrom(address(this), to, tokenId);
        emit PrizeReleased(tokenId, to);
    }

    /// @notice Sponsor of record for a token (the game needs it for cancel returns).
    function sponsorOf(uint256 tokenId) external view returns (address) {
        return sponsor[tokenId];
    }

    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return IERC721Receiver.onERC721Received.selector;
    }
}
