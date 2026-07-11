// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IRandomnessProvider, IRandomnessConsumer} from "./IRandomness.sol";

/// @notice Chainlink VRF v2.5 coordinator — the parts we use (subscription model).
///         Base mainnet coordinator: 0xd5D517aBE5cF79B7e95eC98dB0f0277788aFF634.
interface IVRFCoordinatorV2Plus {
    struct RandomWordsRequest {
        bytes32 keyHash;
        uint256 subId;
        uint16 requestConfirmations;
        uint32 callbackGasLimit;
        uint32 numWords;
        bytes extraArgs;
    }

    function requestRandomWords(RandomWordsRequest calldata req) external returns (uint256 requestId);
}

/// @title ChainlinkVrfProvider
/// @notice Production randomness for Grail Break: a thin IRandomnessProvider adapter over
///         Chainlink VRF v2.5 (subscription mode). The game asks for a word; the
///         coordinator's guardian-of-randomness proof lands here and is forwarded to the
///         consumer. The VRF request/fulfillment pair on-chain IS the "randomness proof"
///         the frontend links to.
///
///         Ops: create a VRF subscription, fund it (LINK or native), add THIS contract
///         as a consumer on the subscription, then point GrailBreak at this provider.
contract ChainlinkVrfProvider is IRandomnessProvider, Ownable {
    IVRFCoordinatorV2Plus public coordinator;
    bytes32 public keyHash;
    uint256 public subId;
    uint16 public requestConfirmations = 3;
    uint32 public callbackGasLimit = 500_000;
    bool public nativePayment = true; // pay the sub in ETH (no LINK ops on Base)

    /// The only contract allowed to request (GrailBreak).
    address public consumer;
    /// requestId => consumer to call back (survives a consumer re-wire mid-flight).
    mapping(uint256 => address) public consumerOfRequest;

    // VRFV2PlusClient.EXTRA_ARGS_V1_TAG — selector for ExtraArgsV1{bool nativePayment}.
    bytes4 private constant EXTRA_ARGS_V1_TAG = bytes4(keccak256("VRF ExtraArgsV1"));

    event CoordinatorSet(address coordinator, bytes32 keyHash, uint256 subId);
    event RequestConfigSet(uint16 confirmations, uint32 gasLimit, bool nativePayment);
    event ConsumerSet(address consumer);
    event Requested(uint256 indexed requestId, address indexed consumer);
    event Fulfilled(uint256 indexed requestId, uint256 word);

    constructor(address owner_, IVRFCoordinatorV2Plus coordinator_, bytes32 keyHash_, uint256 subId_)
        Ownable(owner_)
    {
        coordinator = coordinator_;
        keyHash = keyHash_;
        subId = subId_;
    }

    function setCoordinator(IVRFCoordinatorV2Plus c, bytes32 kh, uint256 sid) external onlyOwner {
        coordinator = c;
        keyHash = kh;
        subId = sid;
        emit CoordinatorSet(address(c), kh, sid);
    }

    function setRequestConfig(uint16 confirmations, uint32 gasLimit, bool native_) external onlyOwner {
        requestConfirmations = confirmations;
        callbackGasLimit = gasLimit;
        nativePayment = native_;
        emit RequestConfigSet(confirmations, gasLimit, native_);
    }

    function setConsumer(address c) external onlyOwner {
        consumer = c;
        emit ConsumerSet(c);
    }

    function requestRandomness() external returns (uint256 requestId) {
        require(msg.sender == consumer, "not consumer");
        requestId = coordinator.requestRandomWords(
            IVRFCoordinatorV2Plus.RandomWordsRequest({
                keyHash: keyHash,
                subId: subId,
                requestConfirmations: requestConfirmations,
                callbackGasLimit: callbackGasLimit,
                numWords: 1,
                extraArgs: abi.encodeWithSelector(EXTRA_ARGS_V1_TAG, nativePayment)
            })
        );
        consumerOfRequest[requestId] = msg.sender;
        emit Requested(requestId, msg.sender);
    }

    /// @notice VRF coordinator callback (the v2.5 coordinator calls this exact selector).
    function rawFulfillRandomWords(uint256 requestId, uint256[] calldata randomWords) external {
        require(msg.sender == address(coordinator), "not coordinator");
        address c = consumerOfRequest[requestId];
        require(c != address(0), "unknown request");
        delete consumerOfRequest[requestId];
        IRandomnessConsumer(c).fulfillRandomness(requestId, randomWords[0]);
        emit Fulfilled(requestId, randomWords[0]);
    }
}
