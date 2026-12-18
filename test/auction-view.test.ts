import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { projectView } from "../src/views.js";

const candidates = [
  process.env.BLOCKIES_DOCS
    ? join(process.env.BLOCKIES_DOCS, "schema/examples/auction-midnight.json")
    : undefined,
  resolve(process.cwd(), "../docs/schema/examples/auction-midnight.json"),
  resolve(process.cwd(), "../../docs/schema/examples/auction-midnight.json"),
  resolve(process.cwd(), "docs/schema/examples/auction-midnight.json"),
].filter((candidate): candidate is string => Boolean(candidate));
const fixturePath = candidates.find((candidate) => existsSync(candidate));
const fixture = fixturePath
  ? JSON.parse(readFileSync(fixturePath, "utf8"))
  : undefined;

describe.skipIf(!fixture)("Auction public lens", () => {
  it("hides lot internals, bidder state and policy outside the view entity set", () => {
    const projected = projectView(fixture, {
      id: "public-screen",
      entitySet: [{ composite: "auctionDesk" }],
    });
    expect(Object.keys(projected.composites)).toEqual(["auctionDesk"]);
    expect(projected.blockies).toEqual({});
    expect(projected.runs).toEqual({});
    expect(projected.policy).toBeUndefined();
    const text = JSON.stringify(projected);
    for (const hidden of [
      "lot42Widget",
      "lot43Widget",
      "lot42",
      "lot43",
      "settlement42",
      "auctionBrain",
      "R_pay",
      "R_captain",
      "R_lot42",
      "lot42Widget",
    ]) {
      expect(text, hidden).not.toContain(hidden);
    }
    expect(projected.composites.auctionDesk.members).toEqual([]);
  });
});
