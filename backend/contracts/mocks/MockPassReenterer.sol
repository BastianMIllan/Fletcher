// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IFletchpalsMint {
    function mintWithFletcher(uint256 qty, uint256 maxUnitPrice) external;
    function mintWithEth(uint256 qty) external payable;
}

/// @notice Test-only ERC-721 receiver that re-enters Fletchpals from inside onERC721Received —
///         the exact window _safeMint opens — and, for the ETH lane, from inside the overpayment
///         refund. Proves nonReentrant closes both, so no receiver can take a second id range on
///         one payment.
contract MockPassReenterer is IERC721Receiver {
    IFletchpalsMint public immutable pass;
    bool public reentered;
    bool public refundAttack; // when true, re-enter from receive() (the refund path) instead

    constructor(address pass_) {
        pass = IFletchpalsMint(pass_);
    }

    function approveToken(address token, uint256 amount) external {
        IERC20(token).approve(address(pass), amount);
    }

    function attackFletcher(uint256 qty, uint256 maxUnitPrice) external {
        pass.mintWithFletcher(qty, maxUnitPrice);
    }

    /// @dev Send more than the cost so the contract refunds — that refund lands in receive().
    function attackEthRefund(uint256 qty) external payable {
        refundAttack = true;
        pass.mintWithEth{value: msg.value}(qty);
    }

    receive() external payable {
        if (refundAttack && !reentered) {
            reentered = true;
            pass.mintWithEth{value: msg.value}(1);
        }
    }

    function onERC721Received(address, address, uint256, bytes calldata) external returns (bytes4) {
        // Re-enter exactly once — a loop would mask the revert reason behind an out-of-gas.
        if (!refundAttack && !reentered) {
            reentered = true;
            pass.mintWithFletcher(1, type(uint256).max);
        }
        return IERC721Receiver.onERC721Received.selector;
    }
}
