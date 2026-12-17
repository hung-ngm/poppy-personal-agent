import { describe, expect, it } from "vitest";
import { newApprovalReference, serializeApprovalHeader, toCompanyIdString } from "../../server/utils/poppy/approval-header";
import type { ApprovalHeader, ApprovalReference, CompanyIdString } from "../../server/utils/poppy/approval-header";
import { parseApprovalHeader } from "./mock-company/approval-header";

const OPS_440 = "operation_id=\"exc_5Rt2\", revision=\"1791487200-k3Jd9Qx2mW8v\", approver=\"user\", approved_at=1791487260, input_type=\"tap\", reference=\"apr_01JD8ZK3Q9\"";

function approval(overrides: Partial<Record<keyof ApprovalHeader, unknown>> = {}): ApprovalHeader {
  return {
    operationId: "exc_5Rt2" as CompanyIdString,
    revision: "1791487200-k3Jd9Qx2mW8v" as CompanyIdString,
    approver: "user",
    approvedAt: 1791487260,
    inputType: "tap",
    reference: "apr_01JD8ZK3Q9" as ApprovalReference,
    ...overrides,
  } as ApprovalHeader;
}

describe("serializeApprovalHeader", () => {
  it("writes the OPS:440 example byte for byte", () => {
    expect(serializeApprovalHeader(approval())).toBe(OPS_440);
  });

  it("escapes a quote and a backslash in a String", () => {
    expect(serializeApprovalHeader(approval({ reference: "a\"b\\c" }))).toContain("reference=\"a\\\"b\\\\c\"");
  });

  it.each([
    ["a non-ASCII reference", { reference: "apr_é" }],
    ["a control character", { reference: "apr_\n" }],
    ["an operation_id with a dot", { operationId: "exc.5" }],
    ["an empty revision", { revision: "" }],
    ["a revision of 257 characters", { revision: "a".repeat(257) }],
    ["a negative approved_at", { approvedAt: -1 }],
    ["a fractional approved_at", { approvedAt: 1.5 }],
    ["an approved_at past 15 digits", { approvedAt: 1_000_000_000_000_000 }],
  ])("throws on %s", (_case, overrides) => {
    expect(() => serializeApprovalHeader(approval(overrides))).toThrow(RangeError);
  });

  it("round-trips through the Mock Company's parser", () => {
    expect(parseApprovalHeader(serializeApprovalHeader(approval()))).toEqual({
      operation_id: "exc_5Rt2",
      revision: "1791487200-k3Jd9Qx2mW8v",
      approver: "user",
      approved_at: 1791487260,
      input_type: "tap",
      reference: "apr_01JD8ZK3Q9",
    });
  });
});

describe("toCompanyIdString and newApprovalReference", () => {
  it("accepts only the URL-safe base64 alphabet, 1 to 256 characters", () => {
    expect(toCompanyIdString("exc_5Rt2-x")).toBe("exc_5Rt2-x");
    expect(toCompanyIdString("a".repeat(256))).not.toBeNull();
    expect(toCompanyIdString("a".repeat(257))).toBeNull();
    expect(toCompanyIdString("")).toBeNull();
    expect(toCompanyIdString("a b")).toBeNull();
    expect(toCompanyIdString("a/b")).toBeNull();
  });

  it("makes apr_ and 22 random URL-safe base64 characters", () => {
    const references = new Set(Array.from({ length: 50 }, () => newApprovalReference()));
    expect(references.size).toBe(50);
    for (const reference of references) expect(reference).toMatch(/^apr_[A-Za-z0-9_-]{22}$/);
  });
});

describe("parseApprovalHeader", () => {
  it("answers null for no header", () => {
    expect(parseApprovalHeader(null)).toBeNull();
  });

  it("strips surrounding spaces and ignores unknown members and parameters", () => {
    expect(parseApprovalHeader(`  ${OPS_440};p=1, later_member="x";q, flag  `)).toMatchObject({ operation_id: "exc_5Rt2", reference: "apr_01JD8ZK3Q9" });
  });

  it("lets a duplicate key overwrite the earlier one", () => {
    expect(parseApprovalHeader(`${OPS_440}, revision="r2"`)).toMatchObject({ revision: "r2" });
  });

  it("drops input_type for an agent approver and keeps the rest", () => {
    expect(parseApprovalHeader("operation_id=\"o\", revision=\"r\", approver=\"agent\", approved_at=5, input_type=\"tap\", reference=\"apr_1\""))
      .toEqual({ operation_id: "o", revision: "r", approver: "agent", approved_at: 5, reference: "apr_1" });
  });

  it("accepts only the required members", () => {
    expect(parseApprovalHeader("operation_id=\"o\",revision=\"r\",approver=\"user\"")).toEqual({ operation_id: "o", revision: "r", approver: "user" });
  });

  it.each([
    ["a Token for approver", "operation_id=\"o\", revision=\"r\", approver=user"],
    ["a Token for operation_id", "operation_id=o, revision=\"r\", approver=\"user\""],
    ["a missing approver", "operation_id=\"o\", revision=\"r\""],
    ["an unknown approver", "operation_id=\"o\", revision=\"r\", approver=\"robot\""],
    ["a missing revision", "operation_id=\"o\", approver=\"user\""],
    ["an Inner List", "operation_id=\"o\", revision=\"r\", approver=\"user\", other=(1 2)"],
    ["a String approved_at", "operation_id=\"o\", revision=\"r\", approver=\"user\", approved_at=\"5\""],
    ["a Decimal approved_at", "operation_id=\"o\", revision=\"r\", approver=\"user\", approved_at=5.5"],
    ["a String reference written as a Token", "operation_id=\"o\", revision=\"r\", approver=\"user\", reference=apr_1"],
    ["an uppercase key", "Operation_id=\"o\", revision=\"r\", approver=\"user\""],
    ["a trailing comma", "operation_id=\"o\", revision=\"r\", approver=\"user\","],
    ["an unterminated String", "operation_id=\"o, revision=\"r\", approver=\"user\""],
    ["a bad escape", "operation_id=\"o\\n\", revision=\"r\", approver=\"user\""],
    ["a missing comma", "operation_id=\"o\" revision=\"r\", approver=\"user\""],
    ["an empty header", ""],
    ["a non-ASCII String", "operation_id=\"é\", revision=\"r\", approver=\"user\""],
  ])("answers null for %s", (_case, header) => {
    expect(parseApprovalHeader(header)).toBeNull();
  });
});
