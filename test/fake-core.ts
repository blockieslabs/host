import {
  type CoreOutcome,
  type CorePort,
  type Json,
  type OutboxEntry,
} from "../src/types.js";

export class FakeCore implements CorePort {
  doc: Json = {};
  generation = 0;
  lastRoles: ReadonlySet<string> | null = null;
  lastOrigin: string | null = null;
  restored: Json | null = null;
  loaded: Json | null = null;
  internalEvents: Json[] = [];

  load(document: Json): void {
    this.loaded = structuredClone(document);
    this.doc = structuredClone(document);
    this.generation = 0;
  }

  restore(snapshot: Json, generation?: number): void {
    this.restored = structuredClone(snapshot);
    this.doc = structuredClone(snapshot);
    this.generation =
      generation ??
      (typeof this.doc.__generation === "number" ? this.doc.__generation : 0);
  }

  snapshot(): Json {
    return structuredClone(this.doc);
  }

  submitEvent(event: Json, roles: ReadonlySet<string>): CoreOutcome {
    this.lastRoles = new Set(roles);
    this.lastOrigin = typeof event.origin === "string" ? event.origin : null;
    return this.apply(event, false);
  }

  submitInternalEvent(event: Json): CoreOutcome {
    this.internalEvents.push(structuredClone(event));
    return this.apply(event, true);
  }

  private apply(event: Json, internal: boolean): CoreOutcome {
    if (event.value !== undefined) this.doc.value = structuredClone(event.value);
    if (internal && event.effectRequest) {
      this.doc.completed = [...(this.doc.completed ?? []), event.effectRequest];
    }
    this.generation += 1;
    this.doc.__generation = this.generation;
    const outbox: OutboxEntry[] =
      !internal && event.effect
        ? [
            {
              id: "eff-1",
              run: "R1",
              host: "host",
              name: "payment.authorize",
              request: event.value ?? "100",
              idempotencyKey: "pay-1",
              completionPort: "payment_result",
              status: "pending",
            },
          ]
        : [];
    return {
      status: "committed",
      generation: this.generation,
      diagnostics: [],
      trace: [],
      outbox,
    };
  }

  deliverEffectCompletion(
    request: Json,
    completion: {
      readonly status: "ok" | "error";
      readonly value?: Json;
      readonly error?: string;
    },
  ): CoreOutcome {
    const payload: Json = {
      effect: request.name,
      request: request.id,
      status: completion.status,
    };
    if (completion.status === "ok" && completion.value !== undefined) {
      payload.value = completion.value;
    }
    if (completion.error !== undefined) payload.error = completion.error;
    return this.submitInternalEvent({
      id: `effdone-${request.id}`,
      endpoint: { blockie: request.host, port: request.completionPort },
      payload,
      origin: "effect-executor",
      effectRequest: request.id,
    });
  }

  nextTransaction(): CoreOutcome | null {
    return null;
  }
}
