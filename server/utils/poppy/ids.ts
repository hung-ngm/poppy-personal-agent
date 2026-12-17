import { randomBytes } from "node:crypto";

export type LocalIdPrefix = "pco" | "pac" | "pky" | "pss" | "pcv";

export function randomToken(): string {
  return randomBytes(16).toString("base64url");
}

export function newLocalId(prefix: LocalIdPrefix): string {
  return `${prefix}_${randomToken()}`;
}
