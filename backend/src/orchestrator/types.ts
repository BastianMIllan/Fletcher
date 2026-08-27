// Orchestrator domain types — pure, runner-agnostic.
//
// DESIGN RULE (non-negotiable, 2026-06-09): NO FLOAT. The RIP saga BRIDGES the
// user's own USDC per-rip — it does NOT front from a Solana pot. Flow: user pays
// on Base -> we SWEEP that exact USDC to treasury -> BRIDGE it Base->Solana (CCTP
// V2) -> buy the CC pack with the arrived dollars -> mint mirror. The treasury
// only holds the user's money in transit (~seconds); it never parks capital.
// (See `fund_rip` state below. The owner has zero float capital — it is bridge.)
//
// The whole user flow is two sagas (RIP, SELL). Each is a pure reducer:
//   (state, ctx, event) -> { state, ctx, commands }
// The runner persists {state, ctx} after every transition, then executes the
// commands with retries + idempotency (sagaId + command.kind is the key).

export type Usdc = bigint; // atomic units, 6 decimals
export type Hex = `0x${string}`; // Base / EVM address or tx hash
export type Base58 = string; // Solana address / signature
export type Chain = "base" | "solana";
export type BridgeRoute = "intent" | "cctp";

// ----------------------------- RIP saga -----------------------------
// User pays on Base -> we sweep + BRIDGE that exact USDC to Solana -> buy the
// pack with it -> mint mirror. NO float: the money is the user's, in transit.

export type RipState =
  | "await_deposit" // waiting for the user's USDC on the Base intake
  | "awaiting_open" // GIFT: deposit confirmed, but parked until the recipient opens it (no rip yet)
  | "fund_rip" // sweep the deposit + bridge it Base->Solana (CCTP V2); ~seconds
  | "gacha_purchasing" // CC generatePack -> submit -> openPack, paid with the bridged USDC
  | "gacha_revealed" // card known, custodied by our Solana vault
  | "minting_mirror" // mint the ERC-721 to the user on Base
  | "crediting_user" // turbo auto-sold a Common -> bridge the buyback back + pay the user on Base
  | "completed"
  | "auto_sold" // terminal-OK: a Common was auto-sold and the cash credited to the user
  // failure / compensation
  | "refunding" // refund USDC to the user on Base (only reachable BEFORE the sweep)
  | "refunding_swept" // buy failed AFTER funding: bridge the swept USDC back Solana->Base + refund
  | "refunded"
  | "manual_review"; // human needed (funds bridged/mid-flight, or card held)

export type CardRef = {
  mint: Base58; // Solana mint of the real card NFT we now hold
  name: string;
  rarity: string;
  insuredUsd: number;
  image?: string; // front art
  back?: string; // back art (CC convention: asset files[1])
  // EXPLICIT grading data from the asset's metadata attributes ("Grading Company" /
  // "The Grade" / "GradeNum"). The on-chain Metaplex name is capped at 32 bytes and
  // routinely truncates the grade away ("…Sword & Sh"), so the reveal/inventory must
  // never depend on parsing it back out of `name`.
  gradeCompany?: string; // "PSA" | "CGC" | "BGS" | …
  grade?: string; // "EX-MT 6", "GEM MT 10" — the company's full label
  gradeNum?: string; // "6", "9.5"
  // Set when CC's turbo mode auto-sold a Common win for USDC: there is NO card to
  // custody/mirror; the buyback (in dollars) is owed to the user and credited on Base.
  // `autoSold` is the authoritative flag (always true on a turbo buyback, even if the amount
  // is somehow 0) — the saga keys mirror-vs-credit off THIS, never off the dollar amount, so a
  // malformed/zero buyback can never mint a mirror of a card we don't hold.
  autoSold?: boolean;
  autoSoldUsd?: number;
};

// A specific CC marketplace listing to buy (instead of ripping a random pack). When a
// RipContext carries one, the purchase step buys THIS card via the CC marketplace API; the
// rest of the pipeline (deposit→bridge→mirror→refund) is identical to a rip.
export type ListingBuy = {
  nftAddress: Base58;
  priceUsd: number; // listing ask in USDC dollars (CC docs price unit)
  currency?: string; // "USDC"
  tokenStandard?: string; // "Pnft" (graded slabs) | "Nft" | "Cnft" | "Core"
  sellerWallet?: Base58;
  card?: { name?: string; rarity?: string; image?: string; back?: string; insuredUsd?: number };
};

