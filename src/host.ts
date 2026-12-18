import { Effect, Queue, Semaphore, Stream } from "effect";
import {
  HostError,
  type CoreOutcome,
  type CorePort,
  type GenerationStore,
  type Json,
  type OutboxEntry,
  type StoredOutboxEntry,
} from "./types.js";
import {
  projectView,
  viewAllowsEvent,
  type PublishedGeneration,
  type ViewDefinition,
} from "./views.js";

export interface EffectCompletionRecord {
  readonly requestId: string;
  readonly status: "ok" | "error";
  readonly value?: Json;
  readonly error?: string;
}

export interface EffectRunner {
  execute(request: OutboxEntry): Effect.Effect<EffectCompletionRecord, never, never>;
}

export interface HostOptions {
  readonly worldId?: string;
  readonly store: GenerationStore;
  readonly core: CorePort;
  readonly initialDocument?: Json;
  readonly principals?: Readonly<Record<string, readonly string[]>>;
  readonly views?: readonly ViewDefinition[];
  readonly effectRunner?: EffectRunner;
  readonly maxDrainTransactions?: number;
}

export class Session {
  readonly queue: Queue.Queue<PublishedGeneration, never>;
  readonly events: Stream.Stream<PublishedGeneration>;

  constructor(
    readonly id: string,
    readonly principal: string,
    readonly view: ViewDefinition,
    queue: Queue.Queue<PublishedGeneration, never>,
    readonly initial: PublishedGeneration,
  ) {
    this.queue = queue;
    this.events = Stream.fromQueue(queue);
  }

  next(): Effect.Effect<PublishedGeneration, never, never> {
    return Queue.take(this.queue);
  }
}

export interface SubmitResult {
  readonly outcome: CoreOutcome;
  readonly generation: number;
}

export class Host {
  readonly worldId: string;
  private readonly store: GenerationStore;
  private readonly core: CorePort;
  private readonly principals: Readonly<Record<string, readonly string[]>>;
  private readonly views: Map<string, ViewDefinition>;
  private readonly effectRunner: EffectRunner | undefined;
  private readonly maxDrainTransactions: number;
  private readonly semaphore: Semaphore.Semaphore;
  private readonly sessions = new Set<Session>();
  private generation = 0;
  private currentSnapshot: Json = {};
  private sessionCounter = 0;

  private constructor(options: HostOptions, semaphore: Semaphore.Semaphore) {
    this.worldId = options.worldId ?? "world";
    this.store = options.store;
    this.core = options.core;
    this.principals = options.principals ?? {};
    this.views = new Map((options.views ?? []).map((view) => [view.id, view]));
    this.effectRunner = options.effectRunner;
    this.maxDrainTransactions = options.maxDrainTransactions ?? 100;
    this.semaphore = semaphore;
  }

  static make(options: HostOptions): Effect.Effect<Host, HostError> {
    return Effect.gen(function* () {
      const semaphore = yield* Semaphore.make(1);
      const host = new Host(options, semaphore);
      yield* host.initialize(options);
      yield* host.recoverPendingOutbox();
      return host;
    });
  }

  private withLock<A>(effect: Effect.Effect<A, HostError, never>): Effect.Effect<A, HostError, never> {
    return Semaphore.withPermit(this.semaphore)(effect);
  }

  private initialize(options: HostOptions): Effect.Effect<void, HostError> {
    const self = this;
    return Effect.gen(function* () {
      const latest = yield* self.store.loadLatest(self.worldId);
      if (latest) {
        self.core.restore(latest.snapshot, latest.generation);
        self.generation = latest.generation;
        self.currentSnapshot = self.core.snapshot();
        return;
      }
      if (!options.initialDocument) {
        return yield* Effect.fail(
          new HostError(`no stored generation for ${self.worldId} and no initialDocument supplied`),
        );
      }
      self.core.load(options.initialDocument);
      self.generation = 0;
      self.currentSnapshot = self.core.snapshot();
      yield* self.store.commit(self.worldId, 0, self.currentSnapshot, []);
    });
  }

  generationNumber(): number {
    return this.generation;
  }

  snapshot(): Json {
    return structuredClone(this.currentSnapshot);
  }

  openSession(principal: string, viewId: string): Effect.Effect<Session, HostError> {
    const self = this;
    return this.withLock(
      Effect.gen(function* () {
        const view = self.views.get(viewId);
        if (!view) return yield* Effect.fail(new HostError(`unknown view ${viewId}`));
        const queue = yield* Queue.unbounded<PublishedGeneration>();
        self.sessionCounter += 1;
        const initial: PublishedGeneration = {
          generation: self.generation,
          viewId: view.id,
          snapshot: projectView(self.currentSnapshot, view),
        };
        yield* Queue.offer(queue, initial);
        const session = new Session(
          `session-${self.sessionCounter}`,
          principal,
          view,
          queue,
          initial,
        );
        self.sessions.add(session);
        return session;
      }),
    );
  }

  closeSession(session: Session): Effect.Effect<void, HostError> {
    return this.withLock(
      Effect.sync(() => {
        this.sessions.delete(session);
      }),
    );
  }

