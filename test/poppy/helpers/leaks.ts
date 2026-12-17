import { decodeJwt, decodeProtectedHeader } from "jose";
import { poppyAddedCompanies, poppySessions } from "../../../server/db/schema/poppy";
import type { PoppyDeps } from "../../../server/utils/poppy/deps";
import type { MockCompany } from "../mock-company";

type Json = Record<string, unknown>;

const asObject = (value: unknown): Json => (typeof value === "object" && value !== null ? value as Json : {});

function add(into: Set<string>, ...values: unknown[]): void {
  for (const value of values) if (typeof value === "string" && value !== "") into.add(value);
}

function messageParts(message: unknown, into: Set<string>): void {
  const fields = asObject(message);
  add(into, fields.id, fields.text, fields.as_of_request);
}

function jwtParts(token: string, into: Set<string>): void {
  into.add(token);
  try {
    const claims = decodeJwt(token);
    for (const name of ["sid", "sub", "jti"] as const) {
      if (typeof claims[name] === "string") into.add(claims[name]);
    }
    const delegation = decodeProtectedHeader(token).poppy_dlg;
    if (typeof delegation === "string") into.add(delegation);
  }
  catch {
    return;
  }
}

export async function collectSecrets(deps: PoppyDeps, mock: MockCompany): Promise<string[]> {
  const secrets = new Set<string>();
  for (const request of mock.requests) {
    const session = request.headers["poppy-session"];
    if (session) jwtParts(session, secrets);
    if (request.query.length > 1) secrets.add(request.query);
    if (request.body) {
      try {
        const body = asObject(JSON.parse(request.body));
        add(secrets, body.id);
        messageParts(body.message, secrets);
      }
      catch {
        secrets.add(request.body);
      }
    }
  }
  for (const conversation of mock.conversations.values()) {
    secrets.add(conversation.id);
    for (const event of conversation.events) {
      add(secrets, event.id);
      messageParts(event.message, secrets);
    }
  }
  for (const row of await deps.db.select({ sid: poppySessions.sid }).from(poppySessions)) secrets.add(row.sid);
  for (const row of await deps.db.select({ companyUserId: poppyAddedCompanies.companyUserId }).from(poppyAddedCompanies)) {
    if (row.companyUserId) secrets.add(row.companyUserId);
  }
  return [...secrets];
}

export function expectNothingLeaked(haystack: string, secrets: readonly string[]): void {
  const leaked = secrets.filter((secret) => haystack.includes(secret));
  if (leaked.length > 0) throw new Error(`found ${leaked.length} secret value(s) where none belong: ${leaked.map((secret) => secret.slice(0, 12)).join(", ")}`);
}
