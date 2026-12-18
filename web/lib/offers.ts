import type { Card } from "./types";

// Incoming offers/bids on the user's cards.
export interface CardOffer {
  id: string;
  bidder: string;
  amountUsd: number;
  secs: number; // seconds since the bid landed
}

// REAL offers only. The old deterministic mock here fabricated 1-3 bids on ~45% of cards —
// which ALSO made those cards default to "Listed" in the inventory (a lie a real user hit).
// Until real offer reads (CC standing offers / Robinhood Marketplace events) are wired: empty.
export function offersForCard(_card: Card): CardOffer[] {
  return [];
}

export interface InboxEntry {
  card: Card;
  offer: CardOffer;
}

/// All standing offers across a set of cards, most-recent first.
export function inboxOffers(cards: Card[]): InboxEntry[] {
  const all: InboxEntry[] = [];
  for (const card of cards) {
    for (const offer of offersForCard(card)) all.push({ card, offer });
  }
  return all.sort((a, b) => a.offer.secs - b.offer.secs);
}
