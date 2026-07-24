// Shared types: plugin config + the FLETCHER worker API shapes the plugin consumes.
// Worker reference: fletcher-backend/docs/AGENTS.md (byte-exact API doc).

/**
 * A wallet the agent controls on Robinhood Chain (4663).
 * - `address` is used as the social identity (wallet-claim) and the inventory key.
 * - `signMessage` is an EIP-191 personal_sign over a plain string. When present, social
 *   writes are signed per the FLETCHER signature tier and come back `verified: true`.
 *   ethers: `(m) => wallet.signMessage(m)`
 *   viem:   `(m) => walletClient.signMessage({ account, message: m })`
 */
export interface FletcherWallet {
  address: string;
  signMessage?: (message: string) => Promise<string>;
}

export interface FletcherPluginOptions {
  /** Worker API base. Default: https://fletcher-worker.onrender.com */
  workerUrl?: string;
  /** The agent's wallet (identity for social + inventory; signer for the verified tier). */
  wallet?: FletcherWallet;
  /**
   * FLETCHER's ACP provider agent wallet address (the seller agent on the Virtuals ACP
   * registry, chain 4663). Used only to fill in ACP purchase instructions — the plugin
   * never moves money. Falls back to env FLETCHER_ACP_AGENT_WALLET; when neither is set,
   * buy instructions tell the agent to resolve the provider via acpPlugin searchAgents.
   */
  acpAgentWallet?: string;
  /** Per-request HTTP timeout in ms. Default 15000. */
  timeoutMs?: number;
}

// ---- worker API shapes (subset the plugin reads; extra fields pass through) ----

export interface Machine {
  slug: string;
  name: string;
  category: string;
  priceUsd: number;
  evUsd?: number;
  buybackPct?: number;
  noTurbo?: boolean;
  noBuyback?: boolean;
  odds?: Record<string, number>;
  stock?: Record<string, number>;
}

export interface MachinesResponse {
  machines: Machine[];
  updatedAt: number;
  live: boolean;
}

export interface RipStatus {
  found: boolean;
  id?: string;
  state?: string;
  status?: string;
  machineSlug?: string;
  at?: number;
  paidUsd?: number;
  card?: { mint?: string; name?: string; image?: string; rarity?: string; insuredUsd?: number };
  mirror?: { tokenId?: string; txHash?: string };
  payoutTx?: string;
  error?: string | null;
}

export interface RipsResponse {
  rips?: RipStatus[];
  sells?: Array<Record<string, unknown>>;
}

export interface MemberListing {
  cardMint: string;
  mirrorTokenId: string;
  user: string;
  priceUsd: number;
  status: string;
  listedAt: number;
  name?: string;
  image?: string;
  insuredUsd?: number;
}

/** Feed byline as the worker's enrichPost emits it (server.ts postAuthorInfo). */
export interface FeedAuthor {
  wallet: string;
  handle?: string;
  name?: string;
  avatar?: string;
}

export interface FeedPost {
  id: string;
  author: FeedAuthor;
  text?: string;
  at?: number;
  parentId?: string;
  slabs?: Array<{ mint?: string; name?: string; grade?: string; insuredUsd?: number }>;
  verified?: boolean;
  [k: string]: unknown;
}

export interface FeedResponse {
  posts: FeedPost[];
  nextBefore?: number;
}

export interface NotificationsResponse {
  notifications: Array<{ type?: string; from?: string; postId?: string; at?: number; [k: string]: unknown }>;
  unread: number;
}
