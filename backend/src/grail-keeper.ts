// GRAIL KEEPER — delivers commit-reveal randomness for KeeperRandomnessProvider (Robinhood Chain
// has no Chainlink VRF). It watches the provider's `Requested` events and, once the request's
// target block hash exists, calls `fulfill(id, reveal)` with the NEXT hash-chain reveal in order.
// The on-chain contract derives the word from the reveal + the future block hash, so this keeper
// only DELIVERS the reveal — it cannot pick the outcome. If it ever stalls, anyone can `publicResolve`.
//
// Hash chain: a random seed is expanded into reveals[N..0] where reveals[i-1] = keccak256(reveals[i]);
// reveals[0] is the on-chain commitment, revealed reverse-order reveals[1], reveals[2], ... one per
// fulfillment. State (seed + position + scan cursor) persists to disk so it survives restarts.
//
// Grail Break runs ONE round at a time (one pending hit per game), so there is never more than one
// request in flight to reorder — the keeper cannot selectively assign outcomes.

import { Contract, keccak256, randomBytes, hexlify, type Signer } from "ethers";

const PROVIDER_ABI = [
  "event Requested(uint256 indexed requestId, address indexed consumer, uint256 blockNumber)",
  "function fulfill(uint256 id, bytes32 reveal)",
  "function publicResolve(uint256 id)",
  "function commitment() view returns (bytes32)",
  "function setCommitment(bytes32 c)",
  "function nextId() view returns (uint256)",
  "function requests(uint256) view returns (address consumer, uint64 blockNumber, bool done)",
];

export type GrailKeeperConfig = {
  providerAddress: string;
  signer: Signer; // owner + keeper (same operator key the worker already uses; nonce-managed)
  dataDir: string;
  chainLen?: number; // reveals per hash chain (default 5000 — a round is <=1000 hits)
  logsSpan?: number; // getLogs window (<=10 on Alchemy free tier)
  log: (m: string) => void;
};

type KeeperState = { seed: string; chainLen: number; position: number; lastBlock: number; armed: boolean };

/** reveals[i-1] = keccak256(reveals[i]); reveals[N] = seed; reveals[0] = commitment. */
function buildChain(seed: string, n: number): string[] {
  const r = new Array<string>(n + 1);
  r[n] = seed;
  for (let i = n; i > 0; i--) r[i - 1] = keccak256(r[i]!);
  return r;
}

export function grailKeeper(cfg: GrailKeeperConfig): { tick: () => Promise<void>; status: () => { armed: boolean; position: number; chainLen: number } } {
  const log = cfg.log;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("node:fs") as typeof import("node:fs");
  const statePath = `${cfg.dataDir}/grail-keeper.json`;
  const SPAN = Math.max(1, Number(cfg.logsSpan ?? 9));
  const provider = new Contract(cfg.providerAddress, PROVIDER_ABI, cfg.signer);
  const rpc = cfg.signer.provider!;

  let state: KeeperState = { seed: hexlify(randomBytes(32)), chainLen: cfg.chainLen ?? 5000, position: 0, lastBlock: 0, armed: false };
  try {
    if (fs.existsSync(statePath)) state = { ...state, ...(JSON.parse(fs.readFileSync(statePath, "utf8")) as KeeperState) };
  } catch (e) {
    throw new Error(`grail keeper state ${statePath} unreadable — fix/remove before serving: ${String(e)}`);
  }
  let chain = buildChain(state.seed, state.chainLen);

  const persist = () => {
    const tmp = `${statePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, statePath);
  };

  let busy = false;
  return {
    status: () => ({ armed: state.armed, position: state.position, chainLen: state.chainLen }),

    async tick(): Promise<void> {
      if (busy) return;
      busy = true;
      try {
        // 1) Arm the on-chain commitment once (first boot). Only when the chain is untouched, so we
        //    never clobber an in-flight reveal sequence.
        const onChain = (await provider.getFunction("commitment")()) as string;
        const c0 = chain[0]!;
        if (!state.armed) {
          if (onChain.toLowerCase() !== c0.toLowerCase() && state.position === 0) {
            await (await provider.getFunction("setCommitment")(c0)).wait();
            log(`grail-keeper: armed commitment ${c0.slice(0, 12)}… (chain len ${state.chainLen})`);
          }
          state.armed = true;
          persist();
        }

        // 2) Rotate the chain if it's nearly exhausted and nothing is mid-flight (position caught up
        //    to nextId). Generates a fresh seed and re-commits.
        const nextId = Number(await provider.getFunction("nextId")());
        if (state.position >= state.chainLen - 200 && state.position >= nextId) {
          const seed = hexlify(randomBytes(32));
          const fresh = buildChain(seed, state.chainLen);
          await (await provider.getFunction("setCommitment")(fresh[0]!)).wait();
          state = { ...state, seed, position: 0 };
          chain = fresh;
          persist();
          log(`grail-keeper: rotated hash chain (new commitment ${fresh[0]!.slice(0, 12)}…)`);
        }

        // 3) Scan Requested events since the cursor (paged for the getLogs cap), fulfill each once its
        //    target block hash is available and still within the 256-block window.
        const head = await rpc.getBlockNumber();
        const from = state.lastBlock > 0 ? state.lastBlock + 1 : Math.max(0, head - 5);
        const filter = provider.filters.Requested!();
        for (let start = from; start <= head; start += SPAN + 1) {
          const end = Math.min(start + SPAN, head);
          // eslint-disable-next-line no-await-in-loop
          const logs = await provider.queryFilter(filter, start, end);
          for (const ev of logs) {
            const id = Number((ev as unknown as { args: bigint[] }).args[0]!);
            // eslint-disable-next-line no-await-in-loop
            const r = (await provider.getFunction("requests")(id)) as [string, bigint, boolean];
            if (r[2]) continue; // already done
            const reqBlock = Number(r[1]);
            // eslint-disable-next-line no-await-in-loop
            const now = await rpc.getBlockNumber();
            if (now <= reqBlock + 1) continue; // target block hash not yet available
            if (now > reqBlock + 250) {
              log(`grail-keeper: request ${id} block hash expired (>250 blocks) — game retry will re-request`);
              continue;
            }
            const reveal = chain[state.position + 1];
            if (!reveal) {
              log(`grail-keeper: chain exhausted at position ${state.position} — rotating next tick`);
              break;
            }
            // eslint-disable-next-line no-await-in-loop
            await (await provider.getFunction("fulfill")(id, reveal)).wait();
            state.position += 1;
            persist();
            log(`grail-keeper: fulfilled request ${id} (reveal #${state.position})`);
          }
        }
        state.lastBlock = head;
        persist();
      } catch (e) {
        log(`grail-keeper: tick error (retry next interval): ${String(e).slice(0, 180)}`);
      } finally {
        busy = false;
      }
    },
  };
}
