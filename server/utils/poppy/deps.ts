import { db } from "@nuxthub/db";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import { poppyConfig } from "./config";
import type { PoppyConfig } from "./config";
import { createSafeFetch } from "./fetch";
import type { SafeFetch, SafeFetchOptions } from "./fetch";
import { deriveSubkey } from "./kek";
import { rootSigner } from "./signer";
import type { RootSigner } from "./signer";

export type PoppyDb = PgDatabase<PgQueryResultHKT>;

export type PoppyDeps = {
  config: PoppyConfig;
  db: PoppyDb;
  fetch: SafeFetch;
  signer: RootSigner;
  requestIdKey: Uint8Array;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
};

export const REQUEST_ID_KEY_INFO = "poppy request id v1";

export function productionFetchOptions(config: PoppyConfig): SafeFetchOptions {
  return { loopbackEntry: config.loopbackEntry };
}

let engineDb: PoppyDb | undefined;

function productionDb(): PoppyDb {
  return (engineDb ??= drizzle({ client: db.$client }));
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function poppyDeps(): Promise<PoppyDeps | null> {
  const config = await poppyConfig();
  const signer = config && await rootSigner();
  if (!config || !signer) return null;
  return {
    config,
    db: productionDb(),
    fetch: createSafeFetch(productionFetchOptions(config)),
    signer,
    requestIdKey: deriveSubkey(REQUEST_ID_KEY_INFO),
    now: Date.now,
    sleep,
  };
}
