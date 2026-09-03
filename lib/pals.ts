"use client";

// FLETCHPALS ownership — "which Pal ids does this wallet hold RIGHT NOW".
//
// Primary source is Blockscout's v2 REST (indexed, one filtered call per page).
// Fallback is a raw Transfer-log replay over the chain's free public RPC — the
// chain is young enough that a single full-range getLogs with the address+event
// filter is fine. Every failure degrades to [] — the shelf hides, nothing throws.

import { useCallback, useEffect, useRef, useState } from "react";
import { createPublicClient, http, parseAbiItem, type PublicClient } from "viem";
import { robinhoodChain } from "@/lib/chain";
import { passAddr, PASS_MAX_SUPPLY } from "@/lib/pass";
import { ripLiveConfig } from "@/lib/rip-live";

const BLOCKSCOUT_API = "https://robinhoodchain.blockscout.com/api/v2";

// Blockscout pages are 50 items; a wallet can hold at most all 2,222 Pals -> 45 pages.
// The cap only exists so a misbehaving next_page_params can never loop forever.
const PAGE_CAP = 50;

/** Blockscout v2: token instances held by `owner`. Throws on any unexpected shape. */
async function fetchViaBlockscout(pass: `0x${string}`, owner: `0x${string}`): Promise<number[]> {
  const ids: number[] = [];
  let params: Record<string, string> = { holder_address_hash: owner };
  for (let page = 0; page < PAGE_CAP; page++) {
    const res = await fetch(`${BLOCKSCOUT_API}/tokens/${pass}/instances?${new URLSearchParams(params)}`, {
      headers: { accept: "application/json" },
    });
    if (!res.ok) throw new Error(`blockscout ${res.status}`);
    const body = (await res.json()) as { items?: unknown; next_page_params?: unknown };
    if (!Array.isArray(body.items)) throw new Error("blockscout: items missing");
    for (const it of body.items) {
      const raw = (it as { id?: unknown }).id;
      const n = typeof raw === "string" || typeof raw === "number" ? Number(raw) : NaN;
      if (Number.isInteger(n) && n >= 1 && n <= PASS_MAX_SUPPLY) ids.push(n);
    }
    // Continuation = same endpoint + next_page_params spread into the query string.
    const next = body.next_page_params;
    if (!next || typeof next !== "object" || body.items.length === 0) break;
    params = { holder_address_hash: owner };
    for (const [k, v] of Object.entries(next as Record<string, unknown>)) {
      if (v != null) params[k] = String(v);
    }
  }
  return ids;
}

// Ownership reads go to the chain's own public node, NOT wagmi's transport, which in
// production is a metered endpoint (same rule as lib/stock-swap.ts quote reads).
// Prefer the key-gated endpoint when one is configured — the public RPC rate-limits and
// drops connections under load. Falls back to public so nothing breaks without the env.
const RPC_URL = process.env.NEXT_PUBLIC_ROBINHOOD_RPC || "https://rpc.mainnet.chain.robinhood.com";
let _palsClient: PublicClient | null = null;
function palsClient(): PublicClient {
  if (!_palsClient) {
    _palsClient = createPublicClient({ chain: robinhoodChain, transport: http(RPC_URL, { batch: true }) }) as PublicClient;
  }
  return _palsClient;
}

const BALANCE_OF_ABI = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "owner", type: "address" }], outputs: [{ type: "uint256" }] },
] as const;

const TRANSFER_EVENT = parseAbiItem(
  "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)"
);

/** Log-replay fallback: in-transfers + out-transfers, last transfer wins per id. */
async function fetchViaLogs(pass: `0x${string}`, owner: `0x${string}`): Promise<number[]> {
  const client = palsClient();
  const [inbound, outbound] = await Promise.all([
    client.getLogs({ address: pass, event: TRANSFER_EVENT, args: { to: owner }, fromBlock: 0n, toBlock: "latest" }),
    client.getLogs({ address: pass, event: TRANSFER_EVENT, args: { from: owner }, fromBlock: 0n, toBlock: "latest" }),
  ]);
  const ordered = [...inbound, ...outbound].sort((a, b) => {
    const ab = a.blockNumber ?? 0n;
    const bb = b.blockNumber ?? 0n;
    if (ab !== bb) return ab < bb ? -1 : 1;
    return Number(a.logIndex ?? 0) - Number(b.logIndex ?? 0);
  });
  const ownerLc = owner.toLowerCase();
  const held = new Set<number>();
  for (const log of ordered) {
    const id = Number(log.args.tokenId);
    if (!Number.isInteger(id)) continue;
    if ((log.args.to ?? "").toLowerCase() === ownerLc) held.add(id);
    else held.delete(id);
  }
  return [...held];
}