  submitEvent(
    principal: string,
    event: Json,
    options: { readonly viewId?: string } = {},
  ): Effect.Effect<CoreOutcome, HostError> {
    const self = this;
    return this.withLock(
      Effect.gen(function* () {
        if (options.viewId !== undefined) {
          const view = self.views.get(options.viewId);
          if (!view) return yield* Effect.fail(new HostError(`unknown view ${options.viewId}`));
          const sessionExists = [...self.sessions].some(
            (session) => session.view.id === view.id && session.principal === principal,
          );
          if (!sessionExists) {
            return rejectedOutcome(
              self.generation,
              "E_AUTHORITY",
              "principal has no open session for this view",
            );
          }
          if (!viewAllowsEvent(view, event)) {
            return rejectedOutcome(
              self.generation,
              "E_AUTHORITY",
              "view grant scope does not cover event endpoint",
            );
          }
        }
        const roles = new Set(self.principals[principal] ?? []);
        const stamped = { ...event, origin: principal };
        const outcome = self.core.submitEvent(stamped, roles);
        yield* self.settle(outcome);
        return outcome;
      }),
    );
  }

  submitFromSession(sessionId: string, event: Json): Effect.Effect<CoreOutcome, HostError> {
    const self = this;
    return this.withLock(
      Effect.gen(function* () {
        const session = [...self.sessions].find((item) => item.id === sessionId);
        if (!session) return yield* Effect.fail(new HostError(`unknown session ${sessionId}`));
        if (!viewAllowsEvent(session.view, event)) {
          return rejectedOutcome(
            self.generation,
            "E_AUTHORITY",
            "view grant scope does not cover event endpoint",
          );
        }
        const roles = new Set(self.principals[session.principal] ?? []);
        const stamped = { ...event, origin: session.principal };
        const outcome = self.core.submitEvent(stamped, roles);
        yield* self.settle(outcome);
        return outcome;
      }),
    );
  }

  deliverCompletion(
    entry: OutboxEntry,
    completion: EffectCompletionRecord,
  ): Effect.Effect<CoreOutcome, HostError> {
    const self = this;
    return this.withLock(
      Effect.gen(function* () {
        const outcome = self.core.submitInternalEvent(completionEvent(entry, completion));
        if (isTerminalCompletion(outcome)) {
          yield* self.store.markOutboxDone(self.worldId, entry.id);
        }
        yield* self.settle(outcome);
        return outcome;
      }),
    );
  }

  private recoverPendingOutbox(): Effect.Effect<void, HostError> {
    const self = this;
    return this.withLock(
      Effect.gen(function* () {
        if (!self.effectRunner) return;
        const pending = yield* self.store.pendingOutbox(self.worldId);
        for (const entry of pending) {
          const completion = yield* self.effectRunner.execute(entry);
          const outcome = self.core.submitInternalEvent(completionEvent(entry, completion));
          yield* self.settle(outcome);
          if (isTerminalCompletion(outcome)) {
            yield* self.store.markOutboxDone(self.worldId, entry.id);
          }
        }
      }),
    );
  }

  private settle(initialOutcome: CoreOutcome): Effect.Effect<void, HostError> {
    const self = this;
    return Effect.gen(function* () {
      const pending: OutboxEntry[] = [];
      let outcome: CoreOutcome | null = initialOutcome;
      let drainCount = 0;
      while (outcome !== null) {
        if (outcome.status === "committed") {
          yield* self.commit(outcome);
          pending.push(...outcome.outbox);
        }
        if (pending.length > 0 && self.effectRunner) {
          const entry = pending.shift()!;
          const completion = yield* self.effectRunner.execute(entry);
          const completionOutcome = self.core.submitInternalEvent(completionEvent(entry, completion));
          if (isTerminalCompletion(completionOutcome)) {
            yield* self.store.markOutboxDone(self.worldId, entry.id);
          }
          outcome = completionOutcome;
          continue;
        }
        if (pending.length > 0) {
          // Leave committed requests pending until a runner is available / restart recovery.
          pending.length = 0;
        }
        if (drainCount >= self.maxDrainTransactions) break;
        drainCount += 1;
        outcome = self.core.nextTransaction();
      }
    });
  }

  private commit(outcome: CoreOutcome): Effect.Effect<void, HostError> {
    const self = this;
    return Effect.gen(function* () {
      const snapshot = self.core.snapshot();
      yield* self.store.commit(self.worldId, outcome.generation, snapshot, outcome.outbox);
      self.generation = outcome.generation;
      self.currentSnapshot = snapshot;
      for (const session of [...self.sessions]) {
        const published: PublishedGeneration = {
          generation: self.generation,
          viewId: session.view.id,
          snapshot: projectView(self.currentSnapshot, session.view),
        };
        yield* Queue.offer(session.queue, published);
      }
    });
  }
}

function rejectedOutcome(generation: number, code: string, message: string): CoreOutcome {
  return {
    status: "rejected",
    generation,
    diagnostics: [{ code, message, path: "/event/endpoint" }],
    trace: [],
    outbox: [],
  };
}

function completionEvent(entry: OutboxEntry, completion: EffectCompletionRecord): Json {
  const payload: Json = {
    effect: entry.name,
    request: entry.id,
    status: completion.status,
  };
  if (completion.status === "ok" && completion.value !== undefined) {
    payload.value = completion.value;
  }
  if (completion.error !== undefined) payload.error = completion.error;
  return {
    id: `effdone-${entry.id}`,
    endpoint: { blockie: entry.host, port: entry.completionPort },
    payload,
    origin: "effect-executor",
    effectRequest: entry.id,
  };
}

function isTerminalCompletion(outcome: CoreOutcome): boolean {
  return (
    outcome.status === "committed" ||
    outcome.status === "duplicate_ignored" ||
    outcome.status === "discarded_terminal" ||
    outcome.status === "rejected"
  );
}

export type { StoredOutboxEntry };
