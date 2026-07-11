// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IRandomnessProvider, IRandomnessConsumer} from "./IRandomness.sol";

/// @notice The slice of $SCALPERS the game needs: a REAL burn (supply decreases).
interface IBurnableToken {
    function burnFrom(address account, uint256 amount) external;
}

/// @notice The slice of PrizeVault the game needs.
interface IPrizeVault {
    function lock(uint256 tokenId) external;
    function release(uint256 tokenId, address to) external;
    function sponsorOf(uint256 tokenId) external view returns (address);
}

/// @title GrailBreak
/// @notice Founder-funded burn arena. Each round vaults ONE MirrorCard prize, then sells
///         hits: every hit burns a round-fixed amount of $SCALPERS (the "$5 worth",
///         priced once at round creation — TWAP/admin-supplied, frozen for the round)
///         and rolls verifiable randomness against `breakChancePpm`. Crack = the hitter
///         wins. If `maxHits` is reached with no natural crack, the same randomness
///         picks one previous hit as the winner — every hit stays a ticket, so there is
///         no last-hit snipe.
///
///         Trust rules (enforced here + in PrizeVault, not by policy):
///           - A round can't open unless the prize is already vaulted (lock() reverts).
///           - Cancel is only possible at ZERO hits; after the first hit the prize can
///             only leave to the winner.
///           - Odds, hit cost, and max hits are immutable once the round is created.
///           - Free entries (compliance route) ride the SAME randomness and the SAME
///             fallback raffle as paid hits — no second-class tickets.
///
///         v1 keeps randomness simple and safe: ONE pending hit per game at a time.
///         A stuck request (provider outage) is recoverable by anyone via
///         `retryRandomness` after a timeout — the retry never changes whose hit it is.
///
///         Every hit also earns 1 non-transferable Crack Shard (a counter, not a token)
///         for leaderboards / future utility.
contract GrailBreak is Ownable, IRandomnessConsumer {
    enum GameState {
        None, //      0
        Active, //    1: selling hits
        Broken, //    2: terminal; winner set
        Cancelled //  3: terminal; zero hits, prize returned to sponsor
    }

    struct Game {
        uint256 prizeTokenId; //     the vaulted MirrorCard
        uint256 hitCostTokens; //    $SCALPERS burned per hit (frozen at creation)
        uint256 totalTokensBurned;
        uint32 breakChancePpm; //    natural crack odds, parts-per-million (2000 = 1 in 500)
        uint32 maxHits; //           hard cap; reaching it forces the fallback raffle
        uint32 totalHits;
        uint32 maxHitsPerWallet; //  spend limit (compliance switch); 0 = unlimited
        address winner;
        GameState state;
        bool paused; //              compliance switch: blocks NEW hits only
        bool prizeClaimed;
    }

    /// One-at-a-time randomness in flight for a game. `hitter == 0` means none.
    struct PendingHit {
        uint256 requestId;
        address hitter;
        uint32 hitIndex;
        uint64 requestedAt;
    }

    uint32 public constant PPM = 1_000_000;

    IBurnableToken public immutable token;
    IPrizeVault public immutable vault;
    IRandomnessProvider public provider; // swappable (recovery path); see setProvider note

    uint256 public nextGameId = 1;
    mapping(uint256 => Game) public games;
    mapping(uint256 => PendingHit) public pending; //         gameId => in-flight hit
    mapping(uint256 => uint256) public gameOfRequest; //      requestId => gameId (stale ids deleted)
    mapping(uint256 => address[]) private _hitters; //        gameId => hitter per hit index
    mapping(uint256 => mapping(address => uint256)) public hitsByWallet; // gameId => wallet => hits

    mapping(address => bool) public isOperator; // engine: free entries, ops
    mapping(address => bool) public blocked; //    compliance switch: jurisdiction blocklist
    mapping(address => uint256) public shards; //  Crack Shards — non-transferable by construction

    /// How long a randomness request may hang before ANYONE can re-request it.
    uint64 public randomnessTimeout = 1 hours;

    event OperatorSet(address indexed op, bool allowed);
    event ProviderSet(address indexed provider);
    event BlockedSet(address indexed user, bool isBlocked);
    event RandomnessTimeoutSet(uint64 timeout);
    event GameCreated(
        uint256 indexed gameId,
        uint256 indexed prizeTokenId,
        uint256 hitCostTokens,
        uint32 breakChancePpm,
        uint32 maxHits,
        uint32 maxHitsPerWallet
    );
    event GamePaused(uint256 indexed gameId, bool paused);
    event GameCancelled(uint256 indexed gameId);
    event Hit(uint256 indexed gameId, uint32 indexed hitIndex, address indexed hitter, uint256 tokensBurned, uint256 requestId, bool free);
    event HitResolved(uint256 indexed gameId, uint32 indexed hitIndex, address indexed hitter, uint256 roll, bool cracked);
    event SlabBroken(uint256 indexed gameId, address indexed winner, bool natural, uint32 winningHitIndex);
    event PrizeClaimed(uint256 indexed gameId, address indexed winner, uint256 prizeTokenId);
    event RandomnessRetried(uint256 indexed gameId, uint256 oldRequestId, uint256 newRequestId);
    event ShardEarned(address indexed user, uint256 indexed gameId, uint256 totalShards);

    constructor(address owner_, IBurnableToken token_, IPrizeVault vault_) Ownable(owner_) {
        token = token_;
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

    /// @notice Swap the randomness backend. Needed as a recovery path (a dead provider
    /// would otherwise strand a pending hit forever: swap, then retryRandomness). The
    /// old provider can no longer fulfill — `fulfillRandomness` checks the CURRENT one.
    /// A swap never changes whose hit is pending or the round's odds.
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

    // ============================ rounds ============================
    /// @notice Open a round. Reverts unless the prize mirror is ALREADY deposited in the
    /// vault — "Prize already vaulted" is a contract guarantee, not a promise.
    /// `hitCostTokens` is the $5-worth in $SCALPERS, computed off-chain (TWAP) and frozen.
    function createGame(
        uint256 prizeTokenId,
        uint256 hitCostTokens,
        uint32 breakChancePpm,
        uint32 maxHits,
        uint32 maxHitsPerWallet
    ) external onlyOwner returns (uint256 gameId) {
        require(address(provider) != address(0), "provider unset");
        require(hitCostTokens > 0, "cost=0");
        require(breakChancePpm <= PPM, "ppm > 100%");
        require(maxHits > 0, "maxHits=0");

        gameId = nextGameId++;
        Game storage g = games[gameId];
        g.prizeTokenId = prizeTokenId;
        g.hitCostTokens = hitCostTokens;
        g.breakChancePpm = breakChancePpm;
        g.maxHits = maxHits;
        g.maxHitsPerWallet = maxHitsPerWallet;
        g.state = GameState.Active;

        vault.lock(prizeTokenId); // reverts if not deposited — the round cannot open unfunded

        emit GameCreated(gameId, prizeTokenId, hitCostTokens, breakChancePpm, maxHits, maxHitsPerWallet);
    }

    /// @notice Compliance switch: stop NEW hits. An in-flight hit still resolves (its
    /// randomness is already bought), and a paused round can never touch the prize.
    function setGamePaused(uint256 gameId, bool paused_) external onlyOwner {
        Game storage g = games[gameId];
        require(g.state == GameState.Active, "not active");
        g.paused = paused_;
        emit GamePaused(gameId, paused_);
    }

    /// @notice Cancel a round and return the prize to its sponsor — ONLY at zero hits.
    /// The moment anyone has burned for a hit, the prize can only leave to the winner.
    function cancelGame(uint256 gameId) external onlyOwner {
        Game storage g = games[gameId];
        require(g.state == GameState.Active, "not active");
        require(g.totalHits == 0, "hits taken - cannot cancel");
        g.state = GameState.Cancelled;
        vault.release(g.prizeTokenId, vault.sponsorOf(g.prizeTokenId));
        emit GameCancelled(gameId);
    }

    // ============================ hits ============================
    /// @notice HIT THE GLASS. Burns the round's fixed $SCALPERS cost from the caller
    /// (approve first), records the hit, and requests randomness. One hit may be in
    /// flight per game (v1) — the UI should show "resolving…" until HitResolved.
    function hit(uint256 gameId) external {
        Game storage g = _hittableGame(gameId, msg.sender);
        token.burnFrom(msg.sender, g.hitCostTokens); // 100% burned — no fee, no house cut
        g.totalTokensBurned += g.hitCostTokens;
        _recordHit(gameId, g, msg.sender, g.hitCostTokens, false);
    }

    /// @notice Free-entry route (compliance: jurisdictions that require a no-purchase
    /// entry). Operator-submitted so entrants pay nothing, not even gas. Identical
    /// ticket: same odds, same fallback-raffle eligibility, same shard.
    function freeHit(uint256 gameId, address entrant) external onlyOperator {
        require(entrant != address(0), "entrant=0");
        Game storage g = _hittableGame(gameId, entrant);
        _recordHit(gameId, g, entrant, 0, true);
    }

    function _hittableGame(uint256 gameId, address entrant) internal view returns (Game storage g) {
        g = games[gameId];
        require(g.state == GameState.Active, "not active");
        require(!g.paused, "round paused");
        require(pending[gameId].hitter == address(0), "hit pending");
        require(g.totalHits < g.maxHits, "max hits reached");
        require(!blocked[entrant], "blocked");
        if (g.maxHitsPerWallet != 0) {
            require(hitsByWallet[gameId][entrant] < g.maxHitsPerWallet, "wallet hit limit");
        }
    }

    function _recordHit(uint256 gameId, Game storage g, address entrant, uint256 burned, bool free) internal {
        uint32 hitIndex = g.totalHits;
        g.totalHits = hitIndex + 1;
        _hitters[gameId].push(entrant);
        hitsByWallet[gameId][entrant] += 1;
        shards[entrant] += 1;

        uint256 requestId = provider.requestRandomness();
        pending[gameId] = PendingHit({
            requestId: requestId,
            hitter: entrant,
            hitIndex: hitIndex,
            requestedAt: uint64(block.timestamp)
        });
        gameOfRequest[requestId] = gameId;

        emit Hit(gameId, hitIndex, entrant, burned, requestId, free);
        emit ShardEarned(entrant, gameId, shards[entrant]);
    }

    // ============================ resolution ============================
    /// @notice Randomness callback. Crack if `word % 1e6 < breakChancePpm`. On the final
    /// hit with no natural crack, a second word derived from the SAME verifiable input
    /// picks the fallback winner among ALL hits — every hit stays a live ticket.
    function fulfillRandomness(uint256 requestId, uint256 randomWord) external {
        require(msg.sender == address(provider), "not provider");
        uint256 gameId = gameOfRequest[requestId];
        require(gameId != 0, "unknown request");
        Game storage g = games[gameId];
        PendingHit memory p = pending[gameId];
        require(p.hitter != address(0) && p.requestId == requestId, "stale request");

        delete pending[gameId];
        delete gameOfRequest[requestId];

        uint256 roll = randomWord % PPM;
        bool cracked = roll < g.breakChancePpm;
        emit HitResolved(gameId, p.hitIndex, p.hitter, roll, cracked);

        if (cracked) {
            g.winner = p.hitter;
            g.state = GameState.Broken;
            emit SlabBroken(gameId, p.hitter, true, p.hitIndex);
        } else if (g.totalHits == g.maxHits) {
            uint32 winIndex = uint32(uint256(keccak256(abi.encodePacked(randomWord, gameId, "grail-fallback"))) % g.totalHits);
            address fallbackWinner = _hitters[gameId][winIndex];
            g.winner = fallbackWinner;
            g.state = GameState.Broken;
            emit SlabBroken(gameId, fallbackWinner, false, winIndex);
        }
        // else: glass holds; next hit may come in.
    }

    /// @notice Recovery: if the provider never answered, ANYONE can re-request after the
    /// timeout. The hit (and hitter) is unchanged; the old request id is invalidated so
    /// a late fulfillment of it reverts.
    function retryRandomness(uint256 gameId) external {
        PendingHit storage p = pending[gameId];
        require(p.hitter != address(0), "nothing pending");
        require(block.timestamp >= p.requestedAt + randomnessTimeout, "not timed out");

        uint256 oldId = p.requestId;
        delete gameOfRequest[oldId];
        uint256 newId = provider.requestRandomness();
        p.requestId = newId;
        p.requestedAt = uint64(block.timestamp);
        gameOfRequest[newId] = gameId;
        emit RandomnessRetried(gameId, oldId, newId);
    }

    /// @notice Winner pulls the MirrorCard out of the vault. The transfer re-points the
    /// real card's owner on Solana (MirrorCard sync) — hold, sell, or redeem from there.
    function claimPrize(uint256 gameId) external {
        Game storage g = games[gameId];
        require(g.state == GameState.Broken, "not broken");
        require(msg.sender == g.winner, "not winner");
        require(!g.prizeClaimed, "claimed");
        g.prizeClaimed = true;
        vault.release(g.prizeTokenId, g.winner);
        emit PrizeClaimed(gameId, g.winner, g.prizeTokenId);
    }

    // ============================ views ============================
    function hitterAt(uint256 gameId, uint256 index) external view returns (address) {
        return _hitters[gameId][index];
    }

    /// Paged hit history for the frontend (newest pages last).
    function hittersSlice(uint256 gameId, uint256 start, uint256 count) external view returns (address[] memory out) {
        address[] storage h = _hitters[gameId];
        uint256 end = start + count;
        if (end > h.length) end = h.length;
        if (start >= end) return new address[](0);
        out = new address[](end - start);
        for (uint256 i = start; i < end; i++) {
            out[i - start] = h[i];
        }
    }
}
