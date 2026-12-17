import { describe, expect, it } from "vitest";
import {
  chooseVersion, compatible, declaredExtensionsFor, IMPLEMENTED_VERSIONS, serializeExtensionsHeader,
} from "../../server/utils/poppy/versions";

const OPERATIONS = [{ name: "operations", version: "3" }] as const;
const [IMPLEMENTED] = IMPLEMENTED_VERSIONS;

describe("compatible", () => {
  it.each([
    ["1.2", "1.0", true],
    ["1.0", "1.0", true],
    ["2.0", "1.0", false],
    ["0.4", "0.4", true],
    ["0.4", "0.3", false],
    ["1", "1.0", false],
    ["1.01", "1.0", false],
    ["v1.0", "1.0", false],
  ])("compatible(%s, %s) is %s", (a, b, expected) => {
    expect(compatible(a, b)).toBe(expected);
  });
});

describe("chooseVersion", () => {
  it("chooses a 1.2 document and sends the implemented version", () => {
    expect(chooseVersion({ protocol_version: "1.2" })).toEqual({ documentVersion: "1.2", documentUrl: null, send: IMPLEMENTED });
  });

  it("chooses the 1.0 entry of a 2.0 document", () => {
    expect(chooseVersion({
      protocol_version: "2.0",
      supported_versions: { "1.0": "https://mock.test/poppy/1.0.json", "0.4": "https://mock.test/poppy/0.4.json" },
    })).toEqual({ documentVersion: "1.0", documentUrl: "https://mock.test/poppy/1.0.json", send: IMPLEMENTED });
  });

  it("chooses the newest compatible version among the document and its entries", () => {
    expect(chooseVersion({
      protocol_version: "1.1",
      supported_versions: { "1.10": "https://mock.test/poppy/1.10.json", "1.9": "https://mock.test/poppy/1.9.json" },
    })).toEqual({ documentVersion: "1.10", documentUrl: "https://mock.test/poppy/1.10.json", send: IMPLEMENTED });
  });

  it("yields null for a 0.4 document", () => {
    expect(chooseVersion({ protocol_version: "0.4" })).toBeNull();
  });

  it("ignores malformed versions and entries without a URL", () => {
    expect(chooseVersion({
      protocol_version: "0.4",
      supported_versions: { "latest": "https://mock.test/x.json", "1.0": 5 as unknown as string },
    })).toBeNull();
  });
});

describe("declared extensions", () => {
  it("declares a supported extension the Company lists in the same version", () => {
    expect(declaredExtensionsFor({ operations: [{ version: "4" }, { version: "3", endpoint: "https://x.test" }] }, OPERATIONS))
      .toEqual([{ name: "operations", version: "3" }]);
  });

  it("ignores another version, unknown names, and malformed lists", () => {
    expect(declaredExtensionsFor({ operations: [{ version: "4" }] }, OPERATIONS)).toEqual([]);
    expect(declaredExtensionsFor({ "example.com/gift-wrap": [{ version: "3" }] }, OPERATIONS)).toEqual([]);
    expect(declaredExtensionsFor({ operations: { version: "3" } }, OPERATIONS)).toEqual([]);
    expect(declaredExtensionsFor([{ operations: [{ version: "3" }] }], OPERATIONS)).toEqual([]);
    expect(declaredExtensionsFor(undefined, OPERATIONS)).toEqual([]);
  });

  it("declares operations version 3 with the P7 list", () => {
    expect(declaredExtensionsFor({ operations: [{ version: "3" }] })).toEqual([{ name: "operations", version: "3" }]);
    expect(declaredExtensionsFor({ operations: [{ version: "2" }] })).toEqual([]);
  });

  it("declares links and disclosures version 1 after operations, and only those the Company lists", () => {
    const all = { disclosures: [{ version: "1" }], links: [{ version: "1" }], operations: [{ version: "3" }] };
    expect(serializeExtensionsHeader(declaredExtensionsFor(all))).toBe("\"operations\";v=\"3\", \"links\";v=\"1\", \"disclosures\";v=\"1\"");
    expect(declaredExtensionsFor({ links: [{ version: "1" }] })).toEqual([{ name: "links", version: "1" }]);
    expect(declaredExtensionsFor({ disclosures: [{ version: "1" }], links: [{ version: "2" }] })).toEqual([{ name: "disclosures", version: "1" }]);
    expect(declaredExtensionsFor({ links: [{ version: "2" }], disclosures: [{}], "example.com/links": [{ version: "1" }] })).toEqual([]);
  });

  it("serializes the header as RFC 9651 Strings with a v parameter", () => {
    expect(serializeExtensionsHeader(OPERATIONS)).toBe("\"operations\";v=\"3\"");
    expect(serializeExtensionsHeader([...OPERATIONS, { name: "links", version: "1" }])).toBe("\"operations\";v=\"3\", \"links\";v=\"1\"");
    expect(serializeExtensionsHeader([])).toBe("");
  });
});
