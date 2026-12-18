// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Test stand-in for the Wormhole core bridge. Mirrors the real
///         `publishMessage` / `messageFee` interface and records each message so
///         tests can assert the exact payload bytes that guardians would sign. Also
///         implements `parseAndVerifyVM` for the Solana->Base settlement path: it decodes
///         a test-encoded VAA `abi.encode(emitterChainId, emitterAddress, sequence, payload)`
///         and returns a verified VM (validity is toggleable to exercise the failure path).
contract MockWormhole {
    uint256 public fee;
    uint64 public sequence;
    bool public vmValid = true;
    string public vmReason = "";

    struct Signature {
        bytes32 r;
        bytes32 s;
        uint8 v;
        uint8 guardianIndex;
    }

    struct VM {
        uint8 version;
        uint32 timestamp;
        uint32 nonce;
        uint16 emitterChainId;
        bytes32 emitterAddress;
        uint64 sequence;
        uint8 consistencyLevel;
        bytes payload;
        uint32 guardianSetIndex;
        Signature[] signatures;
        bytes32 hash;
    }

    event LogMessagePublished(
        address indexed sender,
        uint64 sequence,
        uint32 nonce,
        bytes payload,
        uint8 consistencyLevel
    );

    function setFee(uint256 f) external {
        fee = f;
    }

    /// Toggle guardian verification result (to exercise the invalid-VAA branch).
    function setVmValid(bool v, string calldata reason) external {
        vmValid = v;
        vmReason = reason;
    }

    function messageFee() external view returns (uint256) {
        return fee;
    }

    function publishMessage(uint32 nonce, bytes memory payload, uint8 consistencyLevel)
        external
        payable
        returns (uint64)
    {
        require(msg.value >= fee, "insufficient fee");
        uint64 s = ++sequence;
        emit LogMessagePublished(msg.sender, s, nonce, payload, consistencyLevel);
        return s;
    }

    /// Helper so tests build VAA bytes the same way this mock decodes them.
    function encodeVM(uint16 emitterChainId, bytes32 emitterAddress, uint64 seq, bytes calldata payload)
        external
        pure
        returns (bytes memory)
    {
        return abi.encode(emitterChainId, emitterAddress, seq, payload);
    }

    function parseAndVerifyVM(bytes calldata encodedVM)
        external
        view
        returns (VM memory vm, bool valid, string memory reason)
    {
        (uint16 chain, bytes32 emitter, uint64 seq, bytes memory payload) =
            abi.decode(encodedVM, (uint16, bytes32, uint64, bytes));
        vm.emitterChainId = chain;
        vm.emitterAddress = emitter;
        vm.sequence = seq;
        vm.payload = payload;
        vm.hash = keccak256(encodedVM);
        return (vm, vmValid, vmReason);
    }
}
