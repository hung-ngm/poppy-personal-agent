import { describe, expect, it } from "vitest";
import { budgetCompanyText, COMPANY_TEXT_LIMIT, messageText, toCompanyText } from "../../server/utils/poppy/company-text";
import type { CompanyText } from "../../shared/types/poppy";

const item = (text: string): CompanyText => toCompanyText("mock.test", text);

const keptLength = (result: (CompanyText | null)[]) =>
  result.reduce((sum, entry) => sum + (entry?.text.length ?? 0), 0);

describe("toCompanyText", () => {
  it("drops the query and fragment of every URL", () => {
    expect(toCompanyText("x.test", "see https://x.test/a?token=1#f")).toEqual({
      source: "company",
      company: "x.test",
      text: "see https://x.test/a",
      truncated: false,
    });
    expect(item("one http://a.test/p#top and two https://b.test/q?x=1&y=2.").text)
      .toBe("one http://a.test/p and two https://b.test/q");
  });
});

describe("messageText", () => {
  it("labels the Company agent and keeps its name inside the text", () => {
    expect(messageText({ author: { type: "agent", name: "Ava" }, text: "Hello." })).toBe("Company agent (Ava): Hello.");
  });

  it("labels a person at the Company and treats an unknown author type as the agent", () => {
    expect(messageText({ author: { type: "human" }, text: "Hi." })).toBe("Person at the Company: Hi.");
    expect(messageText({ author: { type: "robot" }, text: "Hi." })).toBe("Company agent: Hi.");
  });

  it("appends data as JSON", () => {
    expect(messageText({ author: { type: "agent" }, text: "Sizes:", data: { sizes: ["m", "l"] } }))
      .toBe("Company agent: Sizes:\n{\"sizes\":[\"m\",\"l\"]}");
  });
});

describe("budgetCompanyText contract", () => {
  it("returns an empty array for an empty input", () => {
    expect(budgetCompanyText([], COMPANY_TEXT_LIMIT)).toEqual([]);
  });

  it("returns one entry per item, in order, within the limit", () => {
    const items = ["a".repeat(30), "b".repeat(30), "c".repeat(30), "d".repeat(5)].map(item);
    for (const limit of [0, 1, 29, 30, 59, 60, 61, 95, 1_000]) {
      const result = budgetCompanyText(items, limit);
      expect(result).toHaveLength(items.length);
      expect(keptLength(result)).toBeLessThanOrEqual(limit);
      result.forEach((entry, index) => {
        if (entry === null) return;
        expect(items[index]!.text.startsWith(entry.text)).toBe(true);
        expect(entry.truncated).toBe(entry.text.length < items[index]!.text.length);
      });
    }
  });

  it("cuts one message longer than the limit and marks it truncated", () => {
    expect(budgetCompanyText([item("x".repeat(50))], 20)).toEqual([{ ...item("x".repeat(20)), truncated: true }]);
  });

  it("keeps every item whole when they fit", () => {
    const items = [item("one"), item("two")];
    expect(budgetCompanyText(items, 6)).toEqual(items);
  });
});

describe("budgetCompanyText policy: leave out whole items from the end", () => {
  it("keeps the leading items whole and defers the rest, even a later item that would fit", () => {
    const items = [item("a".repeat(10)), item("b".repeat(10)), item("c".repeat(30)), item("d")];
    expect(budgetCompanyText(items, 25)).toEqual([items[0], items[1], null, null]);
  });

  it("defers instead of cutting when an earlier item already took space", () => {
    const items = [item("a".repeat(10)), item("b".repeat(50))];
    expect(budgetCompanyText(items, 20)).toEqual([items[0], null]);
  });

  it("defers everything when no space is left", () => {
    expect(budgetCompanyText([item("a")], 0)).toEqual([null]);
  });
});
