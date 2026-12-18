// Durable saga engine. Generic over any saga defined as a pure reducer.
//
// Lifecycle:
//   start(input)  -> persist initial state, run its bootstrap commands
//   <command>     -> executor performs the side-effect, returns domain events
//   <event>       -> reducer transitions state, persists, emits next commands
//   ... until a terminal state (done / manual).
//
// Durability + exactly-once:
//   - {state, ctx} is persisted after EVERY transition, so a crash resumes from
//     the last good state via resume().
//   - Each command carries a deterministic idempotency key (sagaId + kind) that
//     the executor passes to the chain/API, so re-running a command after a
//     crash can't double-bridge / double-pay / double-mint.
//   - Re-delivering an event the current state doesn't handle is a no-op.

import type { Command, Transition } from "./types";

/** Throw this from an executor to skip retries and go straight to compensation. */
export class PermanentError extends Error {}

export type StartResult<S, C> = Transition<S, C> & { id: string };

export type SagaDef<S, C, E, I> = {
  kind: string;
  /** Build the initial {id, state, ctx, commands} from caller input. */
  start: (input: I) => StartResult<S, C>;
  /** Pure transition. No I/O. */
  reduce: (state: S, ctx: C, event: E) => Transition<S, C>;
  /** Construct this saga's STEP_FAILED event. */
  failEvent: (step: S, reason: string, permanent: boolean) => E;
  /** The command(s) that should be in-flight for a given (resumable) state. */
  resumeCommands: (state: S, ctx: C) => Command[];
  /** Classify a state: running, terminal-done, or terminal-needs-a-human. */
  terminal: (state: S) => "done" | "manual" | null;
};

export type Executor<C, E> = (cmd: Command, ctx: C) => Promise<E[]>;

export type Status = "running" | "done" | "manual";

export type Instance<S, C> = {
  id: string;
  kind: string;
  state: S;
  ctx: C;
  status: Status;
  history: string[];
};

export interface SagaStore<S, C> {
  save(inst: Instance<S, C>): Promise<void>;
  load(id: string): Promise<Instance<S, C> | undefined>;
  wasExecuted(id: string, key: string): Promise<boolean>;
  markExecuted(id: string, key: string): Promise<void>;
  /** All stored instances — read-only queries (e.g. a user's rip history). Optional. */
  list?(): Instance<S, C>[];
}

export type EngineOpts = { maxAttempts?: number; onAudit?: (line: string) => void };

export class Engine<S, C, E, I> {
  private readonly def: SagaDef<S, C, E, I>;
  private readonly store: SagaStore<S, C>;
  private readonly exec: Executor<C, E>;
  private readonly opts: EngineOpts;

  constructor(def: SagaDef<S, C, E, I>, store: SagaStore<S, C>, exec: Executor<C, E>, opts: EngineOpts = {}) {
    this.def = def;
    this.store = store;
    this.exec = exec;
    this.opts = opts;
  }

  async start(input: I): Promise<Instance<S, C>> {
    const r = this.def.start(input);
    const inst: Instance<S, C> = {
      id: r.id,
      kind: this.def.kind,
      state: r.state,
      ctx: r.ctx,
      status: statusFrom(this.def.terminal(r.state)),
      history: [],
    };
    await this.store.save(inst);
    this.audit(inst, `start -> ${String(r.state)}`);
    await this.drive(inst, r.commands);
    return inst;
  }

  /** Ingress for externally-observed facts (e.g. a deposit webhook). */
  async dispatch(id: string, event: E): Promise<Instance<S, C>> {
    const inst = await this.mustLoad(id);
    await this.apply(inst, event);
    return inst;
  }

  /** Re-issue the pending command(s) for a saga's persisted state (crash recovery). */
  async resume(id: string): Promise<Instance<S, C>> {
    const inst = await this.mustLoad(id);
    if (inst.status !== "running") return inst;
    this.audit(inst, `resume @ ${String(inst.state)}`);
    await this.drive(inst, this.def.resumeCommands(inst.state, inst.ctx));
    return inst;
  }

  private async mustLoad(id: string): Promise<Instance<S, C>> {
    const inst = await this.store.load(id);
    if (!inst) throw new Error(`saga not found: ${id}`);
    return inst;
  }

  private async apply(inst: Instance<S, C>, event: E): Promise<void> {
    const before = inst.state;
    const tr = this.def.reduce(inst.state, inst.ctx, event);
    inst.state = tr.state;
    inst.ctx = tr.ctx;
    inst.status = statusFrom(this.def.terminal(tr.state));
    await this.store.save(inst);
    const evType = (event as { type?: string }).type ?? "event";
    if (tr.state !== before) this.audit(inst, `${evType}: ${String(before)} -> ${String(tr.state)}`);
    await this.drive(inst, tr.commands);
  }

  private async drive(inst: Instance<S, C>, commands: Command[]): Promise<void> {
    for (const cmd of commands) await this.runCommand(inst, cmd);
  }

  private async runCommand(inst: Instance<S, C>, cmd: Command): Promise<void> {
    const key = cmd.kind; // (sagaId, kind) — unique per instance in these linear sagas
    if (await this.store.wasExecuted(inst.id, key)) {
      this.audit(inst, `skip duplicate ${cmd.kind}`);
      return;
    }
    const max = this.opts.maxAttempts ?? 3;
    for (let attempt = 1; ; attempt++) {
      try {
        const events = await this.exec(cmd, inst.ctx);
        await this.store.markExecuted(inst.id, key);
        this.audit(inst, `exec ${cmd.kind} ok`);
        for (const ev of events) await this.apply(inst, ev);
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const permanent = err instanceof PermanentError || attempt >= max;
        this.audit(inst, `exec ${cmd.kind} FAIL (try ${attempt}): ${msg}`);
        if (permanent) {
          // Do NOT markExecuted: a compensation or resume may legitimately
          // re-issue work. Idempotency is guaranteed by the executor's idemKey.
          await this.apply(inst, this.def.failEvent(inst.state, msg, true));
          return;
        }
      }
    }
  }

  private audit(inst: Instance<S, C>, line: string): void {
    inst.history.push(line);
    this.opts.onAudit?.(`[${inst.kind} ${inst.id}] ${line}`);
  }
}

function statusFrom(t: "done" | "manual" | null): Status {
  return t === null ? "running" : t;
}
