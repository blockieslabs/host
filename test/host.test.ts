import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { Host } from "../src/host.js";
import { MemoryGenerationStore } from "../src/store.js";
import { projectView, viewAllowsEvent, type ViewDefinition } from "../src/views.js";
import type { Json } from "../src/types.js";
import { FakeCore } from "./fake-core.js";

const initialWorld = (): Json => ({
  protocol: "blockies/0.1",
  id: "world_test",
  frame: { id: "frame_main", space: "2d" },
  policy: { roles: [{ id: "operator", grants: [{ verb: "deliver", scope: { world: true } }] }] },
  blockies: {
    a: { id: "a", state: 0 },
    b: { id: "b", state: 0 },
    c: { id: "c", state: 0 },
  },
  composites: {
    C: {
      id: "C",
      members: [
        { entity: { blockie: "a" }, role: "brain" },
        { entity: { blockie: "b" }, role: "member" },
      ],
      aliases: [
        { id: "public", refs: [{ blockie: "a", port: "out" }] },
        { id: "hidden", refs: [{ blockie: "b", port: "out" }] },
      ],
      folds: [],
    },
  },
  placements: { a: { transform: {} }, c: { transform: {} } },
  connections: [
    { id: "c1", from: { blockie: "a", port: "out" }, to: { blockie: "c", port: "in" } },
  ],
  runs: {
    Ra: { id: "Ra", host: "a", grant: { composite: "C", epoch: 1, memberSet: [{ blockie: "a" }, { blockie: "b" }] } },
    Rc: { id: "Rc", host: "c" },
  },
});

const operatorView: ViewDefinition = {
  id: "operator-view",
  entitySet: [{ blockie: "a" }, { blockie: "b" }, { blockie: "c" }],
};

const audienceView: ViewDefinition = {
  id: "audience-view",
  entitySet: [{ blockie: "a" }, { composite: "C" }],
  grantScope: { endpoints: [{ composite: "C", alias: "public" }] },
};

describe("view projection", () => {
  it("filters entities, nested composite children, aliases, placements, connections and runs", () => {
    const projected = projectView(initialWorld(), audienceView);
    expect(Object.keys(projected.blockies)).toEqual(["a"]);
    expect(Object.keys(projected.composites)).toEqual(["C"]);
    expect(projected.composites.C.members.map((e: Json) => e.entity)).toEqual([
      { blockie: "a" },
    ]);
    expect(projected.composites.C.aliases.map((a: Json) => a.id)).toEqual(["public"]);
    expect(projected.placements).toEqual({ a: { transform: {} } });
    expect(projected.connections).toEqual([]);
    expect(Object.keys(projected.runs)).toEqual(["Ra"]);
    expect(projected.runs.Ra.grant.memberSet).toEqual([{ blockie: "a" }]);
    expect(projected.policy).toBeUndefined();
    const text = JSON.stringify(projected);
    expect(text).not.toContain('"c"');
    expect(text).not.toContain("hidden");
  });

  it("checks view grant scopes against event endpoints", () => {
    expect(
      viewAllowsEvent(audienceView, { endpoint: { composite: "C", alias: "public" } }),
    ).toBe(true);
    expect(
      viewAllowsEvent(audienceView, { endpoint: { composite: "C", alias: "hidden" } }),
    ).toBe(false);
    expect(viewAllowsEvent(operatorView, { endpoint: { blockie: "a", port: "in" } })).toBe(true);
  });
});

