import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Host } from "../src/host.js";
import { MemoryGenerationStore } from "../src/store.js";
import type { Json } from "../src/types.js";
import { WasmCorePort } from "../src/wasm-core-port.js";

const here = dirname(fileURLToPath(import.meta.url));
const wasmCandidates = [
  process.env.BLOCKIES_WASM_JS,
  resolve(join(here, "..", "..", "core", "pkg", "blockies_wasm.js")),
  resolve(join(process.cwd(), "core", "pkg", "blockies_wasm.js")),
].filter((candidate): candidate is string => Boolean(candidate));
const wasmPath = wasmCandidates.find((candidate) => existsSync(candidate));
const available = wasmPath !== undefined;

const digest = (char: string) => `sha256:${char.repeat(64)}`;

function minimalWorld(): Json {
  const blueprint = {
    id: "bp_worker",
    version: "1.0.0",
    digest: digest("a"),
    appearance: {
      geometry: { kind: "rect", width: 1, height: 1 },
      renderer: { id: "renderer.test", version: "1", digest: digest("b") },
    },
    state: { type: { kind: "primitive", name: "integer" }, initial: 0 },
    config: {
      type: { kind: "record", properties: {}, additional_properties: false },
      defaults: {},
    },
    ports: [
      {
        id: "work",
        direction: "in",
        kind: "event",
        type: { kind: "record", properties: {}, additional_properties: false },
        claimable: true,
      },
      {
        id: "count",
        direction: "out",
        kind: "value",
        type: { kind: "primitive", name: "integer" },
        producer: "process",
      },
    ],
  };
  const process = {
    id: "proc_worker",
    version: "1.0.0",
    digest: digest("c"),
    stateType: { kind: "primitive", name: "integer" },
    host: { claims: ["work"], reads: [], publishes: ["count"], emits: [] },
    step: { runtime: "quickjs/1", module: digest("d"), export: "step" },
    wake: [{ reason: "inbox" }],
  };
  return {
    protocol: "blockies/0.1",
    id: "world_integration",
    frame: { id: "frame_main", space: "2d" },
    policy: {
      roles: [
        { id: "operator", grants: [{ verb: "deliver", scope: { world: true } }] },
      ],
    },
    definitions: {
      published: { blueprints: [], processes: [], composites: [] },
      embedded: {
        blueprints: [blueprint],
        processes: [process],
        composites: [],
      },
    },
    blockies: {
      host: {
        id: "host",
        blueprint: {
          id: blueprint.id,
          version: blueprint.version,
          digest: blueprint.digest,
        },
        config: {},
        state: 0,
      },
    },
    composites: {},
    placements: {},
    connections: [],
    runs: {
      R: {
        id: "R",
        host: "host",
        definition: { id: process.id, version: process.version, digest: process.digest },
        status: "waiting",
        wait: { reason: "inbox" },
        ack: "unacknowledged",
        state: 0,
        inbox: [],
      },
    },
  };
}

describe.skipIf(!available)("WasmCorePort + Host end-to-end", () => {
  it("runs a registered JS step in the Rust WASM core, persists, publishes and restores", async () => {
    const snapshots: Json[] = [];
    const store = new MemoryGenerationStore();
    const core = WasmCorePort.load(wasmPath);
    const host = await Effect.runPromise(
      Host.make({
        store,
        core,
        initialDocument: minimalWorld(),
        principals: { alice: ["operator"] },
        views: [{ id: "all" }],
      }),
    );

    core.registerStep("proc_worker", (snapshot: Json) => {
      snapshots.push(snapshot);
      return {
        status: "ok",
        result: {
          state: Number(snapshot.state) + 1,
          publish: { count: Number(snapshot.state) + 1 },
          wait: { reason: "inbox" },
        },
        fuelUsed: 0,
      };
    });

    const session = await Effect.runPromise(host.openSession("alice", "all"));
    expect(session.initial.generation).toBe(0);
    expect((await Effect.runPromise(session.next())).generation).toBe(0);

    const outcome = await Effect.runPromise(
      host.submitEvent("alice", {
        id: "evt-1",
        endpoint: { blockie: "host", port: "work" },
        payload: {},
        origin: "spoofed",
      }),
    );
    expect(outcome.status).toBe("committed");
    expect(outcome.generation).toBe(1);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].state).toBe(0);
    expect(snapshots[0].config).toEqual({});
    expect(snapshots[0].inbox).toHaveLength(1);

    const published = await Effect.runPromise(session.next());
    expect(published.generation).toBe(1);
    expect(published.snapshot.runs.R.state).toBe(1);
    expect(published.snapshot.runs.R.status).toBe("waiting");
    expect(published.snapshot.runs.R.inbox).toEqual([]);

    const latest = await Effect.runPromise(store.loadLatest("world"));
    expect(latest?.generation).toBe(1);
    expect(latest?.snapshot.runs.R.state).toBe(1);

    // Restart: new WASM handle restored from the committed generation.
    const core2 = WasmCorePort.load(wasmPath);
    const host2 = await Effect.runPromise(
      Host.make({
        store,
        core: core2,
        principals: { alice: ["operator"] },
        views: [{ id: "all" }],
      }),
    );
    expect(host2.generationNumber()).toBe(1);
    expect(host2.snapshot().runs.R.state).toBe(1);
    core2.registerStep("proc_worker", (snapshot: Json) => ({
      status: "ok",
      result: { state: Number(snapshot.state) + 1, wait: { reason: "inbox" } },
      fuelUsed: 0,
    }));
    const second = await Effect.runPromise(
      host2.submitEvent("alice", {
        id: "evt-2",
        endpoint: { blockie: "host", port: "work" },
        payload: {},
      }),
    );
    expect(second.status).toBe("committed");
    expect(second.generation).toBe(2);
    const session2 = await Effect.runPromise(host2.openSession("alice", "all"));
    expect(session2.initial.generation).toBe(2);
    expect(session2.initial.snapshot.runs.R.state).toBe(2);
  });

  it("uses the WASM schema and authority checks for rejections", async () => {
    const core = WasmCorePort.load(wasmPath);
    const bad = minimalWorld();
    delete bad.frame;
    expect(() => core.load(bad)).toThrow();
    const store = new MemoryGenerationStore();
    const core2 = WasmCorePort.load(wasmPath);
    const host = await Effect.runPromise(
      Host.make({
        store,
        core: core2,
        initialDocument: minimalWorld(),
        principals: { stranger: [] },
        views: [{ id: "all" }],
      }),
    );
    core2.registerStep("proc_worker", (snapshot: Json) => ({
      status: "ok",
      result: { state: Number(snapshot.state) + 1, wait: { reason: "inbox" } },
      fuelUsed: 0,
    }));
    const rejected = await Effect.runPromise(
      host.submitEvent("stranger", {
        id: "evt-deny",
        endpoint: { blockie: "host", port: "work" },
        payload: {},
      }),
    );
    expect(rejected.status).toBe("rejected");
    expect(rejected.generation).toBe(0);
  });
});