export type RipContext = {
  id: string; // saga id == idempotency root
  user: { base: Hex }; // mirror recipient
  machineSlug: string;
  pricePaidUsdc: Usdc; // what the user paid on Base (CC base + $5 + network)
  gachaCostUsdc: Usdc; // what the CC pack costs — the amount we bridge to Solana
  vaultRecipient: Base58; // our Solana vault (CC altRecipient)
  listing?: ListingBuy; // set => buy this specific marketplace card instead of a random pack
  turbo?: boolean; // user's per-rip choice: turbo auto-sells a Common win for cash (lets a
  // low-on-commons machine still fulfill). Off = real card only (refused if commons depleted).
  startedAt?: number; // epoch ms the rip was started (activity-feed timestamps)
  via?: string; // rip source — "x" for a tweet-rip via the X bot; unset for a browser rip
  // GIFT: set => the deposit parks at `awaiting_open` instead of auto-ripping. The card is
  // determined only when REDEEM fires; `user.base` becomes the recipient then (so the mirror +
  // inventory go to them). ALWAYS non-turbo — a gift yields a card, never the turbo cash-out.
  gift?: boolean;
  // The original buyer (set at create). Every REFUND goes here, never to `user.base` — so a
  // post-redeem failure can't hand the recipient the buyer's money. Unset on a normal rip.
  giftPayer?: Hex;
  referrer?: Hex; // referral gacha creator — owed 1% of the pack price on completion
  referralFeeUsdc?: bigint; // that 1%, funded by the buyer's +1% deposit
  referralPaid?: { txHash: Hex }; // set once the 1% has been wired (idempotency latch)
  // $FLETCHER LANE: set => the user pays in $FLETCHER into the FletcherIntake instead of USDG.
  // pricePaidUsdc/gachaCostUsdc stay USD-denominated (6dp) — they size the sweep-fee math and
  // the USDG bridge leg the treasury fronts. fletcherAmountWei (18dp) is what the user actually
  // deposits and the EXACT amount every refund on this lane returns (in-kind, never USDG).
  payLane?: "fletcher";
  fletcherAmountWei?: bigint; // quoted token deposit, 18-dec wei
  fletcherQuoteId?: string; // the server quote this saga was bound to (audit trail)
  deposit?: { txHash: Hex };
  funded?: boolean; // latch: the user's USDC has been swept + bridged + minted on Solana
  bridge?: { burnRef: string; mintRef: string }; // Base burn tx + Solana mint sig
  card?: CardRef;
  mirror?: { tokenId: bigint; txHash: Hex };
  refund?: { txHash: Hex };
  error?: string;
};

export type RipEvent =
  | { type: "DEPOSIT_CONFIRMED"; txHash: Hex }
  | { type: "RIP_FUNDED"; burnRef: string; mintRef: string } // swept + bridged: USDC now on Solana
  | { type: "GACHA_REVEALED"; card: CardRef }
  | { type: "MIRROR_MINTED"; tokenId: bigint; txHash: Hex }
  | { type: "USER_CREDITED"; txHash: Hex } // turbo buyback bridged + paid to the user
  | { type: "REFUND_CONFIRMED"; txHash: Hex }
  | { type: "RETRY_MINT" } // operator/auto-heal: re-attempt the mirror mint from manual_review
  | { type: "AUTO_REFUND" } // auto-heal: a funded rip with no card -> bridge-back + refund the user
  | { type: "RETRY_FUND" } // auto-heal: fund-stage manual_review (bridge failed pre/post-sweep) -> re-drive FUND_RIP; the executor's sweep leg is idempotent
  | { type: "INTAKE_REFUNDED"; txHash: Hex } // operator: fund-stage manual_review whose deposit never left Intake — refunded on-chain, this records it
  | { type: "REDEEM"; recipient: Hex } // GIFT: recipient opens it -> rip now, mirror mints to them
  | { type: "GIFT_RECLAIM" } // GIFT: unopened gift reclaimed (expiry) -> refund the payer
  | { type: "STEP_FAILED"; step: RipState; reason: string; permanent: boolean };

// ----------------------------- SELL saga -----------------------------
// User taps instant-sell -> we lock the mirror -> we sell the REAL card back to
// Collector Crypt (CC's instant buyback) -> CC pays us USDC on Solana -> we
// bridge THOSE proceeds to Base (backend, invisible) and pay the user.
//
// We never front USDC from a float: the money the user receives is the money CC
// paid for the card. (Secondary-market sales are likewise buyer-funded — the
// vault's settle_cc_sale routes the buyer's proceeds to the seller via CCTP.)

