import { describe, expect, it } from "vitest";
import type { AccountRow, CompanyRow } from "../../server/db/schema/poppy";
import { diffTerms, firstLine, flattenTerms, labelForTermsKey, moneyRows, outcomeKind, undoLine } from "../../server/utils/poppy/operation-view";

describe("labelForTermsKey", () => {
  it.each([
    ["order_id", "Order"],
    ["price_difference", "Price difference"],
    ["replacement_sku", "Replacement sku"],
    ["shipping.address", "Shipping address"],
    ["id", "Id"],
    ["Customer_ID", "Customer"],
    ["__", "__"],
  ])("labels %s as %s", (key, label) => {
    expect(labelForTermsKey(key)).toBe(label);
  });
});

describe("flattenTerms", () => {
  it("lists every leaf with its dotted path and keeps values word for word", () => {
    expect(flattenTerms({
      order_id: "ord_1",
      note: "  Leave at the door.  ",
      price_difference: { amount: "70.00", currency: "USD" },
      count: 2,
      gift: false,
      coupon: null,
      items: ["a", { sku: "b" }],
      empty: {},
    })).toEqual([
      { path: "order_id", label: "Order", value: "ord_1" },
      { path: "note", label: "Note", value: "  Leave at the door.  " },
      { path: "price_difference.amount", label: "Price difference amount", value: "70.00" },
      { path: "price_difference.currency", label: "Price difference currency", value: "USD" },
      { path: "count", label: "Count", value: "2" },
      { path: "gift", label: "Gift", value: "false" },
      { path: "coupon", label: "Coupon", value: "null" },
      { path: "items.0", label: "Items", value: "a" },
      { path: "items.1.sku", label: "Items sku", value: "b" },
      { path: "empty", label: "Empty", value: "{}" },
    ]);
  });
});

describe("moneyRows", () => {
  it("picks objects with a string amount and currency at depth 3 or less, amounts as sent", () => {
    expect(moneyRows({
      price_difference: { amount: "70.00", currency: "USD" },
      fees: { shipping: { amount: "5", currency: "EUR" } },
      deep: { a: { b: { c: { amount: "1", currency: "USD" } } } },
      wrong: { amount: 70, currency: "USD" },
      lines: [{ total: { amount: "1.50", currency: "GBP" } }],
    })).toEqual([
      { path: "price_difference", label: "Price difference", amount: "70.00", currency: "USD" },
      { path: "fees.shipping", label: "Fees shipping", amount: "5", currency: "EUR" },
      { path: "lines.0.total", label: "Lines total", amount: "1.50", currency: "GBP" },
    ]);
  });
});

describe("diffTerms", () => {
  it("lists changed, added and removed leaves", () => {
    expect(diffTerms(
      { price_difference: { amount: "70.00", currency: "USD" }, old: "x", same: "y" },
      { price_difference: { amount: "75.00", currency: "USD" }, same: "y", added: true },
    )).toEqual([
      { path: "price_difference.amount", label: "Price difference amount", before: "70.00", after: "75.00" },
      { path: "added", label: "Added", before: null, after: "true" },
      { path: "old", label: "Old", before: "x", after: null },
    ]);
  });
});

describe("undoLine", () => {
  const company = (hints: unknown) => ({ document: { auth: { scope_hints: hints } } }) as unknown as CompanyRow;
  const account = (scopes: string) => ({ scopes }) as AccountRow;

  it.each([
    ["no account", { "orders:write": { changes: "reversible" } }, null, "not_stated"],
    ["every scope reversible", { "orders:write": { changes: "reversible" }, "orders:read": { changes: "none" } }, "orders:read orders:write", "company_says_reversible"],
    ["one scope irreversible", { "orders:write": { changes: "irreversible" }, "orders:read": { changes: "none" } }, "orders:read orders:write", "not_stated"],
    ["a scope without a hint", { "orders:read": { changes: "none" } }, "orders:read orders:write", "not_stated"],
    ["no hints at all", undefined, "orders:write", "not_stated"],
    ["an account with no scopes", { "orders:write": { changes: "reversible" } }, "", "not_stated"],
  ])("answers for %s", (_case, hints, scopes, expected) => {
    expect(undoLine(company(hints), scopes === null ? null : account(scopes))).toBe(expected);
  });
});

describe("outcomeKind and firstLine", () => {
  it("names the outcome from the state and the last event", () => {
    expect(outcomeKind({ state: "awaiting_approval", lastEvent: null })).toBeNull();
    expect(outcomeKind({ state: "approved", lastEvent: "user_approved" })).toBeNull();
    expect(outcomeKind({ state: "performed", lastEvent: "lookup_performed" })).toBe("performed");
    expect(outcomeKind({ state: "declined", lastEvent: "user_declined" })).toBe("declined_by_user");
    expect(outcomeKind({ state: "declined", lastEvent: "resend_declined" })).toBe("declined_by_company");
    expect(outcomeKind({ state: "expired", lastEvent: "company_replaced" })).toBe("replaced");
    expect(outcomeKind({ state: "expired", lastEvent: "superseded" })).toBe("replaced");
    expect(outcomeKind({ state: "expired", lastEvent: "lookup_not_performed" })).toBe("expired");
    expect(outcomeKind({ state: "unknown", lastEvent: "outcome_lost" })).toBe("unknown");
  });

  it("keeps the first non-empty line of a summary", () => {
    expect(firstLine("Exchange item\nmore")).toBe("Exchange item");
    expect(firstLine("\nlater")).toBeNull();
    expect(firstLine(null)).toBeNull();
  });
});
