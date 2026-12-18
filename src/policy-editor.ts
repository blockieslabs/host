/**
 * A3 World policy editor.
 *
 * Pure, non-mutating editing of `policy.roles` with strict validation against the World
 * document (schema shapes plus entity/endpoint resolution). No command is partially applied:
 * a failed edit returns diagnostics and leaves the caller's document untouched.
 */

import type { Json } from "./types.js";

export const VERBS = ["deliver", "read", "mutate", "run"] as const;
export type Verb = (typeof VERBS)[number];

export interface PolicyIssue {
  readonly code: string;
  readonly message: string;
  readonly path: string;
}

export type PolicyCommand =
  | { readonly op: "set_policy"; readonly policy: Json }
  | { readonly op: "add_role"; readonly role: Json }
  | { readonly op: "remove_role"; readonly roleId: string }
  | { readonly op: "rename_role"; readonly roleId: string; readonly newId: string }
  | { readonly op: "set_grants"; readonly roleId: string; readonly grants: readonly Json[] }
  | { readonly op: "add_grant"; readonly roleId: string; readonly grant: Json }
  | { readonly op: "remove_grant"; readonly roleId: string; readonly index: number };

export interface PolicyEditResult {
  readonly ok: boolean;
  readonly document?: Json;
  readonly policy?: Json;
  readonly issues: readonly PolicyIssue[];
}

function issue(code: string, message: string, path: string): PolicyIssue {
  return { code, message, path };
}

function isObject(value: unknown): value is Record<string, Json> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 128;
}

function entityKey(ref: unknown): string | null {
  if (!isObject(ref)) return null;
  const keys = Object.keys(ref);
  if (keys.length === 1) {
    if (isId(ref.blockie)) return `blockie:${ref.blockie}`;
    if (isId(ref.composite)) return `composite:${ref.composite}`;
  }
  return null;
}

function endpointKey(endpoint: unknown): string | null {
  if (!isObject(endpoint)) return null;
  const keys = Object.keys(endpoint);
  if (keys.length === 2 && keys.includes("blockie") && keys.includes("port")) {
    if (isId(endpoint.blockie) && isId(endpoint.port)) {
      return `blockie:${endpoint.blockie}\u0000${endpoint.port}`;
    }
    return null;
  }
  if (keys.length === 2 && keys.includes("composite") && keys.includes("alias")) {
    if (isId(endpoint.composite) && isId(endpoint.alias)) {
      return `composite:${endpoint.composite}\u0000${endpoint.alias}`;
    }
    return null;
  }
  return null;
}

function stable(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "bigint") return JSON.stringify({ $bigint: value.toString() });
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
  const record = value as Record<string, unknown>;
  return (
    "{" +
    Object.keys(record)
      .sort()
      .map((key) => JSON.stringify(key) + ":" + stable(record[key]))
      .join(",") +
    "}"
  );
}

function findBlueprint(document: Json, ref: Json): Json | null {
  const embedded = document?.definitions?.embedded;
  const published = document?.definitions?.published;
  const lists = [
    ...(Array.isArray(embedded?.blueprints) ? embedded.blueprints : []),
    ...(Array.isArray(published?.blueprints) ? published.blueprints : []),
  ];
  return (
    lists.find(
      (blueprint: Json) =>
        blueprint?.id === ref?.id &&
        blueprint?.version === ref?.version &&
        blueprint?.digest === ref?.digest,
    ) ?? null
  );
}

function checkEntityRef(document: Json, ref: unknown, path: string, issues: PolicyIssue[]): void {
  const key = entityKey(ref);
  if (key === null) {
    issues.push(issue("E_SCHEMA", "entity scope entry must be {blockie} or {composite}", path));
    return;
  }
  const [kind, id] = key.split(":") as [string, string];
  if (kind === "blockie") {
    if (!isObject(document?.blockies?.[id])) {
      issues.push(issue("E_REF", `entity scope names missing Blockie ${id}`, path));
    }
  } else if (!isObject(document?.composites?.[id])) {
    issues.push(issue("E_REF", `entity scope names missing Composite ${id}`, path));
  }
}

