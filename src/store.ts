import { Effect } from "effect";
import { DatabaseSync } from "node:sqlite";
import {
  HostError,
  type GenerationStore,
  type OutboxEntry,
  type StoredGeneration,
  type StoredOutboxEntry,
} from "./types.js";

function clone<T>(value: T): T {
  return structuredClone(value);
}

/** In-memory atomic store for tests and embedded hosts. */
export class MemoryGenerationStore implements GenerationStore {
  private readonly generations = new Map<string, StoredGeneration[]>();
  private readonly outbox = new Map<string, StoredOutboxEntry[]>();

  loadLatest(worldId: string): Effect.Effect<StoredGeneration | null, HostError> {
    return Effect.sync(() => {
      const list = this.generations.get(worldId) ?? [];
      return list.length === 0 ? null : clone(list[list.length - 1]!);
    });
  }

  pendingOutbox(worldId: string): Effect.Effect<StoredOutboxEntry[], HostError> {
    return Effect.sync(() =>
      clone((this.outbox.get(worldId) ?? []).filter((entry) => entry.status === "pending")),
    );
  }

  commit(
    worldId: string,
    generation: number,
    snapshot: unknown,
    outbox: readonly OutboxEntry[],
  ): Effect.Effect<void, HostError> {
    return Effect.try({
      try: () => {
        const list = this.generations.get(worldId) ?? [];
        if (list.some((item) => item.generation === generation)) {
          throw new HostError(`generation ${generation} already committed for ${worldId}`);
        }
        const storedOutbox = this.outbox.get(worldId) ?? [];
        const existing = new Set(storedOutbox.map((entry) => entry.id));
        for (const entry of outbox) {
          if (existing.has(entry.id)) {
            throw new HostError(`outbox entry ${entry.id} already exists for ${worldId}`);
          }
        }
        const clonedOutbox = outbox.map((entry) => clone(entry));
        list.push({ worldId, generation, snapshot: clone(snapshot), outbox: clonedOutbox });
        for (const entry of clonedOutbox) {
          storedOutbox.push({ ...entry, worldId, generation, status: "pending" });
        }
        this.generations.set(worldId, list);
        this.outbox.set(worldId, storedOutbox);
      },
      catch: (error) => (error instanceof HostError ? error : new HostError(String(error))),
    });
  }

  markOutboxDone(worldId: string, requestId: string): Effect.Effect<void, HostError> {
    return Effect.try({
      try: () => {
        const entries = this.outbox.get(worldId) ?? [];
        const index = entries.findIndex((item) => item.id === requestId);
        if (index === -1) throw new HostError(`unknown outbox entry ${requestId} for ${worldId}`);
        entries[index] = { ...entries[index]!, status: "done" };
        this.outbox.set(worldId, entries);
      },
      catch: (error) => (error instanceof HostError ? error : new HostError(String(error))),
    });
  }
}

/** SQLite store with atomic generation + outbox commit transactions (Node's built-in sqlite). */
export class SqliteGenerationStore implements GenerationStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS generations (
        world_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        snapshot TEXT NOT NULL,
        PRIMARY KEY (world_id, generation)
      );
      CREATE TABLE IF NOT EXISTS outbox (
        request_id TEXT PRIMARY KEY,
        world_id TEXT NOT NULL,
        generation INTEGER NOT NULL,
        payload TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'done'))
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  loadLatest(worldId: string): Effect.Effect<StoredGeneration | null, HostError> {
    return Effect.try({
      try: () => {
        const row = this.db
          .prepare(
            "SELECT generation, snapshot FROM generations WHERE world_id = ? ORDER BY generation DESC LIMIT 1",
          )
          .get(worldId) as { generation: number; snapshot: string } | undefined;
        if (!row) return null;
        const outboxRows = this.db
          .prepare(
            "SELECT payload FROM outbox WHERE world_id = ? AND generation = ? ORDER BY request_id",
          )
          .all(worldId, row.generation) as unknown as Array<{ payload: string }>;
        return {
          worldId,
          generation: row.generation,
          snapshot: JSON.parse(row.snapshot) as unknown,
          outbox: outboxRows.map((item) => JSON.parse(item.payload) as OutboxEntry),
        };
      },
      catch: (error) => new HostError(`sqlite loadLatest failed: ${String(error)}`),
    });
  }

  pendingOutbox(worldId: string): Effect.Effect<StoredOutboxEntry[], HostError> {
    return Effect.try({
      try: () =>
        (
          this.db
            .prepare(
              "SELECT payload, generation FROM outbox WHERE world_id = ? AND status = 'pending' ORDER BY generation, request_id",
            )
            .all(worldId) as unknown as Array<{ payload: string; generation: number }>
        ).map((row) => ({
          ...(JSON.parse(row.payload) as OutboxEntry),
          worldId,
          generation: row.generation,
          status: "pending" as const,
        })),
      catch: (error) => new HostError(`sqlite pendingOutbox failed: ${String(error)}`),
    });
  }

  commit(
    worldId: string,
    generation: number,
    snapshot: unknown,
    outbox: readonly OutboxEntry[],
  ): Effect.Effect<void, HostError> {
    return Effect.try({
      try: () => {
        this.db.exec("BEGIN IMMEDIATE");
        try {
          this.db
            .prepare("INSERT INTO generations (world_id, generation, snapshot) VALUES (?, ?, ?)")
            .run(worldId, generation, JSON.stringify(snapshot));
          const insert = this.db.prepare(
            "INSERT INTO outbox (request_id, world_id, generation, payload, status) VALUES (?, ?, ?, ?, 'pending')",
          );
          for (const entry of outbox) {
            insert.run(entry.id, worldId, generation, JSON.stringify(entry));
          }
          this.db.exec("COMMIT");
        } catch (error) {
          this.db.exec("ROLLBACK");
          throw error;
        }
      },
      catch: (error) => new HostError(`sqlite commit failed: ${String(error)}`),
    });
  }

  markOutboxDone(worldId: string, requestId: string): Effect.Effect<void, HostError> {
    return Effect.try({
      try: () => {
        const result = this.db
          .prepare("UPDATE outbox SET status = 'done' WHERE world_id = ? AND request_id = ?")
          .run(worldId, requestId) as { changes?: number | bigint };
        if (Number(result.changes ?? 0) === 0) {
          throw new Error(`unknown outbox entry ${requestId}`);
        }
      },
      catch: (error) => new HostError(`sqlite markOutboxDone failed: ${String(error)}`),
    });
  }
}
