// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title FletcherStake
/// @notice "Stake $FLETCHER, win a $100 slab daily." Holders lock $FLETCHER here to enter
///         the daily slab raffle; ticket math (USD snapshot at stake time, 25-ticket cap)
///         lives entirely off-chain in the worker — this contract only holds tokens and
///         enforces the lock.
///
///         Lock rule: EVERY stake (including a top-up) re-locks the caller's WHOLE position
///         for 7 days from that stake's block timestamp. This is intentional — topping up
///         renews the commitment. After the lock expires the position simply stays staked
///         (and keeps entering draws) until the user unstakes.
///
///         The lock uses block.timestamp exclusively — never block numbers — because
///         Robinhood Chain's EVM block.number opcode disagrees with the RPC's
///         eth_blockNumber.
///
///         NO-ADMIN GUARANTEE: this contract has no owner, no operator, no pause, no
///         upgrade path, and no function of any kind that can move, sweep, or freeze a
///         user's staked tokens. The ONLY way tokens leave is the staker calling
///         unstake() after their own lock expires. What you stake is yours, period.
///
///         Fee-on-transfer safety: stake() credits the balance delta this contract
///         actually received, not the amount requested, so a deflationary token cannot
///         inflate a staked balance beyond what is really held.
contract FletcherStake is ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice The $FLETCHER token being staked. Immutable — set once at deploy.
    IERC20 public immutable stakeToken;

    /// @notice user => tokens currently staked (actual received amounts).
    mapping(address => uint256) public stakedOf;

    /// @notice user => earliest timestamp their position can be unstaked.
    ///         Reset to block.timestamp + 7 days on EVERY stake (top-ups re-lock).
    mapping(address => uint256) public lockedUntil;

    /// @notice Sum of all staked balances (actual received amounts).
    uint256 public totalStaked;

    uint256 public constant LOCK_PERIOD = 7 days;

    event Staked(address indexed user, uint256 amount, uint256 timestamp);
    event Unstaked(address indexed user, uint256 amount, uint256 timestamp);

    constructor(address stakeToken_) {
        require(stakeToken_ != address(0), "token=0");
        stakeToken = IERC20(stakeToken_);
    }

    /// @notice Stake `amount` $FLETCHER. Pulls tokens from the caller and re-locks the
    ///         caller's ENTIRE position for 7 days from now. Credits the amount actually
    ///         received (balance delta), so fee-on-transfer tokens can't inflate stakes.
    /// @param amount Tokens to pull from the caller (must be approved beforehand).
    function stake(uint256 amount) external nonReentrant {
        require(amount > 0, "zero");
        uint256 before = stakeToken.balanceOf(address(this));
        stakeToken.safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = stakeToken.balanceOf(address(this)) - before;
        require(received > 0, "nothing received");
        stakedOf[msg.sender] += received;
        totalStaked += received;
        lockedUntil[msg.sender] = block.timestamp + LOCK_PERIOD;
        emit Staked(msg.sender, received, block.timestamp);
    }

    /// @notice Unstake `amount` back to the caller. Only after the caller's lock expired.
    ///         Partial unstakes are fine; whatever remains stays staked and keeps
    ///         entering draws. Unstaking does NOT extend or reset the lock.
    /// @param amount Tokens to return to the caller.
    function unstake(uint256 amount) external nonReentrant {
        require(amount > 0, "zero");
        uint256 staked = stakedOf[msg.sender];
        require(amount <= staked, "exceeds stake");
        require(block.timestamp >= lockedUntil[msg.sender], "locked");
        stakedOf[msg.sender] = staked - amount;
        totalStaked -= amount;
        stakeToken.safeTransfer(msg.sender, amount);
        emit Unstaked(msg.sender, amount, block.timestamp);
    }
}
