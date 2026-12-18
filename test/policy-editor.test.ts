import { describe, expect, it } from "vitest";
import {
  editPolicy,
  effectiveGrants,
  grantsCoveringEndpoint,
  listPolicyTargets,
  grantsCoveringEntity,
  summarizePolicy,
  validatePolicy,
  type PolicyCommand,
} from "../src/index.js";

function world(): any {
  return {
    protocol: "blockies/0.1",
    id: "world_policy",
    blockies: {
      a: {
        id: "a",
        blueprint: { id: "bp", version: "1", digest: `sha256:${"a".repeat(64)}` },
      },
      b: {
        id: "b",
        blueprint: { id: "bp", version: "1", digest: `sha256:${"a".repeat(64)}` },
      },
    },
    composites: {
      C: { id: "C", aliases: [{ id: "public" }] },
    },
    definitions: {
      embedded: {
        blueprints: [
          {
            id: "bp",
            version: "1",
            digest: `sha256:${"a".repeat(64)}`,
            ports: [
              { id: "in", direction: "in", kind: "event" },
              { id: "out", direction: "out", kind: "value" },
            ],
          },
        ],
      },
    },
  };
}

const endpoint = (blockie: string, port: string) => ({ blockie, port });

describe("World policy editor", () => {
  it("adds roles and grants, preserves unrelated document state, and does not mutate input", () => {
    const before = world();
    const snapshot = structuredClone(before);
    const result = editPolicy(before, [
      { op: "add_role", role: { id: "viewer", grants: [] } },
      { op: "add_role", role: { id: "operator", grants: [] } },
      {
        op: "add_grant",
        roleId: "operator",
        grant: { verb: "deliver", scope: { endpoints: [endpoint("a", "in")] } },
      },
      {
        op: "add_grant",
        roleId: "operator",
        grant: { verb: "mutate", scope: { entities: [{ blockie: "a" }] } },
      },
      {
        op: "add_grant",
        roleId: "viewer",
        grant: { verb: "read", scope: { world: true } },
      },
    ]);
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
    expect(before).toEqual(snapshot);
    expect(result.document).not.toBe(before);
    expect(result.document.blockies).toEqual(snapshot.blockies);
    expect(result.document.blockies).not.toBe(before.blockies);
    expect(result.policy.roles.map((r: any) => r.id)).toEqual(["viewer", "operator"]);
    expect(result.policy.roles[1].grants).toHaveLength(2);
    expect(validatePolicy(result.document, result.policy)).toEqual([]);
    expect(summarizePolicy(result.policy)).toEqual({
      roles: 2,
      grants: 3,
      byVerb: { deliver: 1, read: 1, mutate: 1, run: 0 },
    });
  });

  it("supports set_grants, remove_grant, rename_role, remove_role and set_policy", () => {
    const base = world();
    const started = editPolicy(base, [
      { op: "add_role", role: { id: "r1", grants: [] } },
      {
        op: "set_grants",
        roleId: "r1",
        grants: [
          { verb: "deliver", scope: { world: true } },
          { verb: "read", scope: { entities: [{ composite: "C" }] } },
        ],
      },
    ]);
    expect(started.ok).toBe(true);
    const edited = editPolicy(started.document!, [
      { op: "remove_grant", roleId: "r1", index: 0 },
      { op: "rename_role", roleId: "r1", newId: "r2" },
    ]);
    expect(edited.ok).toBe(true);
    expect(edited.policy.roles).toEqual([
      { id: "r2", grants: [{ verb: "read", scope: { entities: [{ composite: "C" }] } }] },
    ]);
    const removed = editPolicy(edited.document!, [{ op: "remove_role", roleId: "r2" }]);
    expect(removed.ok).toBe(true);
    expect(removed.policy.roles).toEqual([]);

    const replaced = editPolicy(removed.document!, [
      {
        op: "set_policy",
        policy: {
          roles: [
            {
              id: "audience",
              grants: [
                { verb: "deliver", scope: { endpoints: [{ composite: "C", alias: "public" }] } },
              ],
            },
          ],
        },
      },
    ]);
    expect(replaced.ok).toBe(true);
    expect(replaced.policy.roles[0].id).toBe("audience");
  });

  it("rejects malformed roles, grants, scopes and dangling references atomically", () => {
    const invalid: Array<{ name: string; commands: PolicyCommand[]; code: string }> = [
      {
        name: "duplicate role",
        commands: [
          { op: "add_role", role: { id: "r", grants: [] } },
          { op: "add_role", role: { id: "r", grants: [] } },
        ],
        code: "E_REF",
      },
      {
        name: "unknown verb",
        commands: [
          { op: "add_role", role: { id: "r", grants: [{ verb: "admin", scope: { world: true } }] } },
        ],
        code: "E_SCHEMA",
      },
      {
        name: "mixed scope",
        commands: [
          {
            op: "add_role",
            role: {
              id: "r",
              grants: [{ verb: "read", scope: { world: true, entities: [{ blockie: "a" }] } }],
            },
          },
        ],
        code: "E_SCHEMA",
      },
      {
        name: "world false",
        commands: [
          { op: "add_role", role: { id: "r", grants: [{ verb: "read", scope: { world: false } }] } },
        ],
        code: "E_SCHEMA",
      },
      {
        name: "empty entities",
        commands: [
          { op: "add_role", role: { id: "r", grants: [{ verb: "read", scope: { entities: [] } }] } },
        ],
        code: "E_SCHEMA",
      },
      {
        name: "missing blockie entity",
        commands: [
          {
            op: "add_role",
            role: { id: "r", grants: [{ verb: "read", scope: { entities: [{ blockie: "ghost" }] } }] },
          },
        ],
        code: "E_REF",
      },
      {
        name: "missing composite alias",
        commands: [
          {
            op: "add_role",
            role: {
              id: "r",
              grants: [
                { verb: "deliver", scope: { endpoints: [{ composite: "C", alias: "ghost" }] } },
              ],
            },
          },
        ],
        code: "E_REF",
      },
      {
        name: "undeclared blockie port",
        commands: [
          {
            op: "add_role",
            role: {
              id: "r",
              grants: [
                { verb: "deliver", scope: { endpoints: [{ blockie: "a", port: "ghost" }] } },
              ],
            },
          },
        ],
        code: "E_REF",
      },
      {
        name: "extra field on role",
        commands: [{ op: "add_role", role: { id: "r", grants: [], note: "x" } }],
        code: "E_SCHEMA",
      },
      {
        name: "remove unknown role",
        commands: [{ op: "remove_role", roleId: "ghost" }],
        code: "E_UNKNOWN_ROLE",
      },
      {
        name: "grant index out of range",
        commands: [{ op: "add_role", role: { id: "r", grants: [] } }, { op: "remove_grant", roleId: "r", index: 0 }],
        code: "E_INDEX",
      },
    ];
    for (const testCase of invalid) {
      const result = editPolicy(world(), testCase.commands);
      expect(result.ok, testCase.name).toBe(false);
      expect(result.document, testCase.name).toBeUndefined();
      expect(result.issues.map((i) => i.code), testCase.name).toContain(testCase.code);
    }
  });

  it("previews effective grants for roles, endpoints and entities", () => {
    const result = editPolicy(world(), [
      {
        op: "set_policy",
        policy: {
          roles: [
            {
              id: "audience",
              grants: [
                { verb: "deliver", scope: { endpoints: [{ composite: "C", alias: "public" }] } },
              ],
            },
            {
              id: "operator",
              grants: [
                { verb: "deliver", scope: { world: true } },
                { verb: "mutate", scope: { entities: [{ blockie: "a" }, { composite: "C" }] } },
              ],
            },
            { id: "unused", grants: [{ verb: "read", scope: { world: true } }] },
          ],
        },
      },
    ]);
    expect(result.ok).toBe(true);
    const policy = result.policy;
    expect(effectiveGrants(policy, ["audience", "operator"])).toHaveLength(3);
    expect(
      grantsCoveringEndpoint(policy, ["audience"], { composite: "C", alias: "public" }).map(
        (entry) => entry.role,
      ),
    ).toEqual(["audience"]);
    expect(
      grantsCoveringEndpoint(policy, ["audience"], { blockie: "a", port: "in" }),
    ).toEqual([]);
    expect(
      grantsCoveringEndpoint(policy, ["audience", "operator"], { blockie: "a", port: "in" }).map(
        (entry) => entry.role,
      ),
    ).toEqual(["operator"]);
    expect(
      grantsCoveringEntity(policy, ["operator"], { blockie: "a" }, "mutate").map(
        (entry) => entry.role,
      ),
    ).toEqual(["operator"]);
    expect(
      grantsCoveringEntity(policy, ["audience"], { composite: "C" }, "mutate"),
    ).toEqual([]);
  });

  it("lists selectable entity and endpoint targets for policy editors", () => {
    const targets = listPolicyTargets(world());
    expect(targets.entities.map((entry) => entry.key)).toEqual([
      "blockie:a",
      "blockie:b",
      "composite:C",
    ]);
    expect(targets.endpoints.map((entry) => entry.key)).toEqual([
      "blockie:a\u0000in",
      "blockie:a\u0000out",
      "blockie:b\u0000in",
      "blockie:b\u0000out",
      "composite:C\u0000public",
    ]);
    expect(targets.endpoints[0]!.endpoint).toEqual({ blockie: "a", port: "in" });
    expect(targets.endpoints[4]).toMatchObject({
      label: "C.public",
      endpoint: { composite: "C", alias: "public" },
    });
  });
});
