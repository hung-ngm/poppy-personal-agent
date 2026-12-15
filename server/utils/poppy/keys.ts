import { createHash, createPrivateKey, generateKeyPairSync } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { decodeJwt } from "jose";
import { poppyKeys } from "../../db/schema/poppy";
import type { AddedCompanyRow } from "../../db/schema/poppy";
import type { PoppyDeps } from "./deps";
import { newLocalId } from "./ids";
import { openSecret, sealSecret } from "./kek";
import type { EcPublicJwk } from "./root-key";

export const DELEGATION_LIFETIME_S = 4 * 60 * 60;
export const SIGNING_MARGIN_S = 60;

export type LiveKey = {
  id: string;
  privateKey: KeyObject;
  publicJwk: EcPublicJwk;
  thumbprint: string;
  delegation: string;
  iat: number;
  exp: number;
};

export type DelegationHeader = { alg: "ES256"; typ: "poppy-delegation+jwt"; kid: string };
export type DelegationClaims = { iss: string; cnf: { jwk: EcPublicJwk }; iat: number; exp: number; jti: string };

export type KeyHolder = Pick<AddedCompanyRow, "id" | "userId" | "companyUserId">;

type KeyRow = typeof poppyKeys.$inferSelect;

export function jwkThumbprint(jwk: EcPublicJwk): string {
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  return createHash("sha256").update(canonical).digest("base64url");
}

export function needsRotation(key: { iat: number; exp: number }, nowS: number): boolean {
  return nowS >= key.iat + (key.exp - key.iat) / 2;
}

const sealContext = (id: string) => `poppy_keys.sealed_private_jwk:${id}`;
const seconds = (date: Date) => Math.floor(date.getTime() / 1000);

function delegationWindow(row: KeyRow): { iat: number; exp: number } | undefined {
  if (row.delegation === null || row.delegationIat === null || row.delegationExp === null) return undefined;
  return { iat: seconds(row.delegationIat), exp: seconds(row.delegationExp) };
}

function liveKey(row: KeyRow, window: { iat: number; exp: number }): LiveKey {
  const privateJwk = JSON.parse(openSecret(row.sealedPrivateJwk, sealContext(row.id)));
  return {
    id: row.id,
    privateKey: createPrivateKey({ key: privateJwk, format: "jwk" }),
    publicJwk: row.publicJwk,
    thumbprint: row.thumbprint,
    delegation: row.delegation!,
    ...window,
  };
}

async function delegatedRow(deps: PoppyDeps, companyUserId: string): Promise<KeyRow | undefined> {
  const [row] = await deps.db
    .select()
    .from(poppyKeys)
    .where(and(eq(poppyKeys.companyUserId, companyUserId), eq(poppyKeys.kind, "delegated")))
    .limit(1);
  return row;
}

export async function delegatedKeyFor(deps: PoppyDeps, added: KeyHolder): Promise<LiveKey> {
  const { companyUserId } = added;
  if (companyUserId === null) throw new TypeError("a delegated key serves one Company User ID, and this row has none");
  const nowS = Math.floor(deps.now() / 1000);

  const current = await delegatedRow(deps, companyUserId);
  const currentWindow = current && delegationWindow(current);
  if (current && currentWindow && !needsRotation(currentWindow, nowS)) return liveKey(current, currentWindow);

  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { x, y } = publicKey.export({ format: "jwk" });
  const publicJwk: EcPublicJwk = { kty: "EC", crv: "P-256", x: x!, y: y! };
  const delegation = await deps.signer.signDelegation({ delegatedKey: publicJwk, lifetimeSeconds: DELEGATION_LIFETIME_S, now: nowS });
  const { iat, exp } = decodeJwt(delegation) as Pick<DelegationClaims, "iat" | "exp">;
  const id = newLocalId("pky");
  const thumbprint = jwkThumbprint(publicJwk);

  const inserted = await deps.db.transaction(async (tx) => {
    if (current) await tx.delete(poppyKeys).where(eq(poppyKeys.id, current.id));
    return tx
      .insert(poppyKeys)
      .values({
        id,
        userId: added.userId,
        addedCompanyId: added.id,
        companyUserId,
        kind: "delegated",
        sealedPrivateJwk: sealSecret(JSON.stringify(privateKey.export({ format: "jwk" })), sealContext(id)),
        publicJwk,
        thumbprint,
        delegation,
        delegationIat: new Date(iat * 1000),
        delegationExp: new Date(exp * 1000),
      })
      .onConflictDoNothing()
      .returning({ id: poppyKeys.id });
  });
  if (inserted.length > 0) return { id, privateKey, publicJwk, thumbprint, delegation, iat, exp };

  const winner = await delegatedRow(deps, companyUserId);
  const winnerWindow = winner && delegationWindow(winner);
  if (!winner || !winnerWindow) throw new Error("another call rotated the delegated key, and its row is gone");
  return liveKey(winner, winnerWindow);
}