function checkEndpoint(document: Json, endpoint: unknown, path: string, issues: PolicyIssue[]): void {
  const key = endpointKey(endpoint);
  if (key === null) {
    issues.push(
      issue("E_SCHEMA", "endpoint must be {blockie, port} or {composite, alias}", path),
    );
    return;
  }
  const record = endpoint as Record<string, string>;
  if (record.blockie !== undefined) {
    const blockie = document?.blockies?.[record.blockie];
    if (!isObject(blockie)) {
      issues.push(issue("E_REF", `endpoint names missing Blockie ${record.blockie}`, path));
      return;
    }
    const blueprint = findBlueprint(document, blockie.blueprint);
    if (!blueprint) {
      issues.push(
        issue("E_UNRESOLVED", `Blockie ${record.blockie} blueprint does not resolve`, path),
      );
      return;
    }
    const port = (Array.isArray(blueprint.ports) ? blueprint.ports : []).find(
      (candidate: Json) => candidate?.id === record.port,
    );
    if (!port) {
      issues.push(
        issue(
          "E_REF",
          `endpoint names undeclared port ${record.port} on Blockie ${record.blockie}`,
          path,
        ),
      );
    }
  } else {
    const composite = document?.composites?.[record.composite!];
    if (!isObject(composite)) {
      issues.push(issue("E_REF", `endpoint names missing Composite ${record.composite}`, path));
      return;
    }
    const alias = (Array.isArray(composite.aliases) ? composite.aliases : []).find(
      (candidate: Json) => candidate?.id === record.alias,
    );
    if (!alias) {
      issues.push(
        issue(
          "E_REF",
          `endpoint names missing alias ${record.alias} on Composite ${record.composite}`,
          path,
        ),
      );
    }
  }
}

function checkScope(document: Json, scope: unknown, path: string, issues: PolicyIssue[]): void {
  if (!isObject(scope)) {
    issues.push(issue("E_SCHEMA", "grant scope must be an object", path));
    return;
  }
  const keys = Object.keys(scope);
  if (keys.length !== 1) {
    issues.push(issue("E_SCHEMA", "grant scope must use exactly one scope form", path));
    return;
  }
  if ("world" in scope) {
    if (scope.world !== true) {
      issues.push(issue("E_SCHEMA", "world scope must be true", path));
    }
    return;
  }
  if ("entities" in scope) {
    const entities = scope.entities;
    if (!Array.isArray(entities) || entities.length === 0) {
      issues.push(issue("E_SCHEMA", "entities scope must be a non-empty array", path));
      return;
    }
    entities.forEach((entity, index) =>
      checkEntityRef(document, entity, `${path}/entities/${index}`, issues),
    );
    return;
  }
  if ("endpoints" in scope) {
    const endpoints = scope.endpoints;
    if (!Array.isArray(endpoints) || endpoints.length === 0) {
      issues.push(issue("E_SCHEMA", "endpoints scope must be a non-empty array", path));
      return;
    }
    endpoints.forEach((endpoint, index) =>
      checkEndpoint(document, endpoint, `${path}/endpoints/${index}`, issues),
    );
    return;
  }
  issues.push(issue("E_SCHEMA", "grant scope must be world, entities, or endpoints", path));
}

function checkGrant(document: Json, grant: unknown, path: string, issues: PolicyIssue[]): void {
  if (!isObject(grant)) {
    issues.push(issue("E_SCHEMA", "grant must be an object", path));
    return;
  }
  const extra = Object.keys(grant).filter((key) => key !== "verb" && key !== "scope");
  if (extra.length > 0) {
    issues.push(issue("E_SCHEMA", `grant has unknown field ${extra[0]}`, path));
  }
  if (!(VERBS as readonly string[]).includes(grant.verb)) {
    issues.push(issue("E_SCHEMA", `unknown grant verb ${String(grant.verb)}`, `${path}/verb`));
  }
  if (!("scope" in grant)) {
    issues.push(issue("E_SCHEMA", "grant is missing scope", `${path}/scope`));
  } else {
    checkScope(document, grant.scope, `${path}/scope`, issues);
  }
}

export function validatePolicy(document: Json, policy: unknown): PolicyIssue[] {
  const issues: PolicyIssue[] = [];
  if (!isObject(policy)) {
    return [issue("E_SCHEMA", "policy must be an object", "/policy")];
  }
  for (const key of Object.keys(policy)) {
    if (key !== "roles") issues.push(issue("E_SCHEMA", `policy has unknown field ${key}`, "/policy"));
  }
  if (!Array.isArray(policy.roles)) {
    issues.push(issue("E_SCHEMA", "policy.roles must be an array", "/policy/roles"));
    return issues;
  }
  const seen = new Set<string>();
  policy.roles.forEach((role: Json, index: number) => {
    const path = `/policy/roles/${index}`;
    if (!isObject(role)) {
      issues.push(issue("E_SCHEMA", "role must be an object", path));
      return;
    }
    const extra = Object.keys(role).filter((key) => key !== "id" && key !== "grants");
    if (extra.length > 0) {
      issues.push(issue("E_SCHEMA", `role has unknown field ${extra[0]}`, path));
    }
    if (!isId(role.id)) {
      issues.push(issue("E_SCHEMA", "role id must be a non-empty string (max 128)", `${path}/id`));
    } else if (seen.has(role.id)) {
      issues.push(issue("E_REF", `duplicate role id ${role.id}`, `${path}/id`));
    } else {
      seen.add(role.id);
    }
    if (!Array.isArray(role.grants)) {
      issues.push(issue("E_SCHEMA", "role.grants must be an array", `${path}/grants`));
      return;
    }
    role.grants.forEach((grant: Json, grantIndex: number) =>
      checkGrant(document, grant, `${path}/grants/${grantIndex}`, issues),
    );
  });
  return issues;
}

