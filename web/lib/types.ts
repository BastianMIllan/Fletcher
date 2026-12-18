// Types mirror Collector Crypt's Gacha API (gacha.collectorcrypt.com/api/machines).
// CC uses 4 tiers: common / uncommon / rare / epic. We resell each machine at CC's
// base price with no markup (the feeUsd fields stay for layout but are always 0).

export type Rarity = "Common" | "Uncommon" | "Rare" | "Epic";
export type GradeCompany = "PSA" | "CGC" | "BGS";

export const RARITIES: Rarity[] = ["Common", "Uncommon", "Rare", "Epic"];

export interface Card {
  mint: string;
  name: string;
  set: string;
  year: string;
  num?: string;
  gradeCompany?: GradeCompany; // undefined when the grade can't be determined — never fabricated
  gradeNum: number;
  grade: string;
  valueUsd: number;
  rarity: Rarity;
  category: string;
  grad: string;
  glyph: string;
  // present on REAL CC pulls (mock cards leave these undefined)
  image?: string; // front art (CC CDN)
  back?: string; // back art
  cert?: string; // grading cert / ID
  // CC instant-buyback eligibility (see CC-FINDINGS.md): the buyback only applies
  // to cards WON from a pack, and only within 72h of the rip. Set when a card enters
  // the collection — `viaRip` true for pulls, false for marketplace buys.
  viaRip?: boolean;
  acquiredAt?: number; // epoch ms the card entered the collection
  buybackPct?: number; // CC machine's instantBuyback % at rip time (e.g. 85 / 90)
  // Turbo auto-sell: the card was instantly sold back to CC for this many USDC (credited to
  // the user on Robinhood Chain). Set => the reveal shows the cash-out, and the card is NOT kept in vault.
  autoSoldUsd?: number;
  // The Robinhood mirror NFT's tokenId (ERC-721 on MirrorCard) — what the user actually holds.
  mirrorTokenId?: string;
}

export interface MachineOdds {
  rarity: Rarity;
  pct: number; // 0..100
}

export interface Machine {
  id: string;
  slug: string; // CC `code`, e.g. "pokemon_50"
  name: string; // CC `name`
  category: string;
  basePriceUsd: number; // CC `price`
  feeUsd: number; // flat FLETCHER markup
  priceUsd: number; // what the user pays = basePriceUsd + feeUsd
  evUsd: number; // CC `ev`
  buybackPct: number; // CC `instantBuyback` (e.g. 85); 0 when noBuyback
  // Machine-level policy flags (e.g. the vintage machine): no turbo rips, and no CC instant
  // buyback on its cards — selling is by marketplace listing only. Both are DISPLAYED so the
  // buyer knows before ripping; the UI also hides the turbo toggle and the instant-sell CTA.
  noTurbo?: boolean;
  noBuyback?: boolean;
  stock: number;
  odds: MachineOdds[];
  glyph: string;
  grad: string;
  accent: string;
}

export interface PackResult {
  memo: string;
  card: Card;
  rarity: Rarity;
  roll: string;
  points: number;
  ts: number;
}

export interface WinnerEntry {
  winner: string;
  card: Card;
  rarity: Rarity;
  ts: number;
}

export interface UserState {
  address: string;
  balanceUsdc: number;
  collection: Card[];
  pulls: PackResult[];
  points: number;
}
