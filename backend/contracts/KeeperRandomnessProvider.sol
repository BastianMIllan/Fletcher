// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IRandomnessProvider, IRandomnessConsumer} from "./IRandomness.sol";

/// @title KeeperRandomnessProvider
/// @notice Verifiable randomness for Grail Break on chains WITHOUT Chainlink VRF (Robinhood Chain
///         has CCIP + Data Feeds but not VRF). Each request's word is derived ON-CHAIN from two
///         inputs that neither the operator nor a hitter can choose after a hit is placed:
///
///           1. a FUTURE block hash — blockhash(requestBlock + 1), unknown when the hit lands, and
///           2. the keeper's next HASH-CHAIN reveal — pre-committed, so the operator cannot grind it.
///
///           randomWord = keccak256(reveal, blockhash(requestBlock + 1), requestId, consumer)
///
///         The keeper only DELIVERS the reveal in commitment order; it cannot pick the outcome (the
///         reveal is fixed by the on-chain commitment, the block hash is future). If the keeper stalls
///         or a malicious operator WITHHOLDS to dodge a payout, ANYONE can `publicResolve` from the
///         block hash alone after `publicResolveBlocks` — so a win can never be griefed.
///
///         This is an IRandomnessProvider like ChainlinkVrfProvider, so the game is unchanged and can
///         be upgraded to a real VRF later via GrailBreak.setProvider once one lands on the chain.
///
///         Hash chain: pick a secret seed, set s_n = seed and s_{i-1} = keccak256(s_i); publish
///         commitment = s_0. Reveal s_1, s_2, ... in order — each satisfies keccak256(s_i) == commitment
///         at the time it is used, then becomes the new commitment. Re-arm with `setCommitment` when the
///         chain nears exhaustion.
contract KeeperRandomnessProvider is IRandomnessProvider, Ownable {
    address public keeper; //    the worker that delivers reveals (operator)
    address public consumer; //  GrailBreak — the only address allowed to request
    bytes32 public commitment; // hash-chain head; the next reveal must keccak256() to this
    uint256 public nextId;
    /// After this many blocks past the request, ANYONE may block-hash-resolve a stuck request.
    uint64 public publicResolveBlocks = 30;

    struct Req {
        address consumer;
        uint64 blockNumber;
        bool done;
    }

    mapping(uint256 => Req) public requests;

    event KeeperSet(address keeper);
    event ConsumerSet(address consumer);
    event CommitmentSet(bytes32 commitment);
    event PublicResolveBlocksSet(uint64 blocks);
    event Requested(uint256 indexed requestId, address indexed consumer, uint256 blockNumber);
    event Fulfilled(uint256 indexed requestId, uint256 word, bool viaPublicResolve);

    constructor(address owner_, address keeper_, bytes32 commitment_) Ownable(owner_) {
        keeper = keeper_;
        commitment = commitment_;
    }

    function setKeeper(address k) external onlyOwner {
        keeper = k;
        emit KeeperSet(k);
    }

    function setConsumer(address c) external onlyOwner {
        consumer = c;
        emit ConsumerSet(c);
    }

    /// @notice Re-arm the hash chain (rotate the operator seed, or after the chain is exhausted).
    function setCommitment(bytes32 c) external onlyOwner {
        commitment = c;
        emit CommitmentSet(c);
    }

    function setPublicResolveBlocks(uint64 b) external onlyOwner {
        require(b >= 2 && b <= 200, "range");
        publicResolveBlocks = b;
        emit PublicResolveBlocksSet(b);
    }

    /// @inheritdoc IRandomnessProvider
    function requestRandomness() external returns (uint256 id) {
        require(msg.sender == consumer, "not consumer");
        id = ++nextId;
        requests[id] = Req({consumer: msg.sender, blockNumber: uint64(block.number), done: false});
        emit Requested(id, msg.sender, block.number);
    }

    /// @notice Happy path: the keeper delivers the next hash-chain reveal; the CONTRACT derives the
    ///         word by mixing the reveal with the future block hash. Must be called within 256 blocks
    ///         of the request (block-hash availability window); otherwise the game's `retryRandomness`
    ///         re-requests a fresh word after its timeout.
    function fulfill(uint256 id, bytes32 reveal) external {
        require(msg.sender == keeper, "not keeper");
        Req storage r = requests[id];
        require(r.consumer != address(0) && !r.done, "bad id");
        require(keccak256(abi.encodePacked(reveal)) == commitment, "bad reveal");
        bytes32 bh = blockhash(uint256(r.blockNumber) + 1);
        require(bh != bytes32(0), "blockhash unavailable");
        commitment = reveal; // advance the chain
        r.done = true;
        uint256 word = uint256(keccak256(abi.encodePacked(reveal, bh, id, r.consumer)));
        IRandomnessConsumer(r.consumer).fulfillRandomness(id, word);
        emit Fulfilled(id, word, false);
    }

    /// @notice Liveness backstop: if the keeper has not resolved within `publicResolveBlocks`, ANYONE
    ///         may resolve from the future block hash alone (no operator secret). This preserves the
    ///         "recoverable by anyone" guarantee even against a withholding operator. Same 256-block
    ///         window as `fulfill`.
    function publicResolve(uint256 id) external {
        Req storage r = requests[id];
        require(r.consumer != address(0) && !r.done, "bad id");
        require(block.number >= uint256(r.blockNumber) + publicResolveBlocks, "too soon");
        bytes32 bh = blockhash(uint256(r.blockNumber) + 1);
        require(bh != bytes32(0), "blockhash unavailable");
        r.done = true;
        uint256 word = uint256(keccak256(abi.encodePacked(bh, id, r.consumer)));
        IRandomnessConsumer(r.consumer).fulfillRandomness(id, word);
        emit Fulfilled(id, word, true);
    }
}
