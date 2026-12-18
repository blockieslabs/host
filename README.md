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

## Notes

- `CorePort` is the seam for the A1 WASM handle (`blockies-wasm`) or the TS oracle engine; tests in
  this repo use `FakeCore` to exercise the host loop independently.
- The `effectRunner` contract matches A2's `EffectExecutor.execute`; wiring the adapter package
  and `blockies-wasm` into a concrete `CorePort` is the next integration step.
