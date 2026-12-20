export type Json = any;

export class HostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostError";
  }
}

export type CoreStatus =
  | "committed"
  | "rejected"
  | "aborted"
  | "duplicate_ignored"
  | "discarded_terminal";

export interface OutboxEntry {
  readonly id: string;
  readonly run: string;
  readonly host: string;
  readonly name: string;
  readonly request: Json;
  readonly idempotencyKey: string;
  readonly completionPort: string;
  readonly status?: string;
}

export interface CoreOutcome {
  readonly status: CoreStatus;
  readonly generation: number;
  readonly diagnostics: Json[];
  readonly trace: Json[];
  /** Effect requests committed by this transaction only (empty unless committed). */
  readonly outbox: OutboxEntry[];
}

export interface CorePort {
  /** Load a brand-new World (generation 0). */
  load(document: Json): void;
  /** Restore a previously committed snapshot and generation (host restart). */
  restore(snapshot: Json, generation?: number): void;
  snapshot(): Json;
  submitEvent(event: Json, roles: ReadonlySet<string>): CoreOutcome;
  submitInternalEvent(event: Json): CoreOutcome;
  deliverEffectCompletion(
    request: Json,
    completion: {
      readonly status: "ok" | "error";
      readonly value?: Json;
      readonly error?: string;
    },
  ): CoreOutcome;
  nextTransaction(): CoreOutcome | null;
}

export interface StoredGeneration {
  readonly worldId: string;
  readonly generation: number;
  readonly snapshot: Json;
  readonly outbox: readonly OutboxEntry[];
}

export interface StoredOutboxEntry extends OutboxEntry {
  readonly worldId: string;
  readonly generation: number;
  readonly status: "pending" | "done";
}

export interface GenerationStore {
  loadLatest(worldId: string): import("effect").Effect.Effect<StoredGeneration | null, HostError>;
  pendingOutbox(worldId: string): import("effect").Effect.Effect<StoredOutboxEntry[], HostError>;
  commit(
    worldId: string,
    generation: number,
    snapshot: Json,
    outbox: readonly OutboxEntry[],
  ): import("effect").Effect.Effect<void, HostError>;
  markOutboxDone(worldId: string, requestId: string): import("effect").Effect.Effect<void, HostError>;
}
