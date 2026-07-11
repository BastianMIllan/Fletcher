// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title SCALPERSToken
/// @notice $SCALPERS — fixed-supply, real-burn ERC-20. The Grail Break game burns it
///         via `burnFrom` (allowance-gated), so total supply actually decreases on-chain;
///         no dead-wallet accounting. No mint function, no hooks, no onlyOwner anything:
///         the full supply is minted once to the distributor and that's the end of issuance.
///         Ownable is inherited purely so `renounceOwnership()` flips `owner()` to the
///         zero address — the badge token scanners look for; the owner controls nothing.
contract SCALPERSToken is ERC20, ERC20Burnable, ERC20Permit, Ownable {
    constructor(address distributor, uint256 supply)
        ERC20("Scalpers", "SCALPERS")
        ERC20Permit("Scalpers")
        Ownable(msg.sender)
    {
        require(distributor != address(0), "distributor=0");
        _mint(distributor, supply);
    }
}
