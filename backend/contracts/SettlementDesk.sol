// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title SettlementDesk — the approval target for SCALPERS mirror settlements.
/// @notice Users grant ERC-721 approval to THIS verified contract (never to a raw wallet):
///         wallet-security tools flag `setApprovalForAll` to an EOA as a drainer pattern,
///         and they're right to. The desk can move mirrors ONLY when an allowlisted
///         operator (the orchestrator) asks, and the orchestrator's authority is fully
///         visible in this source: move a token from its owner for marketplace/buyback
///         settlement. Nothing else — no batch drains, no arbitrary calls, no payables.
/// @dev    MirrorCard must allowlist the desk as a mover (setMover), and each owner grants
///         setApprovalForAll(desk) once. Every move is a single-token, operator-initiated
///         transfer that still requires BOTH of those standing permissions.
interface IMirror721 {
    function ownerOf(uint256 tokenId) external view returns (address);
    function transferFrom(address from, address to, uint256 tokenId) external;
}

contract SettlementDesk {
    address public owner;
    IMirror721 public immutable mirror;
    mapping(address => bool) public isOperator;

    event OperatorSet(address indexed op, bool allowed);
    event Moved(uint256 indexed tokenId, address indexed from, address indexed to, address operator);

    modifier onlyOwner() {
        require(msg.sender == owner, "not owner");
        _;
    }

    constructor(address mirror_) {
        require(mirror_ != address(0), "mirror=0");
        owner = msg.sender;
        mirror = IMirror721(mirror_);
        isOperator[msg.sender] = true;
        emit OperatorSet(msg.sender, true);
    }

    function setOperator(address op, bool allowed) external onlyOwner {
        require(op != address(0), "op=0");
        isOperator[op] = allowed;
        emit OperatorSet(op, allowed);
    }

    /// @notice Move one mirror from its current owner to `to` for a settlement
    ///         (sell escrow, escrow return, or a member-resale delivery).
    ///         Requires: caller is an operator, AND the desk holds the owner's ERC-721
    ///         approval, AND MirrorCard allowlists the desk as a mover.
    function move(uint256 tokenId, address to) external {
        require(isOperator[msg.sender], "not operator");
        require(to != address(0), "to=0");
        address from = mirror.ownerOf(tokenId);
        mirror.transferFrom(from, to, tokenId);
        emit Moved(tokenId, from, to, msg.sender);
    }
}
