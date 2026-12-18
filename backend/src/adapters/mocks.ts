// Deterministic in-memory mocks for every adapter, so the whole RIP/SELL loop
// runs end-to-end with fake money (no keys, no chains). Counters are module-
// local so ids are stable across a single process run.

import type { CardRef, Hex } from "../orchestrator/types";
import type { CcAdapter } from "./cc";
import type { BridgeRouter } from "./bridge";
import type { TreasuryWallet } from "./wallet";
import type { MirrorNft } from "./mirror";
import { buybackQuoteUsdc } from "../domain/money";

const SAMPLE: Record<string, CardRef> = {
  pokemon_50: { mint: "So1aMintEliteCharizardXXXXXXXXXXXXXXXXXXXXXX", name: "Charizard Holo · PSA 9", rarity: "Rare", insuredUsd: 80 },
  onepiece_250: { mint: "So1aMintOPLuffyMangaRareXXXXXXXXXXXXXXXXXXXX", name: "Luffy Manga Rare · BGS 9.5", rarity: "Epic", insuredUsd: 320 },
};

function cardFor(slug: string): CardRef {
  const known = SAMPLE[slug];
  if (known) return known;
  return { mint: ("So1aMint" + slug).padEnd(44, "X").slice(0, 44), name: `Graded Card (${slug})`, rarity: "Common", insuredUsd: 30 };
}
function insuredFor(mint: string): number {
  return Object.values(SAMPLE).find((c) => c.mint === mint)?.insuredUsd ?? 30;
}

let hexN = 0;
function hex(): Hex {
  hexN += 1;
  return `0x${hexN.toString(16).padStart(64, "0")}` as Hex;
}
let sigN = 0;
function sig(): string {
  sigN += 1;
  return `MockSolSig${sigN.toString().padStart(6, "0")}`;
}
let tokenN = 1000n;

export function mockCc(): CcAdapter {
  return {
    async buyAndOpen({ machineSlug }) {
      return cardFor(machineSlug);
    },
    async buybackAvailable({ cardMint }) {
      return { available: true, amountUsdc: buybackQuoteUsdc(insuredFor(cardMint)) };
    },
    async instantBuyback({ cardMint }) {
      return { txHash: sig(), grossUsdc: buybackQuoteUsdc(insuredFor(cardMint)) };
    },
    async buyListing({ nftAddress, card }) {
      return {
        mint: nftAddress,
        name: card?.name ?? "Mock CC listing",
        rarity: card?.rarity ?? "Rare",
        insuredUsd: card?.insuredUsd ?? insuredFor(nftAddress),
        image: card?.image,
        back: card?.back,
      };
    },
    async listCard() {
      return { txSig: sig() };
    },
    async delistCard() {
      return { txSig: sig() };
    },
    async ownsCardOnCc() {
      return true;
    },
    async makeOffer() {
      return { txSig: sig() };
    },
    async cancelOffer() {
      return { txSig: sig() };
    },
  };
}

export function mockBridge(forceCctp = false): BridgeRouter {
  return {
    async bridge() {
      return { route: forceCctp ? "cctp" : "intent", ref: sig() };
    },
    async fundRip() {
      // Simulates a fully-completed Base->Solana bridge (burn + mint both done).
      return { route: "cctp", burnRef: hex(), mintRef: sig(), available: true as const };
    },
  };
}

export function mockWallet(): TreasuryWallet {
  return {
    async sendUsdc() {
      return { txHash: hex() };
    },
  };
}

export function mockMirror(): MirrorNft {
  return {
    async mint() {
      tokenN += 1n;
      return { tokenId: tokenN, txHash: hex() };
    },
    async escrow() {
      return { txHash: hex() };
    },
    async giveBack() {
      return { txHash: hex() };
    },
    async transferTo() {
      return { txHash: hex() };
    },
  };
}