/** Pal ids owned by `owner`, ascending + deduped. [] pre-deploy and on total failure. */
export async function fetchOwnedPals(owner: `0x${string}`): Promise<number[]> {
  const pass = passAddr();
  if (!pass) return [];
  const asc = (xs: number[]): number[] => [...new Set(xs)].sort((a, b) => a - b);

  // BLOCKSCOUT IS CHECKED AGAINST THE CHAIN, NOT TRUSTED. Its indexer lags a fresh contract by
  // minutes, and while it lags it answers 200 with a SHORT list — three Pals minted, one
  // returned. A try/catch cannot see that: nothing threw. So balanceOf(owner) comes straight
  // from the chain and is treated as the truth; the indexed list is used only when its length
  // agrees. Any disagreement falls through to the log replay, which reads the same events the
  // indexer is still digesting.
  let expected = null;
  try {
    expected = Number(
      (await palsClient().readContract({ address: pass, abi: BALANCE_OF_ABI, functionName: "balanceOf", args: [owner] })) as bigint,
    );
  } catch {
    expected = null; // RPC down: believe whichever source answers
  }
  if (expected === 0) return [];

  try {
    const ids = asc(await fetchViaBlockscout(pass, owner));
    if (expected === null || ids.length === expected) return ids;
  } catch {
    /* indexer unreachable — the replay below is the fallback */
  }
  try {
    return asc(await fetchViaLogs(pass, owner));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// REVEAL-ON-MINT ART. The worker serves each Pal's TRUE art the moment its id exists on-chain
// (GET /pals/art — gated by live totalSupply so unminted ids stay sealed). This is what the
// mint cinematic reveals and what inventory tiles show from day one.

export type MintedArt = { image: string; rarity: string; tickets: number; type: string };

/** True art for ALREADY-MINTED ids, straight from the worker's gate. Empty map when the
 *  service isn't armed / reachable — callers fall back to the sealed asset. */
/** The worker answers at most 60 ids per call (its own abuse cap). Ask in 60-id BATCHES —
 *  a single truncated request silently dropped every id past the 60th, and because the id
 *  list is ASCENDING that meant a holder's OLDEST 60 Pals rendered while every newer one sat
 *  on "Unsealing…" forever. Reported by a 60+ Pal holder whose day-old mints were the ones
 *  missing. One bad batch no longer costs the others their art. */
const PALS_ART_BATCH = 60;

export async function fetchMintedArt(ids: number[]): Promise<Map<number, MintedArt>> {
  const out = new Map<number, MintedArt>();
  const cfg = ripLiveConfig();
  if (!cfg || ids.length === 0) return out;
  const batches: number[][] = [];
  for (let i = 0; i < ids.length; i += PALS_ART_BATCH) batches.push(ids.slice(i, i + PALS_ART_BATCH));
  const results = await Promise.all(
    batches.map(async (batch) => {
      try {
        const res = await fetch(`${cfg.workerUrl}/pals/art?ids=${batch.join(",")}`, {
          headers: { accept: "application/json" },
        });
        if (!res.ok) return null;
        return (await res.json()) as { arts?: Record<string, MintedArt> };
      } catch {
        return null; // worker unreachable for THIS batch — the others still render
      }
    }),
  );
  for (const j of results) {
    for (const [k, v] of Object.entries(j?.arts ?? {})) {
      if (v && typeof v.image === "string") out.set(Number(k), { ...v, image: ipfsHttp(v.image) });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// REVEAL-AWARE ART. Pre-sellout every token's metadata is the "Unrevealed" placeholder, so
// tiles show the local SEAL asset. The moment the collection reveals (real metadata behind
// tokenURI), tiles upgrade to each token's true art automatically — no code change, no deploy.

const GATEWAY = "https://gateway.pinata.cloud/ipfs/";
const ipfsHttp = (u: string): string => (u.startsWith("ipfs://") ? GATEWAY + u.slice(7) : u);

const TOKEN_URI_ABI = [
  {
    type: "function",
    name: "tokenURI",
    stateMutability: "view",
    inputs: [{ name: "tokenId", type: "uint256" }],
    outputs: [{ type: "string" }],
  },
] as const;

let _revealCache: { base: string | null; at: number } | null = null;

/** The live metadata base URI once revealed, null while the placeholder is being served.
 *  Probed via tokenURI(1) + its metadata's Status attribute; cached for 5 minutes. */
export async function revealedBase(): Promise<string | null> {
  const pass = passAddr();
  if (!pass) return null;
  // Cache the ANSWER for 5 minutes but a FAILURE for 15 seconds. A single gateway hiccup used
  // to pin every tile to the seal for the next five minutes, long after the metadata was
  // reachable again — the failure mode looked exactly like "the collection is still sealed".
  const ttl = _revealCache?.base ? 300_000 : 15_000;
  if (_revealCache && Date.now() - _revealCache.at < ttl) return _revealCache.base;
  let base: string | null = null;
  try {
    const uri = (await palsClient().readContract({
      address: pass,
      abi: TOKEN_URI_ABI,
      functionName: "tokenURI",
      args: [1n],
    })) as string;
    const meta = (await (await fetch(ipfsHttp(uri))).json()) as {
      image?: unknown;
      attributes?: { trait_type?: unknown; value?: unknown }[];
    };
    const unrevealed =
      Array.isArray(meta?.attributes) &&
      meta.attributes.some((a) => a?.trait_type === "Status" && a?.value === "Unrevealed");
    if (!unrevealed && typeof meta?.image === "string" && uri.endsWith("1")) base = uri.slice(0, -1);
  } catch {
    base = null; // gateway hiccup reads as "still sealed" — tiles just keep the seal
  }
  _revealCache = { base, at: Date.now() };
  return base;
}

/** One token's public metadata, reduced to what a tile renders. */
export type RevealedArt = { image: string; rarity?: string; tickets?: number; type?: string };

/** id -> art + traits for revealed tokens; EMPTY while the collection is still sealed.
 *
 *  Reads the SAME attributes the worker's gate returns, because the metadata JSON is already
 *  being downloaded here — pulling only `image` out of it and dropping Rarity / Type / Giveaway
 *  Tickets is what left tiles captioned "1-3 giveaway tickets - art unsealing" underneath art
 *  that had already loaded. Traits are optional: a collection whose metadata omits them still
 *  renders its art, just without the badge. */
export async function fetchRevealedArt(ids: number[]): Promise<Map<number, RevealedArt>> {
  const out = new Map<number, RevealedArt>();
  const base = await revealedBase();
  if (!base) return out;
  const trait = (attrs: { trait_type?: unknown; value?: unknown }[] | undefined, name: string): unknown =>
    (Array.isArray(attrs) ? attrs.find((a) => a?.trait_type === name) : undefined)?.value;
  // chunked so a 50-Pal whale doesn't fire 50 simultaneous gateway hits
  for (let i = 0; i < ids.length; i += 10) {
    await Promise.all(
      ids.slice(i, i + 10).map(async (id) => {
        try {
          const meta = (await (await fetch(ipfsHttp(base + id))).json()) as {
            image?: unknown;
            attributes?: { trait_type?: unknown; value?: unknown }[];
          };
          if (typeof meta?.image !== "string") return;
          const rarity = trait(meta.attributes, "Rarity");
          const type = trait(meta.attributes, "Type");
          const tickets = Number(trait(meta.attributes, "Giveaway Tickets"));
          out.set(id, {
            image: ipfsHttp(meta.image),
            rarity: typeof rarity === "string" ? rarity : undefined,
            type: typeof type === "string" ? type : undefined,
            tickets: Number.isInteger(tickets) && tickets > 0 ? tickets : undefined,
          });
        } catch {
          /* this tile keeps the seal */
        }
      }),
    );
  }
  return out;
}

const REFRESH_MS = 30_000;

/** Fired by the mint flow the moment a mint receipt lands, so the shelf picks the new Pal up
 *  immediately instead of on the next 30s tick — a freshly minted NFT taking half a minute to
 *  appear reads as "it didn't work", and people re-mint. */
export const PALS_MINTED_EVENT = "fletchpals:minted";

/** Owned Pal ids for a wallet — loads on mount, re-polls every 30s while mounted. */
export function useOwnedPals(owner: `0x${string}` | undefined): {
  ids: number[];
  loading: boolean;
  refresh: () => Promise<void>;
} {
  const [ids, setIds] = useState<number[]>([]);
  const [loading, setLoading] = useState(true);
  const seq = useRef(0); // a newer refresh (or an owner change) invalidates in-flight results

  const refresh = useCallback(async () => {
    const mySeq = ++seq.current;
    if (!owner || !passAddr()) {
      setIds([]);
      setLoading(false);
      return;
    }
    const next = await fetchOwnedPals(owner);
    if (seq.current !== mySeq) return;
    setIds(next);
    setLoading(false);
  }, [owner]);

  useEffect(() => {
    setLoading(true);
    void refresh();
    const t = setInterval(() => void refresh(), REFRESH_MS);
    // Two refreshes on a mint: one now, one after a beat. The first covers the common case; the
    // second covers an RPC that has the receipt but is a block behind on state.
    const onMinted = () => {
      void refresh();
      setTimeout(() => void refresh(), 2500);
    };
    window.addEventListener(PALS_MINTED_EVENT, onMinted);
    return () => {
      clearInterval(t);
      window.removeEventListener(PALS_MINTED_EVENT, onMinted);
    };
  }, [refresh]);

  return { ids, loading, refresh };
}