export type SellState =
  | "escrowing_mirror" // lock the user's Base mirror so it can't move while we sell
  | "buying_back" // CC instant-buyback of the real card; CC pays USDC on Solana
  | "paying_user" // bridge CC's proceeds Solana->Base + pay the user (no float)
  | "completed"
  // failure / compensation
  | "returning_mirror" // CC declined BEFORE any sale -> hand the NFT back, no charge
  | "aborted"
  | "manual_review";

export type SellContext = {
  id: string;
  user: { base: Hex };
  mirrorTokenId: bigint;
  cardMint: Base58; // the real card we hold; CC buys it back
  quoteUsdc: Usdc; // payout to the user (<= CC's buyback proceeds)
  cardName?: string; // for the activity feed (what was sold)
  startedAt?: number; // epoch ms the sell started (activity-feed timestamps)
  escrow?: { txHash: Hex };
  proceeds?: { sig: Base58; grossUsdc: Usdc }; // what CC paid us for the card
  payout?: { txHash: Hex };
  returned?: { txHash: Hex };
  error?: string;
};

export type SellEvent =
  | { type: "MIRROR_ESCROWED"; txHash: Hex }
  | { type: "BUYBACK_DONE"; grossUsdc: Usdc; sig: Base58 }
  | { type: "PAYOUT_CONFIRMED"; txHash: Hex }
  | { type: "MIRROR_RETURNED"; txHash: Hex }
  | { type: "STEP_FAILED"; step: SellState; reason: string; permanent: boolean }
  | { type: "RETRY_PAYOUT" } // operator re-drive of a payout-stuck sell (proceeds held, user unpaid)
  | { type: "RETRY_BUYBACK" }; // operator re-drive of a buyback-stuck sell (mirror escrowed, CC buyback failed, unpaid)

// ----------------------------- Commands -----------------------------
// ---------------------------------------------------------------------------
// OFFER saga — a user bids below ask on a CC-listed card. Their USDC deposits on Base,
// bridges, and backs an on-chain CC escrow offer placed by the treasury. The offer stays
// OPEN until the seller accepts (card lands in our custody -> mint the mirror) or the user
// cancels (escrow released -> bridged back -> refunded). No float at any point.
// ---------------------------------------------------------------------------

export type OfferState =
  | "await_deposit"
  | "funding"
  | "placing"
  | "open"
  | "minting_mirror"
  | "completed"
  | "cancelling"
  | "refunding"
  | "cancelled"
  | "manual_review";

export type OfferContext = {
  id: string;
  user: { base: Hex };
  cardMint: Base58; // the card being bid on
  ccCardId: string; // CC's internal card id (make-offer requires it)
  priceUsd: number; // the bid, in dollars (CC's API unit)
  offerUsdc: Usdc; // what the user deposits (bid + bridge buffer), 6-dec base units
  sellerWallet?: Base58;
  card?: { name?: string; image?: string; back?: string; insuredUsd?: number };
  startedAt?: number;
  deposit?: { txHash: Hex };
  bridge?: { burnRef: string; mintRef: string };
  placedSig?: string;
  mirror?: { tokenId: bigint; txHash: Hex };
  refund?: { txHash: Hex };
  error?: string;
};

export type OfferEvent =
  | { type: "DEPOSIT_CONFIRMED"; txHash: Hex }
  | { type: "OFFER_FUNDED"; burnRef: string; mintRef: string }
  | { type: "OFFER_PLACED"; txSig: string }
  | { type: "OFFER_FILLED" } // crank: the card arrived in our custody
  | { type: "CANCEL_REQUESTED" } // signed user action
  | { type: "OFFER_CANCELLED"; txSig: string } // CC escrow released to our wallet
  | { type: "USER_CREDITED"; txHash: Hex }
  | { type: "MIRROR_MINTED"; tokenId: bigint; txHash: Hex }
  | { type: "STEP_FAILED"; step: string; reason: string; permanent: boolean };

// ---------------------------------------------------------------------------
// MEMBER-BUY saga — a buyer purchases a MEMBER's resale listing. Settles entirely on Base:
// the real card never moves (stays in custody; its CC listing is cancelled), the MIRROR
// transfers seller -> buyer, and the seller is paid directly from the buyer's deposit.
// No bridge, no CC purchase, no fees. Order is safety-critical: cancel CC listing FIRST
// (kills external double-sell; failure aborts cleanly), then transfer, then pay.
// ---------------------------------------------------------------------------

