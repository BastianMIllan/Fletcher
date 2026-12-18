// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title Intake
/// @notice Collects a user's USDC for a rip, tagged by sagaId, and lets the
///         orchestrator either sweep it forward (to bridge to Solana) or refund
///         the payer if the saga compensates BEFORE a card is bought. Mirrors
///         the RIP saga's money-safety invariant on-chain: one sagaId can be
///         swept xor refunded, exactly once.
contract Intake is Ownable {
    using SafeERC20 for IERC20;

    IERC20 public immutable usdc;
    mapping(address => bool) public isOperator;

    /// sagaId => USDC currently held for that rip (0 once swept or refunded).
    mapping(bytes32 => uint256) public held;
    /// sagaId => original payer (for refunds).
    mapping(bytes32 => address) public payer;
    /// where the per-pack markup (our +$5 margin) is routed on sweep.
    address public feeRecipient;

    event OperatorSet(address indexed op, bool allowed);
    event FeeRecipientSet(address indexed feeRecipient);
    event Deposited(bytes32 indexed sagaId, address indexed from, uint256 amount);
    event FeeTaken(bytes32 indexed sagaId, address indexed feeRecipient, uint256 fee);
    event Swept(bytes32 indexed sagaId, address indexed to, uint256 amount);
    event Refunded(bytes32 indexed sagaId, address indexed to, uint256 amount);

    constructor(address owner_, IERC20 usdc_) Ownable(owner_) {
        usdc = usdc_;
    }

    modifier onlyOperator() {
        require(isOperator[msg.sender], "not operator");
        _;
    }

    function setOperator(address op, bool allowed) external onlyOwner {
        isOperator[op] = allowed;
        emit OperatorSet(op, allowed);
    }

    /// @notice Set the wallet that receives the per-pack markup. Keep this
    /// separate from the operating treasury — it's profit, not working capital.
    function setFeeRecipient(address r) external onlyOwner {
        feeRecipient = r;
        emit FeeRecipientSet(r);
    }

    /// @notice User deposits `amount` USDC for `sagaId` (after approving this contract).
    function deposit(bytes32 sagaId, uint256 amount) external {
        require(payer[sagaId] == address(0), "saga used");
        require(amount > 0, "zero");
        held[sagaId] = amount;
        payer[sagaId] = msg.sender;
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        emit Deposited(sagaId, msg.sender, amount);
    }

    /// @notice Move a rip's funds forward: route `fee` (our +$5 markup) to the
    /// feeRecipient, and the rest to the treasury `to` (to bridge for the gacha).
    function sweep(bytes32 sagaId, address to, uint256 fee) external onlyOperator {
        uint256 amount = held[sagaId];
        require(amount > 0, "nothing");
        require(fee <= amount, "fee too high");
        held[sagaId] = 0;
        if (fee > 0) {
            require(feeRecipient != address(0), "no fee recipient");
            usdc.safeTransfer(feeRecipient, fee);
            emit FeeTaken(sagaId, feeRecipient, fee);
        }
        usdc.safeTransfer(to, amount - fee);
        emit Swept(sagaId, to, amount - fee);
    }

    /// @notice Refund the original payer (compensation path, pre-purchase only).
    function refund(bytes32 sagaId) external onlyOperator {
        uint256 amount = held[sagaId];
        require(amount > 0, "nothing");
        address to = payer[sagaId];
        held[sagaId] = 0;
        usdc.safeTransfer(to, amount);
        emit Refunded(sagaId, to, amount);
    }
}
