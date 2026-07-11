// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IRandomnessProvider, IRandomnessConsumer} from "../IRandomness.sol";

/// @notice Test-only randomness: requests are recorded, the test fulfills by hand with
///         whatever word it wants (deterministic crack / no-crack / fallback paths).
contract MockRandomnessProvider is IRandomnessProvider {
    uint256 public nextId = 1;
    mapping(uint256 => address) public consumerOf;

    function requestRandomness() external returns (uint256 id) {
        id = nextId++;
        consumerOf[id] = msg.sender;
    }

    function fulfill(uint256 requestId, uint256 word) external {
        IRandomnessConsumer(consumerOf[requestId]).fulfillRandomness(requestId, word);
    }
}
