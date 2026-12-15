import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { confirmAdd } from "../../server/utils/poppy/added-companies";
import type { PoppyDeps } from "../../server/utils/poppy/deps";

const root = join(import.meta.dirname, "..", "..");
const ENGINE_FILE = "server/utils/poppy/added-companies.ts";
const LOGIN_SESSION_FILE = "server/utils/poppy/login-session.ts";

function filesUnder(...dirs: string[]): string[] {
  return dirs.flatMap((dir) => readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
    .map((entry) => join(root, dir, entry))
    .filter((path) => statSync(path).isFile())
    .map((path) => relative(root, path).split(sep).join("/")));
}

const read = (file: string) => readFileSync(join(root, file), "utf8");
const mentioning = (files: string[], pattern: RegExp) => files.filter((file) => pattern.test(read(file))).sort();

const routes = filesUnder("server/api", "server/routes");
const ACTS = [
  { name: "confirmAdd", file: "server/api/poppy/add/[id]/confirm.post.ts" },
  { name: "declineAdd", file: "server/api/poppy/add/[id]/decline.post.ts" },
  { name: "forgetCompany", file: "server/api/poppy/companies/[id].delete.ts" },
  { name: "signOutAccount", file: "server/api/poppy/accounts/[id]/sign-out.post.ts" },
] as const;

function functionBody(text: string, name: string): { start: number; end: number } {
  const start = text.indexOf(`export async function ${name}(`);
  const next = text.indexOf("\nexport ", start + 1);
  return { start, end: next === -1 ? text.length : next };
}

describe("authority to add a Company", () => {
  it.each(ACTS)("lets only $file call $name", ({ name, file }) => {
    expect(mentioning(routes, new RegExp(`\\b${name}\\b`))).toEqual([file]);
  });

  it.each(ACTS)("makes $file require a login session before $name and never the internal bearer", ({ name, file }) => {
    const text = read(file);
    const guard = text.indexOf("requireLoginSessionUser(");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(text.indexOf(`${name}(`));
    expect(text).not.toContain("requireInternalRequest");
  });

  it("keeps the login session and the acts out of the internal API", () => {
    const internal = filesUnder("server/api/internal");
    expect(internal.length).toBeGreaterThan(0);
    expect(mentioning(internal, /LoginSessionUserId|requireLoginSessionUser|confirmAdd|declineAdd|forgetCompany|signOutAccount|forgetAllCompanies/)).toEqual([]);
  });

  it("lets only the account deletion hook in server/utils/auth.ts import forgetAllCompanies", () => {
    const files = filesUnder("server", "agent", "app", "shared", "scripts").filter((file) => /\.(ts|vue|mjs)$/.test(file));
    expect(mentioning(files, /\bforgetAllCompanies\b/)).toEqual(["server/utils/auth.ts", ENGINE_FILE]);
    expect(read("server/utils/auth.ts")).toMatch(/await import\("\.\/poppy\/added-companies"\)/);
    expect(read("server/utils/auth.ts")).not.toMatch(/^import .*added-companies/m);
  });

  it("brands a login session user id in one place only", () => {
    const files = filesUnder("server", "agent", "app", "shared").filter((file) => /\.(ts|vue)$/.test(file));
    expect(mentioning(files, /as LoginSessionUserId/)).toEqual([LOGIN_SESSION_FILE]);
  });

  it("writes status added only inside confirmAdd", () => {
    const writes = /status:\s*["'`]added["'`]|status\s*=\s*'added'/g;
    const found = filesUnder("server").flatMap((file) => [...read(file).matchAll(writes)].map((match) => ({ file, at: match.index })));
    const body = functionBody(read(ENGINE_FILE), "confirmAdd");
    expect(found.length).toBeGreaterThan(0);
    for (const write of found) {
      expect(write.file).toBe(ENGINE_FILE);
      expect(write.at).toBeGreaterThan(body.start);
      expect(write.at).toBeLessThan(body.end);
    }
  });

  it("gives the Eve service no route that carries a login session", () => {
    expect(mentioning(filesUnder("agent"), /\/api\/poppy\//)).toEqual([]);
  });

  it("refuses a plain string where a login session user id is required", () => {
    const plainString = (deps: PoppyDeps) =>
      // @ts-expect-error a plain string is not a login session user id
      confirmAdd(deps, "user-id", "row-id");
    expect(plainString).toBeTypeOf("function");
  });
});
