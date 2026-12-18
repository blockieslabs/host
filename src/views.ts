import type { Json } from "./types.js";

export interface EntityRef {
  readonly blockie?: string;
  readonly composite?: string;
}

export interface ViewDefinition {
  readonly id: string;
  readonly camera?: Json;
  readonly renderer?: Json;
  readonly entitySet?: readonly EntityRef[];
  readonly grantScope?: Json;
}

export interface PublishedGeneration {
  readonly generation: number;
  readonly viewId: string;
  readonly snapshot: Json;
}

export function entityRefKey(ref: unknown): string | null {
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) return null;
  const record = ref as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 1) {
    if (typeof record.blockie === "string") return `blockie:${record.blockie}`;
    if (typeof record.composite === "string") return `composite:${record.composite}`;
  }
  return null;
}

function endpointEntityKey(endpoint: unknown): string | null {
  if (!endpoint || typeof endpoint !== "object" || Array.isArray(endpoint)) return null;
  const record = endpoint as Record<string, unknown>;
  if (typeof record.blockie === "string") return `blockie:${record.blockie}`;
  if (typeof record.composite === "string") return `composite:${record.composite}`;
  return null;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "bigint") return JSON.stringify({ $bigint: value.toString() });
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]";
  const record = value as Record<string, unknown>;
  return (
    "{" +
    Object.keys(record)
      .sort()
      .map((key) => JSON.stringify(key) + ":" + stableStringify(record[key]))
      .join(",") +
    "}"
  );
}

function jsonEqual(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b);
}

export function viewAllowsEvent(view: ViewDefinition, event: Json): boolean {
  if (!view.grantScope) return true;
  const scope = view.grantScope as Record<string, unknown>;
  if (scope.world === true) return true;
  const endpoint = event?.endpoint;
  if (!endpoint) return false;
  if (Array.isArray(scope.endpoints)) {
    if (scope.endpoints.some((candidate) => jsonEqual(candidate, endpoint))) return true;
  }
  if (Array.isArray(scope.entities)) {
    const endpointKey = endpointEntityKey(endpoint);
    if (
      endpointKey !== null &&
      scope.entities.some((entity) => entityRefKey(entity) === endpointKey)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Project one committed World snapshot for a view (BPR B-16/B-18).
 *
 * This is a query-time filter, never a second World: entities and relationships outside the
 * entity set are removed, Composite internals are filtered to visible children, and policy is
 * not shipped to clients.
 */
export function projectView(snapshot: Json, view: ViewDefinition): Json {
  const allowed: Set<string> | null =
    view.entitySet === undefined
      ? null
      : new Set(
          view.entitySet
            .map(entityRefKey)
            .filter((key): key is string => key !== null),
        );
  const visible = (key: string | null): boolean =>
    allowed === null || (key !== null && allowed.has(key));

  const output: Json = {};
  for (const [key, value] of Object.entries(snapshot as Record<string, Json>)) {
    if (key === "policy") continue;
    if (key === "blockies" && value && typeof value === "object") {
      const filtered: Json = {};
      for (const [id, blockie] of Object.entries(value as Record<string, Json>)) {
        if (visible(`blockie:${id}`)) filtered[id] = structuredClone(blockie);
      }
      output.blockies = filtered;
    } else if (key === "composites" && value && typeof value === "object") {
      const filtered: Json = {};
      for (const [id, composite] of Object.entries(value as Record<string, Json>)) {
        if (!visible(`composite:${id}`)) continue;
        const copy = structuredClone(composite);
        if (Array.isArray(copy.members)) {
          copy.members = copy.members.filter((edge: Json) =>
            visible(entityRefKey(edge?.entity)),
          );
        }
        if (Array.isArray(copy.aliases)) {
          copy.aliases = copy.aliases.filter((alias: Json) =>
            (alias.refs ?? []).every((ref: Json) => {
              const target = ref.blockie
                ? `blockie:${ref.blockie}`
                : ref.composite
                  ? `composite:${ref.composite}`
                  : null;
              return target === null ? ref.fold !== undefined : visible(target);
            }),
          );
        }
        if (Array.isArray(copy.folds)) {
          copy.folds = copy.folds.filter((fold: Json) => {
            if (fold?.select?.kind !== "members") return true;
            return (fold.select.members ?? []).every((ref: Json) =>
              visible(entityRefKey(ref)),
            );
          });
        }
        if (copy.manager && typeof copy.manager.run === "string") {
          const managerRun = snapshot?.runs?.[copy.manager.run];
          const managerHostKey =
            typeof managerRun?.host === "string" ? `blockie:${managerRun.host}` : null;
          if (managerHostKey === null || !visible(managerHostKey)) {
            delete copy.manager;
          }
        }
        if (copy.origin?.memberMap && typeof copy.origin.memberMap === "object") {
          const memberMap: Json = {};
          for (const [nodeId, ref] of Object.entries(copy.origin.memberMap as Json)) {
            if (visible(entityRefKey(ref))) memberMap[nodeId] = ref;
          }
          copy.origin.memberMap = memberMap;
        }
        filtered[id] = copy;
      }
      output.composites = filtered;
    } else if (key === "placements" && value && typeof value === "object") {
      const filtered: Json = {};
      for (const [id, placement] of Object.entries(value as Record<string, Json>)) {
        if (visible(`blockie:${id}`) || visible(`composite:${id}`)) {
          filtered[id] = structuredClone(placement);
        }
      }
      output.placements = filtered;
    } else if (key === "connections" && Array.isArray(value)) {
      output.connections = value.filter((connection: Json) => {
        const fromKey = endpointEntityKey(connection?.from);
        const toKey = endpointEntityKey(connection?.to);
        return visible(fromKey) && visible(toKey);
      });
    } else if (key === "runs" && value && typeof value === "object") {
      const filtered: Json = {};
      for (const [rid, run] of Object.entries(value as Record<string, Json>)) {
        if (!run || typeof run !== "object") continue;
        const hostVisible = visible(
          typeof run.host === "string" ? `blockie:${run.host}` : null,
        );
        if (!hostVisible) continue;
        const copy = structuredClone(run);
        if (copy.grant?.memberSet) {
          copy.grant.memberSet = copy.grant.memberSet.filter((ref: Json) =>
            visible(entityRefKey(ref)),
          );
        }
        filtered[rid] = copy;
      }
      output.runs = filtered;
    } else {
      output[key] = structuredClone(value);
    }
  }
  return output;
}
