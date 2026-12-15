import type { PoppyAccountSummary } from "../../../shared/types/poppy";
import type { PoppyDeps } from "./deps";

export type Challenge = { scheme: "Bearer" | "DPoP"; error: string | null; scope: string[] | null };

const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+/;

type Raw = { scheme: string; params: Map<string, string> };

function readQuoted(text: string, from: number): { value: string; end: number } {
  let value = "";
  let index = from + 1;
  while (index < text.length && text[index] !== "\"") {
    if (text[index] === "\\" && index + 1 < text.length) index++;
    value += text[index];
    index++;
  }
  return { value, end: index + 1 };
}

function readRaw(header: string): Raw[] {
  const challenges: Raw[] = [];
  let rest = header;
  let current: Raw | undefined;
  while (rest.length > 0) {
    rest = rest.replace(/^[\s,]+/, "");
    const name = TOKEN.exec(rest)?.[0];
    if (!name) break;
    const after = rest.slice(name.length);
    const equals = /^\s*=\s*/.exec(after);
    if (equals && current && !/^\s*=\s*(?:,|$)/.test(after)) {
      const valueStart = after.slice(equals[0].length);
      if (valueStart.startsWith("\"")) {
        const quoted = readQuoted(valueStart, 0);
        current.params.set(name.toLowerCase(), quoted.value);
        rest = valueStart.slice(quoted.end);
      }
      else {
        const token = TOKEN.exec(valueStart)?.[0] ?? "";
        current.params.set(name.toLowerCase(), token);
        rest = valueStart.slice(token.length);
      }
      continue;
    }
    current = { scheme: name, params: new Map() };
    challenges.push(current);
    rest = after.replace(/^\s+[A-Za-z0-9._~+/-]+=*\s*(?=,|$)/, "");
  }
  return challenges;
}

export function parseChallenges(header: string | null): Challenge[] {
  if (header === null) return [];
  return readRaw(header).flatMap((raw): Challenge[] => {
    const lowered = raw.scheme.toLowerCase();
    const scheme = lowered === "bearer" ? "Bearer" : lowered === "dpop" ? "DPoP" : undefined;
    if (scheme === undefined) return [];
    const scope = raw.params.get("scope");
    return [{
      scheme,
      error: raw.params.get("error") ?? null,
      scope: scope === undefined ? null : scope.split(" ").filter((entry) => entry !== ""),
    }];
  });
}

export function challengeError(challenges: readonly Challenge[]): string | null {
  return challenges.find((challenge) => challenge.error !== null)?.error ?? null;
}

export function challengeScope(challenges: readonly Challenge[]): string[] | null {
  return challenges.find((challenge) => challenge.scope !== null)?.scope ?? null;
}

export type AccountChoice =
  | { kind: "send_with"; accountId: string }
  | { kind: "sign_in"; target: { kind: "new" } | { kind: "account"; accountId: string } }
  | { kind: "error"; code: "signed_out" | "account_choice_needed" | "scope_unknown" };

export function chooseAccount(_deps: PoppyDeps, input: {
  accounts: PoppyAccountSummary[];
  needed: string[] | null;
  sentWith: string | null;
  requested: string | null;
}): AccountChoice {
  const { needed } = input;
  if (needed === null) return { kind: "error", code: "scope_unknown" };
  const covers = (account: PoppyAccountSummary) => needed.every((scope) => account.scopes.includes(scope));
  const signedIn = input.accounts.filter((account) => account.status === "signed_in");
  const forAccount = (account: PoppyAccountSummary): AccountChoice => covers(account)
    ? { kind: "send_with", accountId: account.id }
    : { kind: "sign_in", target: { kind: "account", accountId: account.id } };

  if (input.requested !== null) {
    const requested = input.accounts.find((account) => account.id === input.requested);
    if (!requested) return { kind: "error", code: "account_choice_needed" };
    if (requested.status === "signed_out") return { kind: "error", code: "signed_out" };
    if (input.sentWith === requested.id) return { kind: "sign_in", target: { kind: "account", accountId: requested.id } };
    return forAccount(requested);
  }
  if (input.sentWith !== null) return { kind: "sign_in", target: { kind: "account", accountId: input.sentWith } };
  if (signedIn.length === 1) return forAccount(signedIn[0]!);
  if (signedIn.length > 1) return { kind: "error", code: "account_choice_needed" };
  if (input.accounts.length > 0) return { kind: "error", code: "signed_out" };
  return { kind: "sign_in", target: { kind: "new" } };
}
