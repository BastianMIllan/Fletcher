// Composition root — build ready-to-run RIP/SELL engines from a set of deps.
// Pass mockDeps() for tests, or live adapters for testnet/mainnet.

import { Engine, type EngineOpts, type Executor, type SagaStore } from "./orchestrator/runner";
import { ripSaga, type RipInput } from "./orchestrator/rip";
import { sellSaga, type SellInput } from "./orchestrator/sell";
import { InMemoryStore } from "./store/memory";
import { makeRipExecutor, makeSellExecutor, type Deps } from "./executors";
import { mockBridge, mockCc, mockMirror, mockWallet } from "./adapters/mocks";
import type { RipContext, RipEvent, RipState, SellContext, SellEvent, SellState } from "./orchestrator/types";

export function mockDeps(opts: { forceCctp?: boolean } = {}): Deps {
  return { cc: mockCc(), bridge: mockBridge(opts.forceCctp), wallet: mockWallet(), mirror: mockMirror() };
}

export function buildRipEngine(
  deps: Deps,
  opts: EngineOpts = {},
  exec?: Executor<RipContext, RipEvent>,
  store?: SagaStore<RipState, RipContext>,
): Engine<RipState, RipContext, RipEvent, RipInput> {
  return new Engine(ripSaga, store ?? new InMemoryStore<RipState, RipContext>(), exec ?? makeRipExecutor(deps), { maxAttempts: 1, ...opts });
}

export function buildSellEngine(
  deps: Deps,
  opts: EngineOpts = {},
  exec?: Executor<SellContext, SellEvent>,
  store?: SagaStore<SellState, SellContext>,
): Engine<SellState, SellContext, SellEvent, SellInput> {
  return new Engine(sellSaga, store ?? new InMemoryStore<SellState, SellContext>(), exec ?? makeSellExecutor(deps), { maxAttempts: 1, ...opts });
}
