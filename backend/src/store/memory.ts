// In-memory SagaStore for tests/demo. Swap for a Postgres/Temporal-backed
// implementation in production — the Engine only depends on this interface.
// Snapshots are cloned on save/load so the live instance the engine mutates
// can never alias persisted state (mimics real durability).

import type { Instance, SagaStore } from "../orchestrator/runner";

export class InMemoryStore<S, C> implements SagaStore<S, C> {
  private readonly saved = new Map<string, Instance<S, C>>();
  private readonly executed = new Set<string>();

  async save(inst: Instance<S, C>): Promise<void> {
    this.saved.set(inst.id, { ...inst, history: [...inst.history] });
  }

  async load(id: string): Promise<Instance<S, C> | undefined> {
    const v = this.saved.get(id);
    return v ? { ...v, history: [...v.history] } : undefined;
  }

  async wasExecuted(id: string, key: string): Promise<boolean> {
    return this.executed.has(`${id}:${key}`);
  }

  async markExecuted(id: string, key: string): Promise<void> {
    this.executed.add(`${id}:${key}`);
  }

  list(): Instance<S, C>[] {
    return [...this.saved.values()].map((i) => ({ ...i, history: [...i.history] }));
  }
}
