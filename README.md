# Blockies Host (A3)

Authoritative host and session loop. The host decides when a transaction starts, owns the
single-writer lock and persistence, filters committed snapshots into views, and hands committed
effects to A2 after commit.

## Contents

- `src/types.ts` — `CorePort`, `CoreOutcome`, `OutboxEntry`, `GenerationStore` contracts.
- `src/store.ts` — atomic generation + outbox stores:
  - `MemoryGenerationStore` for tests/embedded use;
  - `SqliteGenerationStore` on Node's built-in `node:sqlite`, committing the snapshot and all
    outbox entries in one transaction.
- `src/views.ts` — query-time view projection (not a copy): entity-set filtering for Blockies,
  Composites (nested members/aliases/folds/memberMap), placements, connections and runs; policy is
  never sent to clients. `viewAllowsEvent` checks a view's grant scope at the boundary.
- `src/policy-editor.ts` — A3 policy tooling: atomic role/grant edits (`add_role`, `remove_role`,
  `rename_role`, `set_grants`, `add_grant`, `remove_grant`, `set_policy`), strict policy validation
  resolving entities/ports/aliases against the document, and effective-grant/coverage previews.
- `src/host.ts` — single-writer Effect host:
  - `Host.make({ store, core, initialDocument?, principals, views, effectRunner })`
  - initial load or restore from the latest committed generation;
  - `openSession(principal, viewId)` returns a session whose queue starts with the catch-up
    snapshot at the current generation, then receives each committed generation in order;
  - `submitEvent`/`submitFromSession` stamp the authenticated `origin`, check view grant scope
    before calling the core, and serialize through an Effect `Semaphore(1)`;
  - committed generations are persisted atomically (snapshot + outbox) before publication;
  - committed outbox entries run post-commit through `effectRunner`, completions are submitted as
    internal events in later transactions, and terminal completions mark the stored entry done;
  - on restart, pending outbox entries are recovered and dispatched.

## Commands

```sh
pnpm install
pnpm check        # tsc --noEmit && vitest run
```

## Concrete WASM core

`src/wasm-core-port.ts` implements `CorePort` over the Rust `blockies-wasm` handle:

```ts
import { Host } from "@blockies/host";
import { SqliteGenerationStore, WasmCorePort } from "@blockies/host";
import { Effect } from "effect";

const core = WasmCorePort.load();                      // ../core/pkg/blockies_wasm.js or BLOCKIES_WASM_JS
const host = await Effect.runPromise(Host.make({
  store: new SqliteGenerationStore("world.sqlite"),
  core,
  initialDocument,
  principals: { alice: ["operator"] },
  views: [{ id: "all" }],
}));
core.registerStep("proc_worker", (snapshot) =>
  stepEngine.execute(processModule, snapshot),        // @blockies/adapters outcome shape
);
```

`registerStep`, `registerCompute`, `registerReducer`, `grantEffect`, validation diagnostics and
document operations (`saveAs`, `fork`, `instantiate`) are exposed on `WasmCorePort`.

## Notes

- `WasmCorePort` needs the generated bindings (`core/pkg/blockies_wasm.js`); host tests covering it
  are skipped when the bindings are absent and run in CI where `core` is built.
- `FakeCore` keeps host-loop tests independent of Rust.
- The `effectRunner` contract matches A2's `EffectExecutor.execute`.
