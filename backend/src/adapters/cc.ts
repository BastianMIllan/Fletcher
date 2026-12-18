// Collector Crypt adapter — the only place that talks to CC.
// Real impl drives generatePack -> submitTransaction -> openPack with an
// x-api-key and routes the pulled NFT to our vault via altRecipient.

import type { CardRef } from "../orchestrator/types";

export interface CcAdapter {
  /** Buy + open one pack; returns the revealed card (now held by our vault). `turbo` auto-sells
   *  a Common win for cash (per the user's choice). */
  buyAndOpen(input: { machineSlug: string; altRecipient: string; idemKey: string; turbo?: boolean }): Promise<CardRef>;
  /**
   * Cheap availability probe: throws iff CC cannot sell this machine RIGHT NOW ("Machine is
   * empty"/"off" — the display stock can lie). MUST use the SAME `turbo` the buy will use, or
   * it would false-fail (turbo-off is refused on a low-on-commons machine that turbo-on accepts).
   * The rip runs this BEFORE sweeping/bridging the deposit, so a dead machine auto-refunds in
   * seconds instead of stranding funds mid-pipeline. Optional: mocks omit it.
   */
  probeAvailability?(machineSlug: string, turbo?: boolean): Promise<void>;
  /**
   * Is this card still eligible for CC's instant buyback? CC only honours a buyback
   * within 72h of the gacha win (see SOLANA/CC-FINDINGS.md). Keyless GET
   * `/api/buyback/available`. The SELL saga MUST check this BEFORE paying the user —
   * under the no-float model, paying for a card CC would reject is an unrecoverable loss.
   */
  buybackAvailable(input: { cardMint: string }): Promise<{ available: boolean; amountUsdc: bigint }>;
  /** Instant buyback of a card we hold; returns proceeds in USDC (atomic). Gated on 72h. */
  instantBuyback(input: { cardMint: string; idemKey: string }): Promise<{ txHash: string; grossUsdc: bigint }>;
  /**
   * Buy a SPECIFIC CC marketplace listing — the buy counterpart to `buyAndOpen`. Drives the
   * documented marketplace flow (https://docs.collectorcrypt.com/marketplace/api): POST
   * /marketplace/buy returns an unsigned tx, we sign with the treasury and POST
   * /marketplace/broadcast. The treasury is the buyer + custodian (like a fresh pull), so the
   * downstream mirror-mint tail is the existing RIP deposit→mint path. `card` carries the known
   * display metadata from the listing (the buyer already saw it) so we don't re-fetch it.
   */
  buyListing(input: {
    nftAddress: string;
    priceUsd: number; // listing ask in USDC dollars (CC docs: "price": 25.00)
    currency?: string; // default "USDC"
    tokenStandard?: string; // "Pnft" (graded slabs) | "Nft" | "Cnft" | "Core"
    sellerWallet?: string;
    card?: { name?: string; rarity?: string; image?: string; back?: string; insuredUsd?: number };
    idemKey: string;
  }): Promise<CardRef>;
  /**
   * List a card WE custody on CC's marketplace at the member's price (member resale).
   * POST /marketplace/list -> treasury signs -> broadcast. The cardId is resolved from
   * CC's browse endpoint by nftAddress.
   */
  listCard(input: { nftAddress: string; priceUsd: number; idemKey: string }): Promise<{ txSig: string }>;
  /** Cancel our CC marketplace listing (POST /marketplace/cancel-listing -> sign -> broadcast). */
  delistCard(input: { nftAddress: string; idemKey: string }): Promise<{ txSig: string }>;
  /** Does CC's marketplace still associate this card with OUR wallet? (Sale detection's second
   *  signal: a listing may escrow the NFT out of our wallet without a sale.) */
  ownsCardOnCc(nftAddress: string): Promise<boolean>;
  /** Place an escrow-backed offer on a CC-listed card (POST /marketplace/make-offer: a single
   *  tx deposits the FULL price into CC escrow and creates the offer; treasury signs). */
  makeOffer(input: { nftAddress: string; ccCardId: string; priceUsd: number; sellerWallet?: string; idemKey: string }): Promise<{ txSig: string }>;
  /** Cancel our standing offer; the escrowed USDC returns to our wallet (keepInEscrow=false). */
  cancelOffer(input: { nftAddress: string; idemKey: string }): Promise<{ txSig: string }>;
}
