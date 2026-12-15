import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { edgesOf, OPERATION_EVENTS } from "../../server/utils/poppy/operation-states";
import { FINAL_OPERATION_STATES, OPERATION_STATES } from "../../shared/types/poppy";

const README = readFileSync(join(import.meta.dirname, "..", "..", "docs", "poppy", "plan", "README.md"), "utf8");

function readmeEdges(): Set<string> {
  const section = README.slice(README.indexOf("### Operation states"));
  const block = /```\n([\s\S]*?)```/.exec(section)![1]!;
  const edges = new Set<string>();
  for (const line of block.split("\n").filter((entry) => entry.includes("->"))) {
    const [from, targets] = line.split("->").map((part) => part.trim());
    for (const to of targets!.split("|").map((target) => target.trim())) edges.add(`${from}->${to}`);
  }
  return edges;
}

describe("the Operation transition table", () => {
  it("has exactly the edges of the README's Operation states", () => {
    expect([...edgesOf()].sort()).toEqual([...readmeEdges()].sort());
  });

  it("names only known states", () => {
    for (const { from, to } of Object.values(OPERATION_EVENTS)) {
      expect(OPERATION_STATES).toContain(from);
      expect(OPERATION_STATES).toContain(to);
    }
  });

  it("lets no edge leave a final state", () => {
    const finals: readonly string[] = FINAL_OPERATION_STATES;
    for (const { from } of Object.values(OPERATION_EVENTS)) expect(finals).not.toContain(from);
  });

  it("reaches every state", () => {
    const reached = new Set(Object.values(OPERATION_EVENTS).map(({ to }) => to));
    expect([...reached, "awaiting_approval"].sort()).toEqual([...OPERATION_STATES].sort());
  });
});
