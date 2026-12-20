import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CoreOutcome, CorePort, Json, OutboxEntry } from "./types.js";

export interface WasmWorldHandle {
  generation(): number;
  snapshot(): string;
  validate(): string;
  schema_errors(): string;
  export(): string;
  save_as(composite_id: string, definition_id: string): void;
  fork(composite_id: string): void;
  instantiate(definition_ref_json: string, placement_json?: string | null): string;
  submit_event(event_json: string, roles_json: string, owner: boolean): string;
  submit_internal_event(event_json: string): string;
  deliver_effect_completion(
    request_json: string,
    status: string,
    value_json: string,
    error?: string | null,
  ): string;
  next_transaction(): string | undefined;
  take_outbox(): string;
  grant_effect(name: string): void;
  register_step(process_id: string, callback: (snapshotJson: string) => string): void;
  register_compute(
    blueprint_id: string,
    callback: (stateJson: string, configJson: string, inputsJson: string) => string,
  ): void;
  register_reducer(
    blueprint_id: string,
    callback: (stateJson: string, configJson: string, eventJson: string) => string,
  ): void;
  free?(): void;
}

export interface WasmBindings {
  WorldHandle: {
    load(document_json: string): WasmWorldHandle;
    restore(document_json: string, generation: number): WasmWorldHandle;
  };
}

export type StepAdapterOutcome =
  | { readonly status: "ok"; readonly result: Json; readonly fuelUsed?: number }
  | { readonly status: "invalid"; readonly error: string; readonly fuelUsed?: number }
  | { readonly status: "failed"; readonly error: string; readonly fuelUsed?: number }
  | { readonly status: "yielded"; readonly fuelUsed?: number };

function locateModule(): string {
  const override = process.env.BLOCKIES_WASM_JS;
  if (override && existsSync(override)) return resolve(override);
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, "..", "..", "core", "pkg", "blockies_wasm.js"),
    join(here, "..", "..", "..", "core", "pkg", "blockies_wasm.js"),
    join(process.cwd(), "..", "core", "pkg", "blockies_wasm.js"),
    join(process.cwd(), "core", "pkg", "blockies_wasm.js"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    "cannot locate blockies_wasm.js (set BLOCKIES_WASM_JS or build core/pkg)",
  );
}

/** Concrete A1 CorePort backed by the Rust `blockies-wasm` handle. */
export class WasmCorePort implements CorePort {
  private handle: WasmWorldHandle | null = null;
  private readonly bindings: WasmBindings;

  constructor(bindings: WasmBindings) {
    this.bindings = bindings;
  }

  static load(modulePath?: string): WasmCorePort {
    const path = modulePath ? resolve(modulePath) : locateModule();
    const require = createRequire(import.meta.url);
    const bindings = require(path) as WasmBindings;
    return new WasmCorePort(bindings);
  }

  private requireHandle(): WasmWorldHandle {
    if (!this.handle) throw new Error("wasm core handle is not loaded");
    return this.handle;
  }

  load(document: Json): void {
    this.handle = this.bindings.WorldHandle.load(JSON.stringify(document));
  }

  restore(snapshot: Json, generation = 0): void {
    this.handle = this.bindings.WorldHandle.restore(JSON.stringify(snapshot), generation);
  }

  snapshot(): Json {
    return JSON.parse(this.requireHandle().snapshot()) as Json;
  }

  saveAs(compositeId: string, definitionId: string): void {
    this.requireHandle().save_as(compositeId, definitionId);
  }

  fork(compositeId: string): void {
    this.requireHandle().fork(compositeId);
  }

  instantiate(definitionRef: Json, placement?: Json): string {
    return this.requireHandle().instantiate(
      JSON.stringify(definitionRef),
      placement === undefined ? null : JSON.stringify(placement),
    );
  }

  validateDiagnostics(): Json[] {
    return JSON.parse(this.requireHandle().validate()) as Json[];
  }

  schemaDiagnostics(): Json[] {
    return JSON.parse(this.requireHandle().schema_errors()) as Json[];
  }

  grantEffect(name: string): void {
    this.requireHandle().grant_effect(name);
  }

  registerStep(
    processId: string,
    execute: (snapshot: Json) => StepAdapterOutcome,
  ): void {
    this.requireHandle().register_step(processId, (snapshotJson) =>
      JSON.stringify(execute(JSON.parse(snapshotJson))),
    );
  }

  registerCompute(
    blueprintId: string,
    execute: (state: Json, config: Json, inputs: Json) => Json,
  ): void {
    this.requireHandle().register_compute(blueprintId, (stateJson, configJson, inputsJson) =>
      JSON.stringify(
        execute(JSON.parse(stateJson), JSON.parse(configJson), JSON.parse(inputsJson)),
      ),
    );
  }

  registerReducer(
    blueprintId: string,
    execute: (state: Json, config: Json, event: Json) => [Json, Json[]],
  ): void {
    this.requireHandle().register_reducer(
      blueprintId,
      (stateJson, configJson, eventJson) =>
        JSON.stringify(execute(JSON.parse(stateJson), JSON.parse(configJson), JSON.parse(eventJson))),
    );
  }

  submitEvent(event: Json, roles: ReadonlySet<string>): CoreOutcome {
    const handle = this.requireHandle();
    const raw = JSON.parse(
      handle.submit_event(JSON.stringify(event), JSON.stringify([...roles]), false),
    ) as Json;
    return this.withOutbox(raw);
  }

  submitInternalEvent(event: Json): CoreOutcome {
    const handle = this.requireHandle();
    const raw = JSON.parse(handle.submit_internal_event(JSON.stringify(event))) as Json;
    return this.withOutbox(raw);
  }

  deliverEffectCompletion(
    request: Json,
    completion: {
      readonly status: "ok" | "error";
      readonly value?: Json;
      readonly error?: string;
    },
  ): CoreOutcome {
    const handle = this.requireHandle();
    const raw = JSON.parse(
      handle.deliver_effect_completion(
        JSON.stringify(request),
        completion.status,
        JSON.stringify(completion.value ?? null),
        completion.error ?? null,
      ),
    ) as Json;
    return this.withOutbox(raw);
  }

  nextTransaction(): CoreOutcome | null {
    const handle = this.requireHandle();
    const text = handle.next_transaction();
    if (text === undefined) return null;
    return this.withOutbox(JSON.parse(text) as Json);
  }

  private withOutbox(raw: Json): CoreOutcome {
    const outbox = JSON.parse(this.requireHandle().take_outbox()) as OutboxEntry[];
    return {
      status: raw.status,
      generation: raw.generation,
      diagnostics: raw.diagnostics ?? [],
      trace: raw.trace ?? [],
      outbox: raw.status === "committed" ? outbox : [],
    };
  }
}