function findRole(policy: Json, roleId: string): Json | null {
  if (!Array.isArray(policy?.roles)) return null;
  return policy.roles.find((role: Json) => role?.id === roleId) ?? null;
}

function applyCommand(document: Json, command: PolicyCommand, issues: PolicyIssue[]): void {
  if (!isObject(document.policy)) document.policy = { roles: [] };
  const policy = document.policy;
  if (!Array.isArray(policy.roles)) {
    issues.push(issue("E_SCHEMA", "policy.roles must be an array", "/policy/roles"));
    return;
  }
  switch (command.op) {
    case "set_policy":
      document.policy = structuredClone(command.policy);
      return;
    case "add_role":
      policy.roles.push(structuredClone(command.role));
      return;
    case "remove_role": {
      const index = policy.roles.findIndex((role: Json) => role?.id === command.roleId);
      if (index === -1) {
        issues.push(issue("E_UNKNOWN_ROLE", `unknown role ${command.roleId}`, "/policy"));
        return;
      }
      policy.roles.splice(index, 1);
      return;
    }
    case "rename_role": {
      const role = findRole(policy, command.roleId);
      if (!role) {
        issues.push(issue("E_UNKNOWN_ROLE", `unknown role ${command.roleId}`, "/policy"));
        return;
      }
      role.id = command.newId;
      return;
    }
    case "set_grants": {
      const role = findRole(policy, command.roleId);
      if (!role) {
        issues.push(issue("E_UNKNOWN_ROLE", `unknown role ${command.roleId}`, "/policy"));
        return;
      }
      role.grants = structuredClone(command.grants) as Json;
      return;
    }
    case "add_grant": {
      const role = findRole(policy, command.roleId);
      if (!role) {
        issues.push(issue("E_UNKNOWN_ROLE", `unknown role ${command.roleId}`, "/policy"));
        return;
      }
      if (!Array.isArray(role.grants)) {
        issues.push(issue("E_SCHEMA", "role.grants must be an array", `/policy/roles/${role.id}`));
        return;
      }
      role.grants.push(structuredClone(command.grant));
      return;
    }
    case "remove_grant": {
      const role = findRole(policy, command.roleId);
      if (!role) {
        issues.push(issue("E_UNKNOWN_ROLE", `unknown role ${command.roleId}`, "/policy"));
        return;
      }
      if (
        !Array.isArray(role.grants) ||
        !Number.isInteger(command.index) ||
        command.index < 0 ||
        command.index >= role.grants.length
      ) {
        issues.push(issue("E_INDEX", "grant index out of range", "/policy"));
        return;
      }
      role.grants.splice(command.index, 1);
      return;
    }
  }
}

/** Apply policy commands atomically to a cloned World document, then validate the result. */
export function editPolicy(document: Json, commands: readonly PolicyCommand[]): PolicyEditResult {
  const cloned = structuredClone(document);
  const issues: PolicyIssue[] = [];
  for (const command of commands) {
    applyCommand(cloned, command, issues);
    if (issues.length > 0) return { ok: false, issues };
  }
  if (!isObject(cloned.policy)) {
    issues.push(issue("E_SCHEMA", "policy is missing", "/policy"));
  } else {
    issues.push(...validatePolicy(cloned, cloned.policy));
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, document: cloned, policy: cloned.policy, issues: [] };
}

export interface EffectiveGrant {
  readonly role: string;
  readonly grant: Json;
}

export function effectiveGrants(policy: Json, roleIds: readonly string[]): EffectiveGrant[] {
  const out: EffectiveGrant[] = [];
  if (!Array.isArray(policy?.roles)) return out;
  const wanted = new Set(roleIds);
  for (const role of policy.roles) {
    if (!wanted.has(role?.id) || !Array.isArray(role.grants)) continue;
    for (const grant of role.grants) out.push({ role: role.id, grant });
  }
  return out;
}

