// HYPER KEEPER — resolves randomness for the HyperPack game's KeeperRandomnessProvider (Robinhood
// Chain has no Chainlink VRF).
//
// Unlike Grail Break (one hit at a time), Hyper allows MANY concurrent entries. An ordered
// commit-reveal keeper (the Grail `fulfill` path) could, with several requests pending at once, shop
// the next reveal across them to bias who wins — a grinding vector on a game taking real money. So
// Hyper uses the provider's `publicResolve(id)` path instead: the word is derived ON-CHAIN from the
// future block hash alone — keccak256(blockhash(reqBlock + 1), id, consumer) — with NO operator
// reveal. Nobody (operator, keeper, or player) can choose the outcome; it is fixed the moment block
// reqBlock+1 is mined. `publicResolve` is permissionless, so a player can also resolve their own roll;
// this keeper just guarantees liveness by triggering it promptly, within the 256-block block-hash
// window (past that, the game's retryRandomness re-requests a fresh word).
//
// Scan strategy: a monotonic cursor over request ids (no getLogs). Each tick advances past the
// contiguous prefix of already-resolved (or permanently-expired) requests and resolves any eligible
// pending one. Requests resolve within seconds, so the live window between cursor and nextId is tiny.

import { Contract, Wallet } from "ethers";

const PROVIDER_ABI = [
  "function publicResolve(uint256 id)",
  "function publicResolveBlocks() view returns (uint64)",
  "function nextId() view returns (uint256)",
  "function requests(uint256) view returns (address consumer, uint64 blockNumber, bool done)",
];

const BLOCKHASH_WINDOW = 250; // conservative margin under the EVM's 256-block blockhash() horizon

export type HyperKeeperConfig = {
  providerAddress: string;
  signer: Wallet; // any funded key — publicResolve is permissionless; reuse the worker operator
  dataDir: string;
  log: (m: string) => void;
};

type KeeperState = { cursor: number }; // lowest request id not yet confirmed resolved/expired

export function hyperKeeper(cfg: HyperKeeperConfig): { tick: () => Promise<void>; status: () => { cursor: number } } {
  const log = cfg.log;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("node:fs") as typeof import("node:fs");
  const statePath = `${cfg.dataDir}/hyper-keeper.json`;
  const provider = new Contract(cfg.providerAddress, PROVIDER_ABI, cfg.signer);
  const rpc = cfg.signer.provider!;

  let state: KeeperState = { cursor: 0 };
  try {
    if (fs.existsSync(statePath)) state = { ...state, ...(JSON.parse(fs.readFileSync(statePath, "utf8")) as KeeperState) };
  } catch (e) {
    throw new Error(`hyper keeper state ${statePath} unreadable — fix/remove before serving: ${String(e)}`);
  }
  const persist = () => {
    const tmp = `${statePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, statePath);
  };

  let busy = false;
  let minBlocks = 0; // publicResolveBlocks, read once from the provider
  return {
    status: () => ({ cursor: state.cursor }),

    async tick(): Promise<void> {
      if (busy) return;
      busy = true;
      try {
        if (!minBlocks) minBlocks = Math.max(2, Number(await provider.getFunction("publicResolveBlocks")()));
        const nextId = Number(await provider.getFunction("nextId")());
        if (nextId <= state.cursor) return; // nothing new
        const head = await rpc.getBlockNumber();
        let advance = true; // still extending the fully-settled prefix of ids

        for (let id = state.cursor + 1; id <= nextId; id++) {
          // eslint-disable-next-line no-await-in-loop
          const r = (await provider.getFunction("requests")(id)) as [string, bigint, boolean];
          const reqBlock = Number(r[1]);
          const done = r[2];
          if (done) {
            if (advance) state.cursor = id; // resolved — extend the settled prefix
            continue;
          }
          if (head > reqBlock + BLOCKHASH_WINDOW) {
            // Block hash is gone; publicResolve can never land. The game's retryRandomness re-requests
            // a fresh id, so this one is dead — advance past it rather than blocking the cursor forever.
            if (advance) state.cursor = id;
            log(`hyper-keeper: request ${id} block-hash expired (>${BLOCKHASH_WINDOW}) — game retry re-requests; skipping`);
            continue;
          }
          advance = false; // first still-open request — the cursor stops here until it settles
          if (head < reqBlock + minBlocks) continue; // not old enough to publicResolve yet
          try {
            // eslint-disable-next-line no-await-in-loop
            await (await provider.getFunction("publicResolve")(id)).wait();
            log(`hyper-keeper: resolved request ${id} (block-hash randomness)`);
          } catch (e) {
            // A racing resolve (a player, or the previous tick) may have already closed it — benign.
            log(`hyper-keeper: resolve ${id} skipped: ${String((e as { shortMessage?: string })?.shortMessage ?? e).slice(0, 90)}`);
          }
        }
        persist();
      } catch (e) {
        log(`hyper-keeper: tick error (retry next interval): ${String(e).slice(0, 180)}`);
      } finally {
        busy = false;
      }
    },
  };
}