export type MemberBuyState =
  | "await_deposit"
  | "cancelling_cc"
  | "transferring"
  | "paying_seller"
  | "completed"
  | "refunding"
  | "refunded"
  | "manual_review";

export type MemberBuyContext = {
  id: string;
  buyer: { base: Hex };
  seller: { base: Hex };
  cardMint: Base58;
  mirrorTokenId: bigint;
  priceUsdc: Usdc; // the ask = the deposit = the seller payout (6-dec base units)
  card?: { name?: string; image?: string };
  startedAt?: number;
  deposit?: { txHash: Hex };
  ccCancelSig?: string;
  transfer?: { txHash: Hex };
  payout?: { txHash: Hex };
  refund?: { txHash: Hex };
  error?: string;
};

export type MemberBuyEvent =
  | { type: "DEPOSIT_CONFIRMED"; txHash: Hex }
  | { type: "CC_LISTING_CANCELLED"; txSig: string }
  | { type: "MIRROR_TRANSFERRED"; txHash: Hex }
  | { type: "SELLER_PAID"; txHash: Hex }
  | { type: "BUYER_REFUNDED"; txHash: Hex }
  | { type: "STEP_FAILED"; step: string; reason: string; permanent: boolean };

// Side-effects the runner performs. Each is idempotent on (sagaId, kind).

export type Command =
  | { kind: "WATCH_DEPOSIT"; sagaId: string }
  | { kind: "FUND_RIP"; sagaId: string; amount: Usdc } // sweep the deposit + bridge it Base->Solana
  | { kind: "BUY_GACHA"; sagaId: string; machineSlug: string; vaultRecipient: Base58; turbo?: boolean }
  | { kind: "BUY_LISTING"; sagaId: string; listing: ListingBuy } // buy a specific CC marketplace card
  | { kind: "MINT_MIRROR"; sagaId: string; to: Hex; card: CardRef }
  | { kind: "CREDIT_USER"; sagaId: string; to: Hex; amount: Usdc } // bridge turbo buyback Solana->Base + pay user
  | { kind: "REFUND_USER"; sagaId: string; to: Hex; amount: Usdc } // pre-sweep refund (intake.refund / Base sendUsdc)
  // post-funding refund: the buy failed after the USDC was bridged to Solana — bridge that
  // exact amount BACK Solana->Base, then refund the user their full payment (no float).
  | { kind: "RESOLVE_BUY_FAILURE"; sagaId: string; to: Hex; bridgeAmount: Usdc; refundAmount: Usdc }
  | { kind: "ESCROW_MIRROR"; sagaId: string; tokenId: bigint }
  | { kind: "BUYBACK_CC"; sagaId: string; cardMint: Base58 }
  | { kind: "PAY_USER"; sagaId: string; to: Hex; amount: Usdc }
  | { kind: "RETURN_MIRROR"; sagaId: string; tokenId: bigint; to: Hex; cardMint?: Base58 } // cardMint: custody re-check before returning
  | { kind: "FUND_OFFER"; sagaId: string; amount: Usdc } // sweep deposit + bridge Base->Solana (offer saga)
  | { kind: "PLACE_OFFER"; sagaId: string; cardMint: Base58; ccCardId: string; priceUsd: number; sellerWallet?: Base58 }
  | { kind: "CANCEL_CC_OFFER"; sagaId: string; cardMint: Base58 }
  | { kind: "CANCEL_CC_LISTING"; sagaId: string; cardMint: Base58 } // member-buy: pull the card off CC first
  | { kind: "TRANSFER_MIRROR"; sagaId: string; tokenId: bigint; to: Hex } // member-buy: mirror seller -> buyer
  | { kind: "PAY_SELLER"; sagaId: string; to: Hex; amount: Usdc } // member-buy: Base-only payout from the deposit
  | { kind: "REFUND_BUYER"; sagaId: string; to: Hex; amount: Usdc } // member-buy: Base-only refund
  | { kind: "ALERT_MANUAL"; sagaId: string; reason: string };

// Background treasury ops — run OUTSIDE the user sagas, on their own schedule,
// to keep the per-chain floats topped up. Never block a user.
export type TreasuryCommand =
  | { kind: "BRIDGE_USDC"; from: Chain; to: Chain; amount: Usdc; idemKey: string }
  | { kind: "SELL_CARD"; cardMint: Base58; idemKey: string };

export type Transition<S, C> = { state: S; ctx: C; commands: Command[] };
