import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..", "..");

const SKIPPED_DIRS = new Set(["node_modules", ".git", ".nuxt", ".output", ".eve", ".data", ".vercel", "repos"]);

function repoFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) {
      return SKIPPED_DIRS.has(entry.name) ? [] : repoFiles(join(dir, entry.name));
    }
    if (!entry.isFile() || entry.name.startsWith(".env")) return [];
    return [relative(root, join(dir, entry.name)).split(sep).join("/")];
  });
}

function filesMentioning(needles: readonly string[]): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const file of repoFiles(root)) {
    const text = readFileSync(join(root, file), "utf8");
    const hits = needles.filter((needle) => text.includes(needle));
    if (hits.length > 0) found.set(file, hits);
  }
  return found;
}

function outside(found: Map<string, string[]>, allowed: (file: string) => boolean) {
  return [...found].filter(([file]) => !allowed(file)).map(([file, hits]) => `${file}: ${hits.join(", ")}`);
}

const files = filesMentioning([
  "POPPY_ROOT_KEY",
  "POPPY_KEK",
  "openSecret",
  "sealSecret",
  "deriveSubkey",
  "parseKek",
  "parseRootKeys",
  "rootSigner",
  "createRootSigner",
]);

describe("Poppy secret boundary", () => {
  it("names the root key and KEK variables only in the engine, Poppy scripts, Poppy tests and docs", () => {
    const secretNames = new Map(
      [...files]
        .map(([file, hits]) => [file, hits.filter((hit) => hit.startsWith("POPPY_"))] as const)
        .filter(([, hits]) => hits.length > 0),
    );
    const allowed = (file: string) =>
      file.startsWith("server/utils/poppy/")
      || file.startsWith("scripts/poppy/")
      || file.startsWith("test/poppy/")
      || file.startsWith("docs/")
      || file === "AGENTS.md"
      || file === "GLOSSARY.md";
    expect(outside(secretNames, allowed)).toEqual([]);
  });

  it("names the secret helpers only in the engine, Poppy tests and docs", () => {
    const helperNames = new Map(
      [...files]
        .map(([file, hits]) => [file, hits.filter((hit) => !hit.startsWith("POPPY_"))] as const)
        .filter(([, hits]) => hits.length > 0),
    );
    const allowed = (file: string) =>
      file.startsWith("server/utils/poppy/") || file.startsWith("test/poppy/") || file.startsWith("docs/");
    expect(outside(helperNames, allowed)).toEqual([]);
  });
});
