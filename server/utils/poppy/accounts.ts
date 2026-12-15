import type { AccountRow } from "../../db/schema/poppy";
import type { PoppyAccountSummary } from "../../../shared/types/poppy";

export function scopeList(scopes: string): string[] {
  return scopes.split(" ").filter((scope) => scope !== "");
}

export function scopeText(scopes: Iterable<string>): string {
  return [...new Set(scopes)].filter((scope) => scope !== "").sort().join(" ");
}

export function accountSummary(row: AccountRow): PoppyAccountSummary {
  return {
    id: row.id,
    label: row.label,
    status: row.status,
    signedOutBy: row.signedOutBy,
    scopes: scopeList(row.scopes),
  };
}