describe("Host session loop", () => {
  it("commits, persists, publishes ordered filtered generations, and stamps the principal", async () => {
    const store = new MemoryGenerationStore();
    const core = new FakeCore();
    const host = await Effect.runPromise(
      Host.make({
        store,
        core,
        initialDocument: initialWorld(),
        principals: { alice: ["operator"], audience: [] },
        views: [operatorView, audienceView],
      }),
    );
    expect(host.generationNumber()).toBe(0);
    const audience = await Effect.runPromise(host.openSession("audience", "audience-view"));
    const operator = await Effect.runPromise(host.openSession("alice", "operator-view"));

    expect(audience.initial.generation).toBe(0);
    expect(Object.keys(audience.initial.snapshot.blockies)).toEqual(["a"]);
    expect(Object.keys(operator.initial.snapshot.blockies)).toEqual(["a", "b", "c"]);
    // The first stream item is the catch-up snapshot at the current generation.
    expect((await Effect.runPromise(audience.next())).generation).toBe(0);
    expect((await Effect.runPromise(operator.next())).generation).toBe(0);

    const outcome = await Effect.runPromise(
      host.submitEvent("alice", { id: "e1", endpoint: { blockie: "a", port: "in" }, value: 1 }),
    );
    expect(outcome.status).toBe("committed");
    expect(outcome.generation).toBe(1);
    expect(core.lastOrigin).toBe("alice");
    expect([...(core.lastRoles ?? [])]).toEqual(["operator"]);

    const audienceNext = await Effect.runPromise(audience.next());
    expect(audienceNext.generation).toBe(1);
    expect(audienceNext.snapshot.value).toBe(1);
    expect(Object.keys(audienceNext.snapshot.blockies)).toEqual(["a"]);
    const operatorNext = await Effect.runPromise(operator.next());
    expect(operatorNext.generation).toBe(1);
    expect(operatorNext.snapshot.value).toBe(1);

    const latest = await Effect.runPromise(store.loadLatest("world"));
    expect(latest?.generation).toBe(1);
    expect(latest?.snapshot.value).toBe(1);
    expect(host.generationNumber()).toBe(1);
  });

  it("enforces view grant scope at the host boundary before calling the core", async () => {
    const core = new FakeCore();
    const host = await Effect.runPromise(
      Host.make({
        store: new MemoryGenerationStore(),
        core,
        initialDocument: initialWorld(),
        principals: { audience: ["operator"] },
        views: [audienceView],
      }),
    );
    const session = await Effect.runPromise(host.openSession("audience", "audience-view"));
    const denied = await Effect.runPromise(
      host.submitFromSession(session.id, {
        id: "bad",
        endpoint: { blockie: "a", port: "in" },
        value: 99,
      }),
    );
    expect(denied.status).toBe("rejected");
    expect(denied.diagnostics[0].code).toBe("E_AUTHORITY");
    expect(core.generation).toBe(0);
    const allowed = await Effect.runPromise(
      host.submitFromSession(session.id, {
        id: "ok",
        endpoint: { composite: "C", alias: "public" },
        value: 5,
      }),
    );
    expect(allowed.status).toBe("committed");
    expect(allowed.generation).toBe(1);
  });

  it("restores the latest committed generation on restart and keeps sessions catch-up", async () => {
    const store = new MemoryGenerationStore();
    const core1 = new FakeCore();
    const options = {
      store,
      initialDocument: initialWorld(),
      principals: { alice: ["operator"] },
      views: [operatorView],
    };
    const host1 = await Effect.runPromise(Host.make({ ...options, core: core1 }));
    await Effect.runPromise(
      host1.submitEvent("alice", { id: "e1", endpoint: { blockie: "a", port: "in" }, value: 42 }),
    );
    const core2 = new FakeCore();
    const host2 = await Effect.runPromise(Host.make({ ...options, core: core2 }));
    expect(core2.restored).not.toBeNull();
    expect(host2.generationNumber()).toBe(1);
    expect(host2.snapshot().value).toBe(42);
    const session = await Effect.runPromise(host2.openSession("alice", "operator-view"));
    expect(session.initial.generation).toBe(1);
    expect(session.initial.snapshot.value).toBe(42);
  });

  it("dispatches committed outbox entries post-commit and commits completions in a later generation", async () => {
    const store = new MemoryGenerationStore();
    const core = new FakeCore();
    const seen: string[] = [];
    let activeCount = 0;
    const host = await Effect.runPromise(
      Host.make({
        store,
        core,
        initialDocument: initialWorld(),
        principals: { alice: ["operator"] },
        views: [operatorView],
        effectRunner: {
          execute: (entry) =>
            Effect.sync(() => {
              activeCount += 1;
              seen.push(entry.idempotencyKey);
              activeCount -= 1;
              return { requestId: entry.id, status: "ok" as const, value: true };
            }),
        },
      }),
    );
    const session = await Effect.runPromise(host.openSession("alice", "operator-view"));
    const outcome = await Effect.runPromise(
      host.submitEvent("alice", {
        id: "e1",
        endpoint: { blockie: "a", port: "in" },
        value: "pay",
        effect: true,
      }),
    );
    expect(outcome.status).toBe("committed");
    expect(seen).toEqual(["pay-1"]);
    expect(core.internalEvents).toHaveLength(1);
    expect(core.internalEvents[0].effectRequest).toBe("eff-1");
    expect(core.snapshot().completed).toEqual(["eff-1"]);
    expect(host.generationNumber()).toBe(2);
    expect(activeCount).toBe(0);

    const initial = await Effect.runPromise(session.next());
    expect(initial.generation).toBe(0);
    let first = await Effect.runPromise(session.next());
    let second = await Effect.runPromise(session.next());
    if (first.generation > second.generation) [first, second] = [second, first];
    expect([first.generation, second.generation]).toEqual([1, 2]);
    expect(second.snapshot.completed).toEqual(["eff-1"]);

    const latest = await Effect.runPromise(store.loadLatest("world"));
    expect(latest?.generation).toBe(2);
    const pending = await Effect.runPromise(store.pendingOutbox("world"));
    expect(pending).toEqual([]);
  });

  it("recovers pending outbox entries after a restart", async () => {
    const store = new MemoryGenerationStore();
    // Simulate a crash after committing generation 1 with an outbox entry, before dispatch.
    await Effect.runPromise(
      store.commit("world", 0, { ...initialWorld(), __generation: 0 }, []),
    );
    await Effect.runPromise(
      store.commit("world", 1, { ...initialWorld(), value: "pending", __generation: 1 }, [
        {
          id: "eff-9",
          run: "R1",
          host: "host",
          name: "payment.authorize",
          request: "100",
          idempotencyKey: "recover-key",
          completionPort: "payment_result",
          status: "pending",
        },
      ]),
    );
    const core = new FakeCore();
    const seen: string[] = [];
    const host = await Effect.runPromise(
      Host.make({
        store,
        core,
        principals: { alice: ["operator"] },
        effectRunner: {
          execute: (entry) =>
            Effect.sync(() => {
              seen.push(entry.idempotencyKey);
              return { requestId: entry.id, status: "ok" as const, value: true };
            }),
        },
      }),
    );
    expect(seen).toEqual(["recover-key"]);
    expect(host.generationNumber()).toBe(2);
    expect(core.snapshot().completed).toEqual(["eff-9"]);
    const pending = await Effect.runPromise(store.pendingOutbox("world"));
    expect(pending).toEqual([]);
  });

  it("serializes concurrent submissions under the single-writer lock", async () => {
    const store = new MemoryGenerationStore();
    const core = new FakeCore();
    const host = await Effect.runPromise(
      Host.make({
        store,
        core,
        initialDocument: initialWorld(),
        principals: { alice: ["operator"] },
      }),
    );
    const outcomes = await Effect.runPromise(
      Effect.all(
        [1, 2, 3, 4, 5].map((n) =>
          host.submitEvent("alice", {
            id: `e${n}`,
            endpoint: { blockie: "a", port: "in" },
            value: n,
          }),
        ),
        { concurrency: "unbounded" },
      ),
    );
    expect(outcomes.map((outcome) => outcome.generation).sort((a, b) => a - b)).toEqual([
      1, 2, 3, 4, 5,
    ]);
    const latest = await Effect.runPromise(store.loadLatest("world"));
    expect(latest?.generation).toBe(5);
  });
});
