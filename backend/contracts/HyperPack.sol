// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IRandomnessProvider, IRandomnessConsumer} from "./IRandomness.sol";

/// @title HyperPack
/// @notice Pay-for-a-chance pack game. Each tier sells entries (USDC) against a posted
///         win chance for one CC machine pack (e.g. $5 entry, 16% to win the $25 pack).
///         Odds are public, frozen per ticket, and rolled with verifiable randomness
///         AFTER payment — nobody (house included) sees a roll before the money is in.
///
///         Solvency is a contract guarantee, not a treasury promise (the no-float rule):
///           - The prize pool IS this contract's USDC balance — publicly auditable.
///           - An entry is only accepted if the pool's FREE balance already covers that
///             entry's full pack cost; the cost is locked before randomness is requested.
///           - Loss → the lock releases back to the pool. Win → the lock pays for the
///             pack, exactly once (collected for fulfillment XOR cashed out by winner).
///           - `balanceOf(this) >= lockedUsdc` holds at every instant. A hot streak can
///             never put the house underwater — it just pauses the tier ("refilling")
///             until edge from new entries rebuilds the pool.
///           - skim() (profit withdrawal) can never touch locked funds or take the free
///             pool below `reserveFloorUsdc`.
///
///         Fulfillment: a win is delivered as a REAL pack rip on the tier's CC machine
///         (worker collects the locked USDC, bridges, buys with the winner as recipient,
///         mints the mirror). If the house hasn't collected the win within
///         `fulfillTimeout`, the winner may pull the full pack cost in USDC themselves —
///         an on-chain backstop so a won prize can never be silently stranded.
///
///         Compliance levers mirror GrailBreak: per-wallet daily entry caps, per-tier and
///         global pauses, jurisdiction blocklist, operator-submitted free entries that
///         ride the exact same odds (no second-class tickets).
contract HyperPack is Ownable, IRandomnessConsumer {
    using SafeERC20 for IERC20;

    enum EntryStatus {
        None, //      0
        Pending, //   1: randomness in flight
        Lost, //      2: terminal; lock released to pool
        Won, //       3: lock held for the winner's pack
        Collected, // 4: terminal; lock sent to fulfiller (pack rip in progress)
        CashedOut //  5: terminal; winner pulled the pack cost in USDC (backstop)
    }

    struct Tier {
        uint64 entryCostUsdc; //          price per ticket (6 decimals)
        uint64 packCostUsdc; //           what a win locks/pays — the CC machine price
        uint32 winChancePpm; //           posted odds, parts-per-million (160000 = 16%)
        uint32 maxEntriesPerWalletDay; // spend limit (compliance switch); 0 = unlimited
        bool paused;
        bool exists;
    }

    struct Entry {
        address player;
        uint8 tierId;
        uint64 entryCostUsdc; //  frozen at entry
        uint64 packCostUsdc; //   frozen at entry (the locked amount)
        uint32 winChancePpm; //   frozen at entry — a tier re-tune never moves a live ticket
        uint64 requestedAt;
        uint64 resolvedAt;
        uint256 requestId;
        uint256 roll; //          PPM-space roll, set on resolution
        EntryStatus status;
    }

    uint32 public constant PPM = 1_000_000;

    IERC20 public immutable usdc;
    IRandomnessProvider public provider; // swappable (recovery path), as in GrailBreak

    uint256 public nextEntryId = 1;
    mapping(uint256 => Entry) public entries;
    mapping(uint256 => uint256) public entryOfRequest; // requestId => entryId (stale ids deleted)
    mapping(uint8 => Tier) public tiers;
    /// tierId => wallet => UTC day index => entries taken that day.
    mapping(uint8 => mapping(address => mapping(uint256 => uint32))) public entriesByWalletDay;
    mapping(address => uint256[]) private _entriesOf; // player => entry ids (history paging)

    mapping(address => bool) public isOperator; // engine: collects wins, free entries
    mapping(address => bool) public blocked; //    compliance switch: jurisdiction blocklist

    /// USDC committed to pending entries + uncollected wins. Free pool = balance - this.
    uint256 public lockedUsdc;
    /// skim() may not take the FREE pool below this watermark.
    uint256 public reserveFloorUsdc;
    /// Where collected wins go to fund the winner's pack rip (ops treasury).
    address public fulfiller;

    /// How long a randomness request may hang before ANYONE can re-request it.
    uint64 public randomnessTimeout = 1 hours;
    /// How long the house has to collect a win before the winner may cash out directly.
    uint64 public fulfillTimeout = 24 hours;

    bool public allPaused; // master compliance switch: blocks NEW entries only

    event OperatorSet(address indexed op, bool allowed);
    event ProviderSet(address indexed provider);
    event BlockedSet(address indexed user, bool isBlocked);
    event FulfillerSet(address indexed fulfiller);
    event ReserveFloorSet(uint256 floorUsdc);
    event RandomnessTimeoutSet(uint64 timeout);
    event FulfillTimeoutSet(uint64 timeout);
    event AllPausedSet(bool paused);
    event TierSet(
        uint8 indexed tierId,
        uint64 entryCostUsdc,
        uint64 packCostUsdc,
        uint32 winChancePpm,
        uint32 maxEntriesPerWalletDay
    );
    event TierPaused(uint8 indexed tierId, bool paused);
    event Seeded(address indexed from, uint256 amount);
    event Skimmed(address indexed to, uint256 amount);
    event Swept(address indexed to, uint256 amount);
    event EntryPlaced(
        uint256 indexed entryId,
        uint8 indexed tierId,
        address indexed player,
        uint64 entryCostUsdc,
        uint64 packCostUsdc,
        uint32 winChancePpm,
        uint256 requestId,
        bool free
    );
    event EntryResolved(uint256 indexed entryId, uint8 indexed tierId, address indexed player, uint256 roll, bool won);
    event WinCollected(uint256 indexed entryId, address indexed fulfiller, uint256 amount);
    event WinCashedOut(uint256 indexed entryId, address indexed winner, uint256 amount);
    event RandomnessRetried(uint256 indexed entryId, uint256 oldRequestId, uint256 newRequestId);

    constructor(address owner_, IERC20 usdc_) Ownable(owner_) {
        usdc = usdc_;
    }

    modifier onlyOperator() {
        require(isOperator[msg.sender], "not operator");
        _;
    }

    // ============================ admin ============================
    function setOperator(address op, bool allowed) external onlyOwner {
        isOperator[op] = allowed;
        emit OperatorSet(op, allowed);
    }

    /// @notice Swap the randomness backend (recovery path — a dead provider would
    /// otherwise strand pending entries: swap, then retryRandomness each one).
    function setProvider(IRandomnessProvider p) external onlyOwner {
        require(address(p) != address(0), "provider=0");
        provider = p;
        emit ProviderSet(address(p));
    }

    function setBlocked(address user, bool isBlocked) external onlyOwner {
        blocked[user] = isBlocked;
        emit BlockedSet(user, isBlocked);
    }

    function setFulfiller(address f) external onlyOwner {
        require(f != address(0), "fulfiller=0");
        fulfiller = f;
        emit FulfillerSet(f);
    }

    function setReserveFloor(uint256 floorUsdc) external onlyOwner {
        reserveFloorUsdc = floorUsdc;
        emit ReserveFloorSet(floorUsdc);
    }

    function setRandomnessTimeout(uint64 t) external onlyOwner {
        require(t >= 10 minutes, "timeout too short");
        randomnessTimeout = t;
        emit RandomnessTimeoutSet(t);
    }

    function setFulfillTimeout(uint64 t) external onlyOwner {
        require(t >= 1 hours, "timeout too short");
        fulfillTimeout = t;
        emit FulfillTimeoutSet(t);
    }

    function setAllPaused(bool paused_) external onlyOwner {
        allPaused = paused_;
        emit AllPausedSet(paused_);
    }

    /// @notice Create or re-tune a tier. Live (pending) tickets are untouched — every
    /// entry froze its own cost/odds at purchase. Launch config:
    ///   1: $5   → $25 pack   @ 160000 ppm (16%)
    ///   2: $20  → $50 pack   @ 280000 ppm (28%)
    ///   3: $50  → $100 pack  @ 350000 ppm (35%)
    ///   4: $100 → $250 pack  @ 280000 ppm (28%)
    ///   5: $300 → $1000 pack @ 210000 ppm (21%)
    function setTier(
        uint8 tierId,
        uint64 entryCostUsdc,
        uint64 packCostUsdc,
        uint32 winChancePpm,
        uint32 maxEntriesPerWalletDay
    ) external onlyOwner {
        require(entryCostUsdc > 0, "entry=0");
        require(packCostUsdc > 0, "pack=0");
        require(winChancePpm > 0 && winChancePpm <= PPM, "bad ppm");
        Tier storage t = tiers[tierId];
        t.entryCostUsdc = entryCostUsdc;
        t.packCostUsdc = packCostUsdc;
        t.winChancePpm = winChancePpm;
        t.maxEntriesPerWalletDay = maxEntriesPerWalletDay;
        t.exists = true;
        emit TierSet(tierId, entryCostUsdc, packCostUsdc, winChancePpm, maxEntriesPerWalletDay);
    }

    function setTierPaused(uint8 tierId, bool paused_) external onlyOwner {
        require(tiers[tierId].exists, "no tier");
        tiers[tierId].paused = paused_;
        emit TierPaused(tierId, paused_);
    }

    // ============================ pool ============================
    /// @notice Free pool: what's available to back NEW entries (and skimmable above the
    /// reserve floor). Direct USDC transfers to this contract simply enlarge it.
    function freeBalance() public view returns (uint256) {
        return usdc.balanceOf(address(this)) - lockedUsdc;
    }

    /// @notice Bookkept pool top-up (approve first). One-time seeding per tier sizing,
    /// or rebuilding after a cold streak.
    function seed(uint256 amount) external {
        require(amount > 0, "zero");
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        emit Seeded(msg.sender, amount);
    }

    /// @notice Withdraw profit. Can never touch locked funds, and can never take the
    /// free pool below the reserve floor — solvency survives the greediest skim.
    function skim(address to, uint256 amount) external onlyOwner {
        require(to != address(0), "to=0");
        require(amount > 0, "zero");
        require(freeBalance() >= amount + reserveFloorUsdc, "below floor");
        usdc.safeTransfer(to, amount);
        emit Skimmed(to, amount);
    }

    /// @notice Owner escape hatch: withdraw the ENTIRE free (unlocked) balance in one call — for
    /// closing the game or moving the capital into another game. Ignores the reserve floor (that only
    /// smooths solvency during live play), but can NEVER touch `lockedUsdc` — funds already owed to a
    /// pending roll or an unclaimed win stay in the contract, so this cannot rug a player mid-game. To
    /// recover 100%: pause every tier, let pending entries resolve and wins settle (lockedUsdc -> 0),
    /// then sweep.
    function sweepFree(address to) external onlyOwner returns (uint256 amount) {
        require(to != address(0), "to=0");
        amount = freeBalance();
        require(amount > 0, "nothing free");
        usdc.safeTransfer(to, amount);
        emit Swept(to, amount);
    }

    // ============================ entries ============================
    /// @notice Buy a ticket (approve USDC first). The pool must already cover the pack —
    /// the cost is locked BEFORE randomness is requested, so a win is funded the moment
    /// it exists. Reverts "pool refilling" when the tier can't back another prize yet.
    function enter(uint8 tierId) external returns (uint256 entryId) {
        Tier storage t = _enterableTier(tierId, msg.sender);
        _bumpDailyCount(tierId, t, msg.sender);
        usdc.safeTransferFrom(msg.sender, address(this), t.entryCostUsdc);
        entryId = _recordEntry(tierId, t, msg.sender, false);
    }

    /// @notice Free-entry route (compliance: jurisdictions that require a no-purchase
    /// entry). Operator-submitted. Identical ticket: same odds, same lock, can win.
    function freeEntry(uint8 tierId, address entrant) external onlyOperator returns (uint256 entryId) {
        require(entrant != address(0), "entrant=0");
        Tier storage t = _enterableTier(tierId, entrant);
        _bumpDailyCount(tierId, t, entrant);
        entryId = _recordEntry(tierId, t, entrant, true);
    }

    function _enterableTier(uint8 tierId, address entrant) internal view returns (Tier storage t) {
        t = tiers[tierId];
        require(t.exists, "no tier");
        require(!allPaused && !t.paused, "paused");
        require(!blocked[entrant], "blocked");
        require(address(provider) != address(0), "provider unset");
    }

    function _bumpDailyCount(uint8 tierId, Tier storage t, address entrant) internal {
        if (t.maxEntriesPerWalletDay != 0) {
            uint256 day = block.timestamp / 1 days;
            uint32 taken = entriesByWalletDay[tierId][entrant][day];
            require(taken < t.maxEntriesPerWalletDay, "daily limit");
            entriesByWalletDay[tierId][entrant][day] = taken + 1;
        }
    }

    function _recordEntry(uint8 tierId, Tier storage t, address player, bool free) internal returns (uint256 entryId) {
        // The solvency gate: this ticket's prize must be coverable RIGHT NOW (the just-
        // paid entry cost counts — it's in the balance already).
        require(freeBalance() >= t.packCostUsdc, "pool refilling");
        lockedUsdc += t.packCostUsdc;

        entryId = nextEntryId++;
        uint256 requestId = provider.requestRandomness();
        entries[entryId] = Entry({
            player: player,
            tierId: tierId,
            entryCostUsdc: free ? 0 : t.entryCostUsdc,
            packCostUsdc: t.packCostUsdc,
            winChancePpm: t.winChancePpm,
            requestedAt: uint64(block.timestamp),
            resolvedAt: 0,
            requestId: requestId,
            roll: 0,
            status: EntryStatus.Pending
        });
        entryOfRequest[requestId] = entryId;
        _entriesOf[player].push(entryId);

        emit EntryPlaced(
            entryId, tierId, player, free ? 0 : t.entryCostUsdc, t.packCostUsdc, t.winChancePpm, requestId, free
        );
    }

    // ============================ resolution ============================
    /// @notice Randomness callback. Win if `word % 1e6 < winChancePpm` (the odds frozen
    /// on the ticket). Loss releases the lock; a win keeps it held for the prize.
    function fulfillRandomness(uint256 requestId, uint256 randomWord) external {
        require(msg.sender == address(provider), "not provider");
        uint256 entryId = entryOfRequest[requestId];
        require(entryId != 0, "unknown request");
        Entry storage e = entries[entryId];
        require(e.status == EntryStatus.Pending && e.requestId == requestId, "stale request");

        delete entryOfRequest[requestId];

        uint256 roll = randomWord % PPM;
        bool won = roll < e.winChancePpm;
        e.roll = roll;
        e.resolvedAt = uint64(block.timestamp);

        if (won) {
            e.status = EntryStatus.Won; // lock stays — the pack is already paid for
        } else {
            e.status = EntryStatus.Lost;
            lockedUsdc -= e.packCostUsdc;
        }
        emit EntryResolved(entryId, e.tierId, e.player, roll, won);
    }

    /// @notice Recovery: if the provider never answered, ANYONE can re-request after the
    /// timeout. The ticket (player, odds, lock) is unchanged; the old request id is
    /// invalidated so a late fulfillment of it reverts.
    function retryRandomness(uint256 entryId) external {
        Entry storage e = entries[entryId];
        require(e.status == EntryStatus.Pending, "nothing pending");
        require(block.timestamp >= e.requestedAt + randomnessTimeout, "not timed out");

        uint256 oldId = e.requestId;
        delete entryOfRequest[oldId];
        uint256 newId = provider.requestRandomness();
        e.requestId = newId;
        e.requestedAt = uint64(block.timestamp);
        entryOfRequest[newId] = entryId;
        emit RandomnessRetried(entryId, oldId, newId);
    }

    // ============================ wins ============================
    /// @notice Engine collects a win's locked USDC to fund the winner's pack rip
    /// (bridge → CC generatePack with the winner as recipient → mirror mint).
    function collectWin(uint256 entryId) external onlyOperator {
        Entry storage e = entries[entryId];
        require(e.status == EntryStatus.Won, "not collectable");
        require(fulfiller != address(0), "fulfiller unset");
        e.status = EntryStatus.Collected;
        lockedUsdc -= e.packCostUsdc;
        usdc.safeTransfer(fulfiller, e.packCostUsdc);
        emit WinCollected(entryId, fulfiller, e.packCostUsdc);
    }

    /// @notice Backstop: if the house hasn't collected the win within `fulfillTimeout`,
    /// the winner pulls the full pack cost in USDC. A won prize can't be stranded.
    /// Deliberately NOT gated on the blocklist — it's the winner's money.
    function cashOutWin(uint256 entryId) external {
        Entry storage e = entries[entryId];
        require(e.status == EntryStatus.Won, "not cashable");
        require(msg.sender == e.player, "not winner");
        require(block.timestamp >= e.resolvedAt + fulfillTimeout, "fulfillment window open");
        e.status = EntryStatus.CashedOut;
        lockedUsdc -= e.packCostUsdc;
        usdc.safeTransfer(e.player, e.packCostUsdc);
        emit WinCashedOut(entryId, e.player, e.packCostUsdc);
    }

    // ============================ views ============================
    function entryCountOf(address player) external view returns (uint256) {
        return _entriesOf[player].length;
    }

    /// Paged ticket history for the frontend (oldest first; page from the back for recent).
    function entriesOfSlice(address player, uint256 start, uint256 count)
        external
        view
        returns (uint256[] memory out)
    {
        uint256[] storage ids = _entriesOf[player];
        uint256 end = start + count;
        if (end > ids.length) end = ids.length;
        if (start >= end) return new uint256[](0);
        out = new uint256[](end - start);
        for (uint256 i = start; i < end; i++) {
            out[i - start] = ids[i];
        }
    }

    /// @notice Whether a tier can take an entry right now, and why not if it can't.
    function tierOpen(uint8 tierId) external view returns (bool open, string memory reason) {
        Tier storage t = tiers[tierId];
        if (!t.exists) return (false, "no tier");
        if (allPaused || t.paused) return (false, "paused");
        if (address(provider) == address(0)) return (false, "provider unset");
        if (freeBalance() < t.packCostUsdc) return (false, "pool refilling");
        return (true, "");
    }
}
