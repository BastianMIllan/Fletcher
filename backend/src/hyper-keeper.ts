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
// this keeper just guarantees liveness by triggering it promptly.
//
// ROBINHOOD-CHAIN GOTCHA (the bug this file used to have): the EVM `block.number` opcode and the RPC's
// `eth_blockNumber` return DIFFERENT numbers on this chain (opcode ~25.5M vs RPC head ~9.2M). The
// contract stores/compares the OPCODE value, so ANY off-chain block math is wrong — the old keeper
// compared the RPC head against the stored (opcode) reqBlock and concluded "too soon" forever, so
// rolls NEVER resolved. Fix: don't do block math off-chain at all. A static call to `publicResolve`
// runs the contract's own requires in its own self-consistent numbering — it tells us exactly whether
// the roll is resolvable right now ("too soon" = wait, "blockhash unavailable" = window closed, no
// revert = ready). We only send the real tx when the static call says it will land.
//
// Scan strategy: a monotonic cursor over request ids (no getLogs). Each tick advances past the
// contiguous prefix of already-resolved (or permanently-expired) requests and resolves any ready one.

import { Contract, type Signer } from "ethers";

const PROVIDER_ABI = [
  "function publicResolve(uint256 id)",
  "function nextId() view returns (uint256)",
  "function requests(uint256) view returns (address consumer, uint64 blockNumber, bool done)",
];

export type HyperKeeperConfig = {
  providerAddress: string;
  signer: Signer; // any funded key — publicResolve is permissionless; reuse the worker operator (nonce-managed)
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
  return {
    status: () => ({ cursor: state.cursor }),

    async tick(): Promise<void> {
      if (busy) return;
      busy = true;
      try {
        const nextId = Number(await provider.getFunction("nextId")());
        if (nextId <= state.cursor) return; // nothing new
        let advance = true; // still extending the fully-settled prefix of ids

        for (let id = state.cursor + 1; id <= nextId; id++) {
          // eslint-disable-next-line no-await-in-loop
          const r = (await provider.getFunction("requests")(id)) as [string, bigint, boolean];
          if (r[2]) {
            if (advance) state.cursor = id; // done — extend the settled prefix
            continue;
          }

          // Ask the CONTRACT whether this roll is resolvable right now — never compare block numbers
          // ourselves (see the Robinhood-chain gotcha at the top). The static call runs the same
          // requires the real tx would, in the contract's own numbering.
          let ready = false;
          let expired = false;
          try {
            // eslint-disable-next-line no-await-in-loop
            await provider.getFunction("publicResolve").staticCall(id);
            ready = true;
          } catch (e) {
            const msg = String((e as { shortMessage?: string })?.shortMessage ?? e).toLowerCase();
            if (msg.includes("blockhash unavailable")) expired = true;
            // else "too soon" (not old enough yet) or a transient RPC error — leave it open, retry.
          }

          if (expired) {
            // The 256-block block-hash window closed before we resolved; the game's retryRandomness
            // re-requests a fresh id, so this one is dead — advance past it, don't block the cursor.
            if (advance) state.cursor = id;
            log(`hyper-keeper: request ${id} block-hash window closed — game retry re-requests; skipping`);
            continue;
          }

          advance = false; // first still-open request — the cursor stops here until it settles
          if (ready) {
            try {
              // eslint-disable-next-line no-await-in-loop
              await (await provider.getFunction("publicResolve")(id)).wait();
              log(`hyper-keeper: resolved request ${id} (block-hash randomness)`);
            } catch (e) {
              // A racing resolve (a player, or the previous tick) may have already closed it — benign.
              log(`hyper-keeper: resolve ${id} skipped: ${String((e as { shortMessage?: string })?.shortMessage ?? e).slice(0, 90)}`);
            }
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
