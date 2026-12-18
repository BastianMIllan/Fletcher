// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IRandomnessProvider, IRandomnessConsumer} from "./IRandomness.sol";

/// @notice The slice of PrizeVault the game needs (Slabz runs its OWN vault instance —
///         PrizeVault binds to exactly one game address via setGame).
interface IPrizeVault {
    function lock(uint256 tokenId) external;
    function release(uint256 tokenId, address to) external;
    function sponsorOf(uint256 tokenId) external view returns (address);
}

/// @title SlabzScratch
/// @notice The SLABZ scratcher. A ticket costs a flat USDC price ($10 at launch) and
///         plays against the FIRST available card in the prize rack — a real vaulted
///         MirrorCard with its display value and win odds frozen when it was stocked.
///         Match three logos (the scratch reveal is theater over the on-chain roll) and
///         the card is yours.
///
///         Lock-before-roll, card-denominated (HyperPack's no-float rule, in slabs):
///           - A prize card must be IN the vault before it can be stocked (vault.lock
///             reverts otherwise) — the rack can never advertise a card we don't hold.
///           - Buying a ticket LOCKS the front card to that ticket before randomness is
///             requested. A win is funded the moment it exists; a loss returns the card
///             to the front of the rack.
///           - An empty rack refuses tickets ("rack empty") — never the other way around.
///           - Odds and prize value are frozen per ticket: re-stocking or re-pricing
///             never moves a live ticket.
///
///         The winner claims the MirrorCard straight from the vault (claimPrize) — no
///         fulfillment dependency, so no cash-out backstop is needed: the card is already
///         on Base, escrowed, and only this contract can release it.
///
///         Compliance levers mirror GrailBreak/HyperPack: per-wallet daily ticket caps,
///         pause, jurisdiction blocklist, operator-submitted free tickets that ride the
///         exact same odds and the exact same rack (no second-class tickets).
contract SlabzScratch is Ownable, IRandomnessConsumer {
    using SafeERC20 for IERC20;

    enum TicketStatus {
        None, //    0
        Pending, // 1: randomness in flight; the prize card is locked to this ticket
        Lost, //    2: terminal; card returned to the rack
        Won, //     3: card held for the winner
        Claimed //  4: terminal; card released to the winner
    }

    enum PrizeState {
        None, //      0
        Available, // 1: in the rack, front-most Available card backs the next ticket
        Held, //      2: locked to a pending ticket
        Awarded, //   3: a ticket won it; waiting for the winner's claim
        Claimed, //   4: terminal; released to the winner
        Withdrawn //  5: terminal; pulled by the owner while still Available
    }

    struct Prize {
        uint256 tokenId; //     the vaulted MirrorCard
        uint64 valueUsdc; //    display value, frozen at stocking (6 decimals)
        uint32 winChancePpm; // posted odds for tickets played against this card
        uint256 wonByTicket; // ticketId once Awarded/Claimed
        PrizeState state;
    }

    struct Ticket {
        address player;
        uint64 priceUsdc; //      frozen at purchase (0 = free compliance entry)
        uint64 prizeValueUsdc; // frozen — what this ticket plays for
        uint32 winChancePpm; //   frozen — a re-stock never moves a live ticket
        uint32 prizeIndex; //     rack slot this ticket locked
        uint64 requestedAt;
        uint64 resolvedAt;
        uint256 requestId;
        uint256 roll; //          PPM-space roll, set on resolution (also the scratch-grid seed)
        TicketStatus status;
    }

    uint32 public constant PPM = 1_000_000;

    IERC20 public immutable usdc;
    IPrizeVault public immutable vault;
    IRandomnessProvider public provider; // swappable (recovery path), as in GrailBreak

    uint64 public ticketPriceUsdc = 10_000_000; // $10 launch price
    uint32 public maxTicketsPerWalletDay; //       spend limit (compliance switch); 0 = unlimited
    bool public paused; //                         compliance switch: blocks NEW tickets only

    Prize[] public prizes;
    uint256 public prizeCursor; //     lowest rack index that might still be Available
    uint256 public availableCount; //  rack cards a new ticket could lock right now

    uint256 public nextTicketId = 1;
    mapping(uint256 => Ticket) public tickets;
    mapping(uint256 => uint256) public ticketOfRequest; // requestId => ticketId (stale ids deleted)
    mapping(address => uint256[]) private _ticketsOf; //  player => ticket ids (history paging)
    /// wallet => UTC day index => tickets bought that day.
    mapping(address => mapping(uint256 => uint32)) public ticketsByWalletDay;

    mapping(address => bool) public isOperator; // engine: free tickets, ops
    mapping(address => bool) public blocked; //    compliance switch: jurisdiction blocklist

    /// How long a randomness request may hang before ANYONE can re-request it.
    uint64 public randomnessTimeout = 1 hours;

    event OperatorSet(address indexed op, bool allowed);
    event ProviderSet(address indexed provider);
    event BlockedSet(address indexed user, bool isBlocked);
    event RandomnessTimeoutSet(uint64 timeout);
    event TicketPriceSet(uint64 priceUsdc);
    event MaxTicketsPerWalletDaySet(uint32 max);
    event PausedSet(bool paused);
    event PrizeStocked(uint256 indexed prizeIndex, uint256 indexed tokenId, uint64 valueUsdc, uint32 winChancePpm);
    event PrizeWithdrawn(uint256 indexed prizeIndex, uint256 indexed tokenId, address indexed to);
    event Skimmed(address indexed to, uint256 amount);
    event TicketBought(
        uint256 indexed ticketId,
        address indexed player,
        uint256 indexed prizeIndex,
        uint256 prizeTokenId,
        uint64 priceUsdc,
        uint64 prizeValueUsdc,
        uint32 winChancePpm,
        uint256 requestId,
        bool free
    );
    event TicketResolved(uint256 indexed ticketId, address indexed player, uint256 indexed prizeIndex, uint256 roll, bool won);
    event PrizeClaimed(uint256 indexed ticketId, uint256 indexed prizeIndex, uint256 tokenId, address indexed winner);
    event RandomnessRetried(uint256 indexed ticketId, uint256 oldRequestId, uint256 newRequestId);

    constructor(address owner_, IERC20 usdc_, IPrizeVault vault_) Ownable(owner_) {
        usdc = usdc_;
        vault = vault_;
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
    /// otherwise strand pending tickets: swap, then retryRandomness each one).
    function setProvider(IRandomnessProvider p) external onlyOwner {
        require(address(p) != address(0), "provider=0");
        provider = p;
        emit ProviderSet(address(p));
    }

    function setBlocked(address user, bool isBlocked) external onlyOwner {
        blocked[user] = isBlocked;
        emit BlockedSet(user, isBlocked);
    }

    function setRandomnessTimeout(uint64 t) external onlyOwner {
        require(t >= 10 minutes, "timeout too short");
        randomnessTimeout = t;
        emit RandomnessTimeoutSet(t);
    }

    /// @notice Re-price future tickets. Live (pending) tickets froze their own price.
    function setTicketPrice(uint64 priceUsdc) external onlyOwner {
        require(priceUsdc > 0, "price=0");
        ticketPriceUsdc = priceUsdc;
        emit TicketPriceSet(priceUsdc);
    }

    function setMaxTicketsPerWalletDay(uint32 max) external onlyOwner {
        maxTicketsPerWalletDay = max;
        emit MaxTicketsPerWalletDaySet(max);
    }

    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit PausedSet(paused_);
    }

    // ============================ the rack ============================
    /// @notice Stock a prize card. Reverts unless the mirror is ALREADY deposited in the
    /// vault — the rack can never advertise a card the vault doesn't hold. Value and odds
    /// are frozen onto the slot (and onto every ticket that plays for it).
    function stockPrize(uint256 tokenId, uint64 valueUsdc, uint32 winChancePpm) external onlyOwner returns (uint256 prizeIndex) {
        require(valueUsdc > 0, "value=0");
        require(winChancePpm > 0 && winChancePpm <= PPM, "bad ppm");
        vault.lock(tokenId); // reverts if not deposited — the rack cannot be unfunded
        prizeIndex = prizes.length;
        prizes.push(Prize({tokenId: tokenId, valueUsdc: valueUsdc, winChancePpm: winChancePpm, wonByTicket: 0, state: PrizeState.Available}));
        availableCount += 1;
        emit PrizeStocked(prizeIndex, tokenId, valueUsdc, winChancePpm);
    }

    /// @notice Pull a card out of the rack (rotation/re-pricing) — ONLY while Available.
    /// A card locked to a pending ticket or won can never be withdrawn.
    function withdrawPrize(uint256 prizeIndex) external onlyOwner {
        Prize storage p = prizes[prizeIndex];
        require(p.state == PrizeState.Available, "not available");
        p.state = PrizeState.Withdrawn;
        availableCount -= 1;
        address to = vault.sponsorOf(p.tokenId);
        vault.release(p.tokenId, to);
        emit PrizeWithdrawn(prizeIndex, p.tokenId, to);
    }

    /// @notice Withdraw ticket revenue. Prizes are cards, not USDC — every dollar in the
    /// contract is revenue, so there is no lock bookkeeping to respect here.
    function skim(address to, uint256 amount) external onlyOwner {
        require(to != address(0), "to=0");
        require(amount > 0, "zero");
        usdc.safeTransfer(to, amount);
        emit Skimmed(to, amount);
    }

    // ============================ tickets ============================
    /// @notice Buy a ticket (approve USDC first). Locks the front card of the rack to
    /// this ticket BEFORE randomness is requested — a win is funded the moment it exists.
    /// Reverts "rack empty" when no card is available to back another ticket.
    function buyTicket() external returns (uint256 ticketId) {
        _checkPlayable(msg.sender);
        _bumpDailyCount(msg.sender);
        usdc.safeTransferFrom(msg.sender, address(this), ticketPriceUsdc);
        ticketId = _recordTicket(msg.sender, ticketPriceUsdc, false);
    }

    /// @notice Free-entry route (compliance: jurisdictions that require a no-purchase
    /// entry). Operator-submitted. Identical ticket: same odds, same rack, can win.
    function freeTicket(address entrant) external onlyOperator returns (uint256 ticketId) {
        require(entrant != address(0), "entrant=0");
        _checkPlayable(entrant);
        _bumpDailyCount(entrant);
        ticketId = _recordTicket(entrant, 0, true);
    }

    function _checkPlayable(address entrant) internal view {
        require(!paused, "paused");
        require(!blocked[entrant], "blocked");
        require(address(provider) != address(0), "provider unset");
    }

    function _bumpDailyCount(address entrant) internal {
        if (maxTicketsPerWalletDay != 0) {
            uint256 day = block.timestamp / 1 days;
            uint32 taken = ticketsByWalletDay[entrant][day];
            require(taken < maxTicketsPerWalletDay, "daily limit");
            ticketsByWalletDay[entrant][day] = taken + 1;
        }
    }

    /// @dev Lock the lowest-index Available card. The cursor only ever skips terminal
    /// slots (Claimed/Withdrawn) — a Held card that loses returns Available at its old
    /// index and pulls the cursor back, so the rack always sells front-to-back.
    function _lockNextPrize() internal returns (uint256 prizeIndex) {
        uint256 n = prizes.length;
        uint256 i = prizeCursor;
        while (i < n && _terminal(prizes[i].state)) {
            i++; // permanent skip — safe to persist
        }
        prizeCursor = i;
        while (i < n && prizes[i].state != PrizeState.Available) {
            i++; // Held/Awarded slots may free up later — do NOT persist past them
        }
        require(i < n, "rack empty");
        prizes[i].state = PrizeState.Held;
        availableCount -= 1;
        return i;
    }

    function _terminal(PrizeState s) internal pure returns (bool) {
        return s == PrizeState.Claimed || s == PrizeState.Withdrawn;
    }

    function _recordTicket(address player, uint64 price, bool free) internal returns (uint256 ticketId) {
        uint256 prizeIndex = _lockNextPrize();
        Prize storage p = prizes[prizeIndex];

        ticketId = nextTicketId++;
        uint256 requestId = provider.requestRandomness();
        tickets[ticketId] = Ticket({
            player: player,
            priceUsdc: price,
            prizeValueUsdc: p.valueUsdc,
            winChancePpm: p.winChancePpm,
            prizeIndex: uint32(prizeIndex),
            requestedAt: uint64(block.timestamp),
            resolvedAt: 0,
            requestId: requestId,
            roll: 0,
            status: TicketStatus.Pending
        });
        ticketOfRequest[requestId] = ticketId;
        _ticketsOf[player].push(ticketId);

        emit TicketBought(ticketId, player, prizeIndex, p.tokenId, price, p.valueUsdc, p.winChancePpm, requestId, free);
    }

    // ============================ resolution ============================
    /// @notice Randomness callback. Win if `word % 1e6 < winChancePpm` (the odds frozen
    /// on the ticket). A loss returns the card to the rack; a win holds it for the claim.
    function fulfillRandomness(uint256 requestId, uint256 randomWord) external {
        require(msg.sender == address(provider), "not provider");
        uint256 ticketId = ticketOfRequest[requestId];
        require(ticketId != 0, "unknown request");
        Ticket storage t = tickets[ticketId];
        require(t.status == TicketStatus.Pending && t.requestId == requestId, "stale request");

        delete ticketOfRequest[requestId];

        uint256 roll = randomWord % PPM;
        bool won = roll < t.winChancePpm;
        t.roll = roll;
        t.resolvedAt = uint64(block.timestamp);

        Prize storage p = prizes[t.prizeIndex];
        if (won) {
            t.status = TicketStatus.Won;
            p.state = PrizeState.Awarded; // card stays vaulted until the winner claims
            p.wonByTicket = ticketId;
        } else {
            t.status = TicketStatus.Lost;
            p.state = PrizeState.Available; // back to the front of the rack
            availableCount += 1;
            if (t.prizeIndex < prizeCursor) prizeCursor = t.prizeIndex;
        }
        emit TicketResolved(ticketId, t.player, t.prizeIndex, roll, won);
    }

    /// @notice Recovery: if the provider never answered, ANYONE can re-request after the
    /// timeout. The ticket (player, odds, locked card) is unchanged; the old request id
    /// is invalidated so a late fulfillment of it reverts.
    function retryRandomness(uint256 ticketId) external {
        Ticket storage t = tickets[ticketId];
        require(t.status == TicketStatus.Pending, "nothing pending");
        require(block.timestamp >= t.requestedAt + randomnessTimeout, "not timed out");

        uint256 oldId = t.requestId;
        delete ticketOfRequest[oldId];
        uint256 newId = provider.requestRandomness();
        t.requestId = newId;
        t.requestedAt = uint64(block.timestamp);
        ticketOfRequest[newId] = ticketId;
        emit RandomnessRetried(ticketId, oldId, newId);
    }

    // ============================ claims ============================
    /// @notice Winner pulls the MirrorCard out of the vault. No fulfillment dependency —
    /// the card was escrowed before the ticket existed, so a won prize cannot be
    /// stranded. Deliberately NOT gated on the blocklist — it's the winner's card.
    function claimPrize(uint256 ticketId) external {
        Ticket storage t = tickets[ticketId];
        require(t.status == TicketStatus.Won, "not claimable");
        require(msg.sender == t.player, "not winner");
        t.status = TicketStatus.Claimed;
        Prize storage p = prizes[t.prizeIndex];
        p.state = PrizeState.Claimed;
        vault.release(p.tokenId, t.player);
        emit PrizeClaimed(ticketId, t.prizeIndex, p.tokenId, t.player);
    }

    // ============================ views ============================
    function prizeCount() external view returns (uint256) {
        return prizes.length;
    }

    /// @notice The card the NEXT ticket would play for (front of the rack).
    function currentPrize()
        external
        view
        returns (bool exists, uint256 prizeIndex, uint256 tokenId, uint64 valueUsdc, uint32 winChancePpm)
    {
        uint256 n = prizes.length;
        for (uint256 i = prizeCursor; i < n; i++) {
            if (prizes[i].state == PrizeState.Available) {
                return (true, i, prizes[i].tokenId, prizes[i].valueUsdc, prizes[i].winChancePpm);
            }
        }
        return (false, 0, 0, 0, 0);
    }

    function ticketCountOf(address player) external view returns (uint256) {
        return _ticketsOf[player].length;
    }

    /// Paged ticket history for the frontend (oldest first; page from the back for recent).
    function ticketsOfSlice(address player, uint256 start, uint256 count)
        external
        view
        returns (uint256[] memory out)
    {
        uint256[] storage ids = _ticketsOf[player];
        uint256 end = start + count;
        if (end > ids.length) end = ids.length;
        if (start >= end) return new uint256[](0);
        out = new uint256[](end - start);
        for (uint256 i = start; i < end; i++) {
            out[i - start] = ids[i];
        }
    }

    /// @notice Whether a ticket can be bought right now, and why not if it can't.
    function playable() external view returns (bool open, string memory reason) {
        if (paused) return (false, "paused");
        if (address(provider) == address(0)) return (false, "provider unset");
        if (availableCount == 0) return (false, "rack empty");
        return (true, "");
    }
}
