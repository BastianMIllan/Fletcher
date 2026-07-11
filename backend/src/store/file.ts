// Durable file-backed SagaStore. A production-leaning step up from the
// in-memory store: state survives a process restart, so the worker can resume()
// in-flight sagas after a crash. Swap for Postgres/Temporal at scale — the
// Engine only depends on the SagaStore interface.
//
// Persistence model: one JSON file. Writes are atomic (write temp -> rename) so
// a crash mid-write can't corrupt the snapshot. BigInt (USDC amounts, tokenIds)
// is encoded as {"$bigint":"..."} since JSON has no bigint.

import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Instance, SagaStore } from "../orchestrator/runner";

type Snapshot<S, C> = { instances: Record<string, Instance<S, C>>; executed: string[] };

function replacer(_k: string, v: unknown): unknown {
  return typeof v === "bigint" ? { $bigint: v.toString() } : v;
}
function reviver(_k: string, v: unknown): unknown {
  if (v && typeof v === "object" && "$bigint" in (v as Record<string, unknown>)) {
    return BigInt((v as { $bigint: string }).$bigint);
  }
  return v;
}

export class FileStore<S, C> implements SagaStore<S, C> {
  private readonly path: string;
  private instances = new Map<string, Instance<S, C>>();
  private executed = new Set<string>();

  constructor(path: string) {
    this.path = path;
    if (existsSync(path)) {
      const snap = JSON.parse(readFileSync(path, "utf8"), reviver) as Snapshot<S, C>;
      this.instances = new Map(Object.entries(snap.instances ?? {}));
      this.executed = new Set(snap.executed ?? []);
    } else {
      mkdirSync(dirname(path), { recursive: true });
    }
  }

  private flush(): void {
    const snap: Snapshot<S, C> = { instances: Object.fromEntries(this.instances), executed: [...this.executed] };
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(snap, replacer, 2));
    renameSync(tmp, this.path); // atomic on the same filesystem
  }

  async save(inst: Instance<S, C>): Promise<void> {
    this.instances.set(inst.id, { ...inst, history: [...inst.history] });
    this.flush();
  }

  async load(id: string): Promise<Instance<S, C> | undefined> {
    const v = this.instances.get(id);
    return v ? { ...v, history: [...v.history] } : undefined;
  }

  async wasExecuted(id: string, key: string): Promise<boolean> {
    return this.executed.has(`${id}:${key}`);
  }

  async markExecuted(id: string, key: string): Promise<void> {
    this.executed.add(`${id}:${key}`);
    this.flush();
  }

  /** All running sagas — the worker resume()s each of these on boot. */
  runningIds(): string[] {
    return [...this.instances.values()].filter((i) => i.status === "running").map((i) => i.id);
  }

  /** All stored instances (read-only queries, e.g. a user's rip history). */
  list(): Instance<S, C>[] {
    return [...this.instances.values()].map((i) => ({ ...i, history: [...i.history] }));
  }

  /** Merge a raw FileStore snapshot (the exact JSON another instance wrote, $bigint-encoded)
   *  into this store WITHOUT clobbering existing ids. Used for one-shot history migration
   *  between worker instances/disks. Returns how many new instances were added. */
  mergeRaw(rawJson: string): number {
    const snap = JSON.parse(rawJson, reviver) as Snapshot<S, C>;
    let added = 0;
    for (const [id, inst] of Object.entries(snap.instances ?? {})) {
      if (!this.instances.has(id)) {
        this.instances.set(id, inst);
        added++;
      }
    }
    for (const k of snap.executed ?? []) this.executed.add(k);
    this.flush();
    return added;
  }
}
