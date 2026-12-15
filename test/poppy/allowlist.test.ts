import { describe, expect, it } from "vitest";
import { normalizeProposedDomain } from "../../server/utils/poppy/allowlist";
import { isAllowedDomain } from "../../server/utils/poppy/config";
import { normalizeDomain } from "../../server/utils/poppy/discovery";
import { testConfig } from "./helpers/deps";

const config = testConfig({ companyAllowlist: ["www.cliffside-retail.com"] });
const CYRILLIC_LOOKALIKE = "www.cliffsіde-retail.com";

function proposable(input: string): boolean {
  const domain = normalizeProposedDomain(input);
  return domain !== null && isAllowedDomain(config, domain);
}

const outputs: string[] = [];

function normalized(input: string): string | null {
  const domain = normalizeProposedDomain(input);
  if (domain !== null) outputs.push(domain);
  return domain;
}

describe("the Company allowlist", () => {
  it("accepts only the listed host, compared exactly", () => {
    expect(proposable("WWW.Cliffside-Retail.com")).toBe(true);
    for (const lookalike of [
      "cliffside-retail.com",
      "www.cliffside-retail.com.evil.test",
      "evil-www.cliffside-retail.com",
      "www.cliffside-retai1.com",
      CYRILLIC_LOOKALIKE,
    ]) {
      expect(proposable(lookalike), lookalike).toBe(false);
    }
  });

  it("turns a Unicode lookalike into an xn-- host that is not on the list", () => {
    const domain = normalized(CYRILLIC_LOOKALIKE);
    expect(domain).toMatch(/^www\.xn--[a-z0-9-]+\.com$/);
    expect(domain).not.toBe("www.cliffside-retail.com");
  });
});

describe("normalizeProposedDomain", () => {
  it("refuses userinfo, paths, queries, fragments, IP literals, wildcards and empty labels", () => {
    for (const input of [
      "user@shop.example.com",
      "shop.example.com/admin",
      "shop.example.com?x=1",
      "shop.example.com#x",
      "127.0.0.1",
      "[::1]",
      "*.example.com",
      "a..example.com",
      "",
      "shop.example.com:443",
      "shop%2eexample.com",
    ]) {
      expect(normalizeProposedDomain(input), input).toBeNull();
    }
  });

  it("lowercases, keeps every label as given, and gives punycode for Unicode", () => {
    expect(normalized("Shop.Example.COM")).toBe("shop.example.com");
    expect(normalized("www.shop.example.com")).toBe("www.shop.example.com");
    expect(normalized("shop.example.com")).toBe("shop.example.com");
    expect(normalized("bücher.example")).toBe("xn--bcher-kva.example");
  });

  it("reduces a pasted URL to its bare host", () => {
    expect(normalized("https://Shop.Example.com/")).toBe("shop.example.com");
    expect(normalized("shop.example.com.")).toBe("shop.example.com");
  });

  it("keeps the port only for a localhost entry", () => {
    expect(normalized("localhost:4010")).toBe("localhost:4010");
    expect(normalized("shop.example.com:8080")).toBeNull();
  });

  it("gives only outputs that P3's normalizeDomain passes unchanged", () => {
    expect(outputs.length).toBeGreaterThan(5);
    for (const domain of outputs) expect(normalizeDomain(domain)).toBe(domain);
  });
});
