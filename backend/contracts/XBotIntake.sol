// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

interface IIntake {
    function deposit(bytes32 sagaId, uint256 amount) external;
}

/// @title XBotIntake
/// @notice The X (Twitter) bot's deposit rail. A user who links their X account grants this
///         contract a USDC allowance (the allowance IS their spending cap — raise, lower or
///         revoke it any time with a plain approve). When they tweet a rip request, the bot
///         operator pulls the pack price from THEIR wallet and deposits it into the existing
///         Intake under the rip's sagaId — so the tweet-rip rides the exact same saga rail as
///         a browser rip, with the same money-safety invariants. Funds never park here: pull
///         and deposit happen in one transaction.
///
///         Because Intake records THIS contract as the payer, a pre-purchase refund lands back
///         here — forwardRefund() pushes it on to the user, exactly once per saga.
///
///         Trust model: only allowlisted operators (the bot's treasury signer) can pull, and
///         only up to the allowance the user chose. Users who stop wanting tweet-rips set
///         their allowance to 0 — no state in this contract to clean up.
contract XBotIntake is Ownable {
    using SafeERC20 for IERC20;

    IERC20 public immutable usdc;
    IIntake public immutable intake;
    mapping(address => bool) public isOperator;

    /// sagaId => the wallet whose USDC funded that rip (refund forwarding target).
    mapping(bytes32 => address) public ripUser;
    /// sagaId => amount pulled (== the Intake deposit; a refund returns exactly this).
    mapping(bytes32 => uint256) public ripAmount;
    /// sagaId => refund already pushed back to the user (exactly-once guard).
    mapping(bytes32 => bool) public refundForwarded;

    event OperatorSet(address indexed op, bool allowed);
    event PulledForRip(bytes32 indexed sagaId, address indexed user, uint256 amount);
    event RefundForwarded(bytes32 indexed sagaId, address indexed user, uint256 amount);

    constructor(address owner_, IERC20 usdc_, IIntake intake_) Ownable(owner_) {
        usdc = usdc_;
        intake = intake_;
    }

    modifier onlyOperator() {
        require(isOperator[msg.sender], "not operator");
        _;
    }

    function setOperator(address op, bool allowed) external onlyOwner {
        isOperator[op] = allowed;
        emit OperatorSet(op, allowed);
    }

    /// @notice Pull `amount` USDC from `user` (within the allowance they granted) and deposit
    ///         it into Intake tagged by `sagaId`. One saga, one pull — Intake's own
    ///         "saga used" guard also makes a replay revert.
    function depositFor(address user, bytes32 sagaId, uint256 amount) external onlyOperator {
        require(user != address(0), "zero user");
        require(amount > 0, "zero");
        require(ripUser[sagaId] == address(0), "saga used");
        ripUser[sagaId] = user;
        ripAmount[sagaId] = amount;
        usdc.safeTransferFrom(user, address(this), amount);
        usdc.forceApprove(address(intake), amount);
        intake.deposit(sagaId, amount);
        emit PulledForRip(sagaId, user, amount);
    }

    /// @notice After Intake.refund(sagaId) returned a rip's USDC to this contract (we are the
    ///         payer it recorded), push it back to the user who funded it.
    function forwardRefund(bytes32 sagaId) external onlyOperator {
        address user = ripUser[sagaId];
        require(user != address(0), "unknown saga");
        require(!refundForwarded[sagaId], "already forwarded");
        refundForwarded[sagaId] = true;
        uint256 amount = ripAmount[sagaId];
        usdc.safeTransfer(user, amount);
        emit RefundForwarded(sagaId, user, amount);
    }
}
