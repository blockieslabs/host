import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryGenerationStore, SqliteGenerationStore } from "../src/store.js";
import type { OutboxEntry } from "../src/types.js";

const outbox: OutboxEntry = {
  id: "eff-1",
  run: "R1",
  host: "host",
  name: "payment.authorize",
  request: "100",
  idempotencyKey: "pay-1",
  completionPort: "payment_result",
  status: "pending",
};

describe("generation stores", () => {
  it("MemoryGenerationStore commits atomically and tracks outbox status", async () => {
    const store = new MemoryGenerationStore();
    await Effect.runPromise(store.commit("world", 0, { value: 0 }, []));
    await Effect.runPromise(store.commit("world", 1, { value: 1 }, [outbox]));
    expect((await Effect.runPromise(store.loadLatest("world")))?.generation).toBe(1);
    expect(await Effect.runPromise(store.pendingOutbox("world"))).toHaveLength(1);
    await Effect.runPromise(store.markOutboxDone("world", "eff-1"));
    expect(await Effect.runPromise(store.pendingOutbox("world"))).toEqual([]);
    const duplicateGeneration = await Effect.runPromiseExit(
      store.commit("world", 1, { value: 99 }, []),
    );
    expect(duplicateGeneration._tag).toBe("Failure");
    expect((await Effect.runPromise(store.loadLatest("world")))?.snapshot.value).toBe(1);
  });

  it("MemoryGenerationStore rolls back a commit if an outbox id collides", async () => {
    const store = new MemoryGenerationStore();
    await Effect.runPromise(store.commit("world", 1, { value: 1 }, [outbox]));
    const collision = await Effect.runPromiseExit(
      store.commit("world", 2, { value: 2 }, [outbox]),
    );
    expect(collision._tag).toBe("Failure");
    expect((await Effect.runPromise(store.loadLatest("world")))?.generation).toBe(1);
    expect(await Effect.runPromise(store.pendingOutbox("world"))).toHaveLength(1);
  });

  it("SqliteGenerationStore persists, rewinds, recovers and commits atomically", async () => {
    const dir = mkdtempSync(join(tmpdir(), "blockies-host-"));
    const path = join(dir, "world.sqlite");
    try {
      const store = new SqliteGenerationStore(path);
      await Effect.runPromise(store.commit("world", 0, { value: 0 }, []));
      await Effect.runPromise(store.commit("world", 1, { value: 1 }, [outbox]));
      expect((await Effect.runPromise(store.loadLatest("world")))?.generation).toBe(1);
      expect(await Effect.runPromise(store.pendingOutbox("world"))).toHaveLength(1);
      store.close();

      const reopened = new SqliteGenerationStore(path);
      const latest = await Effect.runPromise(reopened.loadLatest("world"));
      expect(latest?.generation).toBe(1);
      expect(latest?.snapshot.value).toBe(1);
      expect(latest?.outbox).toHaveLength(1);
      expect(await Effect.runPromise(reopened.pendingOutbox("world"))).toHaveLength(1);

      // Duplicate outbox id must roll back the generation insert too.
      const collision = await Effect.runPromiseExit(
        reopened.commit("world", 2, { value: 2 }, [outbox]),
      );
      expect(collision._tag).toBe("Failure");
      expect((await Effect.runPromise(reopened.loadLatest("world")))?.generation).toBe(1);

      await Effect.runPromise(reopened.markOutboxDone("world", "eff-1"));
      expect(await Effect.runPromise(reopened.pendingOutbox("world"))).toEqual([]);
      await Effect.runPromise(reopened.commit("world", 2, { value: 2 }, []));
      expect((await Effect.runPromise(reopened.loadLatest("world")))?.generation).toBe(2);
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