function grantCoversEntity(grant: Json, verb: Verb, key: string): boolean {
  if (grant?.verb !== verb) return false;
  const scope = grant?.scope;
  if (scope?.world === true) return true;
  if (Array.isArray(scope?.entities)) {
    return scope.entities.some((entity: Json) => entityKey(entity) === key);
  }
  return false;
}

function grantCoversEndpoint(grant: Json, verb: Verb, endpoint: Json): boolean {
  if (grant?.verb !== verb) return false;
  const scope = grant?.scope;
  if (scope?.world === true) return true;
  if (Array.isArray(scope?.endpoints)) {
    return scope.endpoints.some((candidate: Json) => stable(candidate) === stable(endpoint));
  }
  if (Array.isArray(scope?.entities)) {
    const endpointEntity = endpoint?.blockie
      ? `blockie:${endpoint.blockie}`
      : endpoint?.composite
        ? `composite:${endpoint.composite}`
        : null;
    if (endpointEntity !== null) {
      return scope.entities.some((entity: Json) => entityKey(entity) === endpointEntity);
    }
  }
  return false;
}

/** Grants among the roles that cover an event endpoint for the given verb (default deliver). */
export function grantsCoveringEndpoint(
  policy: Json,
  roleIds: readonly string[],
  endpoint: Json,
  verb: Verb = "deliver",
): EffectiveGrant[] {
  return effectiveGrants(policy, roleIds).filter(({ grant }) =>
    grantCoversEndpoint(grant, verb, endpoint),
  );
}

/** Grants among the roles that cover an entity for the given verb. */
export function grantsCoveringEntity(
  policy: Json,
  roleIds: readonly string[],
  entity: Json,
  verb: Verb,
): EffectiveGrant[] {
  const key = entityKey(entity);
  if (key === null) return [];
  return effectiveGrants(policy, roleIds).filter(({ grant }) =>
    grantCoversEntity(grant, verb, key),
  );
}

export function summarizePolicy(policy: Json): {
  roles: number;
  grants: number;
  byVerb: Record<Verb, number>;
} {
  const byVerb: Record<Verb, number> = { deliver: 0, read: 0, mutate: 0, run: 0 };
  let grants = 0;
  const roles = Array.isArray(policy?.roles) ? policy.roles : [];
  for (const role of roles) {
    for (const grant of Array.isArray(role?.grants) ? role.grants : []) {
      grants += 1;
      if ((VERBS as readonly string[]).includes(grant?.verb)) {
        byVerb[grant.verb as Verb] += 1;
      }
    }
  }
  return { roles: roles.length, grants, byVerb };
}

export interface PolicyEntityTarget {
  readonly key: string;
  readonly label: string;
  readonly ref: { readonly blockie?: string; readonly composite?: string };
}

export interface PolicyEndpointTarget {
  readonly key: string;
  readonly label: string;
  readonly endpoint: { readonly blockie?: string; readonly port?: string; readonly composite?: string; readonly alias?: string };
}

export interface PolicyTargets {
  readonly entities: readonly PolicyEntityTarget[];
  readonly endpoints: readonly PolicyEndpointTarget[];
}

/** List selectable entity/endpoint targets from a World document for a policy editor UI. */
export function listPolicyTargets(document: Json): PolicyTargets {
  const entities: PolicyEntityTarget[] = [];
  const endpoints: PolicyEndpointTarget[] = [];
  const seenEndpoints = new Set<string>();

  for (const id of Object.keys(document?.blockies ?? {}).sort()) {
    entities.push({ key: `blockie:${id}`, label: id, ref: { blockie: id } });
    const blueprint = findBlueprint(document, document.blockies[id]?.blueprint);
    if (!blueprint) continue;
    for (const port of Array.isArray(blueprint.ports) ? blueprint.ports : []) {
      if (!isId(port?.id)) continue;
      const endpoint = { blockie: id, port: port.id as string };
      const key = endpointKey(endpoint);
      if (key === null || seenEndpoints.has(key)) continue;
      seenEndpoints.add(key);
      endpoints.push({
        key,
        label: `${id}.${port.id}`,
        endpoint,
      });
    }
  }
  for (const id of Object.keys(document?.composites ?? {}).sort()) {
    entities.push({ key: `composite:${id}`, label: id, ref: { composite: id } });
    const composite = document.composites[id];
    for (const alias of Array.isArray(composite?.aliases) ? composite.aliases : []) {
      if (!isId(alias?.id)) continue;
      const endpoint = { composite: id, alias: alias.id as string };
      const key = endpointKey(endpoint);
      if (key === null || seenEndpoints.has(key)) continue;
      seenEndpoints.add(key);
      endpoints.push({
        key,
        label: `${id}.${alias.id}`,
        endpoint,
      });
    }
  }
  return { entities, endpoints };
}
