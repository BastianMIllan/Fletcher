// Bid-watcher — surfaces real Collector Crypt offers on cards the vault holds, so the mirror
// owner can choose to accept. Keyless: CC's marketplace GET returns each card's `offers[]`.
//
// Flow this enables: watcher sees a below-ask bid on a vault-listed card -> notify the owner
// -> owner signs MirrorCard.acceptOffer(tokenId, buyer, price) on Base -> Wormhole AcceptOffer
// VAA -> vault `accept_offer_cc` settles it (already built). The watcher is the "you have an
// offer" half; the acceptance is on-chain + owner-authorized.

const CC_API = "https://api.collectorcrypt.com";

export type CcOffer = {
  id: string; // stable: nftAddress:bidder:amount
  nftAddress: string;
  cardName: string;
  bidder: string;
  amountUsdc: number; // the bid
  insuredUsd: number;
  pctOfValue: number; // bid / insured value, for ranking
};

/** Fetch all standing offers on cards owned by `ownerAddress` (our vault). */
export async function fetchOpenOffers(
  ownerAddress: string,
  opts: { fetchImpl?: typeof fetch; baseUrl?: string } = {}
): Promise<CcOffer[]> {
  const f = opts.fetchImpl ?? fetch;
  const base = opts.baseUrl ?? CC_API;
  const res = await f(`${base}/marketplace?ownerAddress=${encodeURIComponent(ownerAddress)}&step=100`);
  if (!res.ok) throw new Error(`CC marketplace ${res.status}: ${await res.text()}`);
  const j = (await res.json()) as { filterNFtCard?: Record<string, unknown>[] };
  const cards = Array.isArray(j.filterNFtCard) ? j.filterNFtCard : [];
  const out: CcOffer[] = [];
  for (const c of cards) {
    const offers = Array.isArray(c.offers) ? (c.offers as Record<string, unknown>[]) : [];
    const insured = Number(c.insuredValue ?? 0) || 0;
    for (const o of offers) {
      const bidder = String(o.buyer ?? o.bidder ?? o.wallet ?? "");
      const amount = Number(o.price ?? o.amount ?? o.offerPrice ?? 0) || 0;
      if (!bidder || amount <= 0) continue;
      out.push({
        id: `${c.nftAddress}:${bidder}:${amount}`,
        nftAddress: String(c.nftAddress ?? ""),
        cardName: String(c.itemName ?? c.name ?? ""),
        bidder,
        amountUsdc: amount,
        insuredUsd: insured,
        pctOfValue: insured > 0 ? Math.round((amount / insured) * 100) : 0,
      });
    }
  }
  // best offers first
  return out.sort((a, b) => b.amountUsdc - a.amountUsdc);
}

/** Polls CC for offers on the vault's cards, dedupes, and fires `onNew` once per new bid. */
export class OfferWatcher {
  private seen = new Set<string>();
  private latest: CcOffer[] = [];
  private timer?: ReturnType<typeof setInterval>;
  constructor(
    private cfg: {
      ownerAddress: string;
      onNew?: (o: CcOffer) => void;
      intervalMs?: number;
      fetchImpl?: typeof fetch;
      log?: (m: string) => void;
    }
  ) {}

  /** The most recent snapshot of offers (served to the frontend Offers inbox). */
  current(): CcOffer[] {
    return this.latest;
  }

  async poll(): Promise<CcOffer[]> {
    const offers = await fetchOpenOffers(this.cfg.ownerAddress, { fetchImpl: this.cfg.fetchImpl });
    this.latest = offers;
    for (const o of offers) {
      if (!this.seen.has(o.id)) {
        this.seen.add(o.id);
        this.cfg.onNew?.(o);
      }
    }
    return offers;
  }

  start(): void {
    const ms = this.cfg.intervalMs ?? 30_000;
    const tick = () => void this.poll().catch((e) => this.cfg.log?.(`offer poll error: ${String(e)}`));
    tick();
    this.timer = setInterval(tick, ms);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
