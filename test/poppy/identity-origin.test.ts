import { describe, expect, it } from "vitest";
import { parseIdentityOrigin } from "../../server/utils/poppy/config";

const rows: [raw: string | undefined, onVercel: boolean, expected: string | undefined][] = [
  ["https://agent.example.com", true, "https://agent.example.com"],
  ["https://agent.example.com/", true, undefined],
  ["https://agent.example.com:443", true, undefined],
  ["https://agent.example.com/poppy", true, undefined],
  ["https://user@agent.example.com", true, undefined],
  ["https://agent.example.com?x=1", true, undefined],
  ["https://agent.example.com#top", true, undefined],
  ["http://agent.example.com", false, undefined],
  ["http://localhost:3000", false, "http://localhost:3000"],
  ["http://localhost:3000", true, undefined],
  ["http://127.0.0.1:3000", false, undefined],
  ["https://Agent.Example.com", true, undefined],
  ["https://agent.example.com\n", true, undefined],
  [" https://agent.example.com", true, undefined],
  [undefined, true, undefined],
  [undefined, false, undefined],
  ["", true, undefined],
  ["", false, undefined],
];

describe("parseIdentityOrigin", () => {
  for (const [raw, onVercel, expected] of rows) {
    const name = `${JSON.stringify(raw)} with onVercel ${onVercel}`;
    it(`${name} gives ${JSON.stringify(expected)}`, () => {
      expect(parseIdentityOrigin(raw, { onVercel })).toBe(expected);
    });
  }
});
