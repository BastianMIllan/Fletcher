// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Pluggable verifiable-randomness source for Grail Break. Production is a
///         Chainlink VRF v2.5 adapter (ChainlinkVrfProvider.sol); tests use a mock.
///         Keeping the game behind this interface means the randomness backend can be
///         swapped (Chainlink / Pyth Entropy / Gelato VRF) without touching game rules.
interface IRandomnessProvider {
    /// Request one random word. Returns a request id the provider will echo back.
    function requestRandomness() external returns (uint256 requestId);
}

/// @notice What the provider calls back into. Implemented by GrailBreak.
interface IRandomnessConsumer {
    function fulfillRandomness(uint256 requestId, uint256 randomWord) external;
}
