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
const FREE_RPC = "https://rpc.mainnet.chain.robinhood.com";
let _palsClient: PublicClient | null = null;
function palsClient(): PublicClient {
  if (!_palsClient) {
    _palsClient = createPublicClient({ chain: robinhoodChain, transport: http(FREE_RPC, { batch: true }) }) as PublicClient;
  }
  return _palsClient;
}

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
  let ids: number[];
  try {
    ids = await fetchViaBlockscout(pass, owner);
  } catch {
    try {
      ids = await fetchViaLogs(pass, owner);
    } catch {
      return [];
    }
  }
  return [...new Set(ids)].sort((a, b) => a - b);
}

const REFRESH_MS = 30_000;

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
    return () => clearInterval(t);
  }, [refresh]);

  return { ids, loading, refresh };
}
