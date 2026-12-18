// REVEAL-ON-MINT art gate — each FLETCHPAL's true art becomes visible the moment its id exists
// on-chain, and not one second before.
//
// WHY THE GATE IS THE WHOLE POINT: ids mint sequentially and the art visually encodes rarity
// (mythics look like mythics). Serving art for an UNMINTED id would let a sniper scout which
// upcoming ids are Mythic and time mints onto them — the exact attack the sellout-reveal design
// exists to prevent. Serving art for an ALREADY-MINTED id leaks nothing exploitable: its owner
// is set, and nothing about ids > totalSupply can be inferred from it. So: art is served if and
// only if id <= totalSupply(), read live from the chain.
//
// The id->art assignment file (PALS_ART_FILE) is SECRET input — it is the same deterministic
// assignment gen-pass-metadata.cjs produces at reveal (same manifest, same salt-seeded shuffle),
// precomputed so the worker never needs the art pool on disk. It must never be committed or
// served whole; only per-minted-id rows ever leave this module.

import { Contract } from "ethers";
import type { Provider } from "ethers";

export const PALS_TOTAL = 2222;

export type PalsArtEntry = { img: string; rarity: string; tickets: number; type: string };
export type PalsArtFile = { imagesBase: string; byId: Record<string, PalsArtEntry> };

export type PalsArtRow = { image: string; rarity: string; tickets: number; type: string };
export type PalsArtProvider = {
  /** Art for MINTED ids only — unminted ids are silently omitted (the sealed-until-mint gate). */
  artFor: (ids: number[]) => Promise<{ supply: number; arts: Record<string, PalsArtRow> }>;
};

/** Load + validate the secret assignment file. Every failure throws — a malformed file must be
 *  a boot error, never a silently art-less mint page. */
export function loadPalsArt(path: string): PalsArtFile {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("node:fs") as typeof import("node:fs");
  let j: PalsArtFile;
  try {
    j = JSON.parse(fs.readFileSync(path, "utf8")) as PalsArtFile;
  } catch (e) {
    throw new Error(`pals art file ${path} unreadable/invalid: ${String(e)}`);
  }
  if (typeof j.imagesBase !== "string" || !/\/$/.test(j.imagesBase)) {
    throw new Error("pals art: imagesBase must be a URI ending in '/'");
  }
  if (!j.byId || typeof j.byId !== "object") throw new Error("pals art: byId missing");
  const keys = Object.keys(j.byId);
  if (keys.length !== PALS_TOTAL) throw new Error(`pals art: byId has ${keys.length} entries, expected ${PALS_TOTAL}`);
  for (let id = 1; id <= PALS_TOTAL; id++) {
    const e = j.byId[String(id)];
    if (!e) throw new Error(`pals art: id ${id} missing`);
    if (typeof e.img !== "string" || !e.img) throw new Error(`pals art: id ${id} has no img`);
    if (typeof e.rarity !== "string" || !e.rarity) throw new Error(`pals art: id ${id} has no rarity`);
    if (!Number.isInteger(e.tickets) || e.tickets < 1 || e.tickets > 3) throw new Error(`pals art: id ${id} bad tickets`);
    if (typeof e.type !== "string" || !e.type) throw new Error(`pals art: id ${id} has no type`);
  }
  return j;
}

export function palsArtEngine(cfg: {
  file: PalsArtFile;
  passAddr: string;
  provider: Provider;
  log: (m: string) => void;
  /** test seam — production uses the contract read */
  readSupply?: () => Promise<bigint>;
}): PalsArtProvider {
  const pass = new Contract(cfg.passAddr, ["function totalSupply() view returns (uint256)"], cfg.provider);
  const readSupply = cfg.readSupply ?? (async () => (await pass.getFunction("totalSupply")()) as bigint);

  // Supply only ever grows, so cache briefly and FAIL CLOSED: an RPC error serves the last
  // known supply (or nothing at boot) — under-serving is always safe, over-serving never is.
  let cached = { supply: 0, at: 0 };
  const supply = async (): Promise<number> => {
    if (Date.now() - cached.at < 10_000) return cached.supply;
    try {
      const s = Math.min(Number(await readSupply()), PALS_TOTAL);
      cached = { supply: Math.max(s, cached.supply), at: Date.now() };
    } catch {
      cached = { ...cached, at: Date.now() }; // hold the last known value through the outage
    }
    return cached.supply;
  };

  return {
    async artFor(ids: number[]) {
      const clean = [...new Set(ids.filter((n) => Number.isInteger(n) && n >= 1 && n <= PALS_TOTAL))].slice(0, 60);
      const sup = await supply();
      const arts: Record<string, PalsArtRow> = {};
      for (const id of clean) {
        if (id > sup) continue; // sealed until minted — the whole point
        const e = cfg.file.byId[String(id)];
        if (!e) continue; // impossible after loadPalsArt validation, but never throw mid-request
        arts[String(id)] = { image: cfg.file.imagesBase + e.img, rarity: e.rarity, tickets: e.tickets, type: e.type };
      }
      return { supply: sup, arts };
    },
  };
}
