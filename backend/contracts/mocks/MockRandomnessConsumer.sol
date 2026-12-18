// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IRandomnessProvider, IRandomnessConsumer} from "../IRandomness.sol";

/// @notice Test-only consumer: forwards a request to a provider (so msg.sender == this) and records
///         the delivered word, for unit-testing KeeperRandomnessProvider in isolation.
contract MockRandomnessConsumer is IRandomnessConsumer {
    uint256 public lastRequestId;
    uint256 public lastWord;
    uint256 public calls;

    function request(IRandomnessProvider p) external returns (uint256 id) {
        id = p.requestRandomness();
    }

    function fulfillRandomness(uint256 requestId, uint256 word) external {
        lastRequestId = requestId;
        lastWord = word;
        calls++;
    }
}
