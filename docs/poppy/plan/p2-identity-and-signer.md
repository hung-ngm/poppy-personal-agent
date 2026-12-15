# P2. Signer, identity routes, opt-in config, Vitest

Back to the [plan](README.md). Decisions behind this step are [ADR 0002](../../adr/0002-identity-pinned-to-one-origin.md) and [ADR 0004](../../adr/0004-server-held-root-key-no-blind-signing.md).

Source shorthand used below.

- `spec 1.0:N` is line N of `repos/personal-agent-protocol/content/versions/1.0/spec.mdx`.
- `guides 1.0:N` is line N of `repos/personal-agent-protocol/content/versions/1.0/guides.mdx`.
- `CIMD-03 §N` is section N of draft-ietf-oauth-client-id-metadata-document-03, read on datatracker during research.
- `7523bis-11 §N` is section N of draft-ietf-oauth-rfc7523bis-11, read on datatracker for this step.
- README sections are cited by their headings. `0002:N` and `0004:N` are lines of those ADRs.
- Names that other steps call are listed in the README section "Shared engine exports". P2 owns the config, the root-key signer, the KEK helper, and the identity-origin guard.
- **Verified** means read in a source. **Inferred** means it follows from verified facts but has not run. **Guess** means no direct evidence.

## Goal

Give the deployment its permanent Poppy identity, served only on the identity origin and signed by one root-key signer, behind an opt-in config, with Vitest in place for every later step.

## Depends on

- [x] Nothing in this plan. P2 landed as commits straight to `main`, before the plan moved to pull requests on 2026-12-15. Poppy stayed off in production until the Operator checkpoint below.

P2 has an Operator checkpoint. The Operator confirms the exact `client_id` URL before the four variables are set in production, because the URL is permanent once a Company has seen it (README, "How work lands" and "Public routes"). Until then every P2 commit lands with Poppy off.

## Files

| Action | Path | Purpose |
|---|---|---|
| create | `server/utils/poppy/errors.ts` | The three error classes the engine throws. |
| create | `server/utils/poppy/config.ts` | `poppyConfig()` and `parseIdentityOrigin`, the owner-written piece. |
| create | `server/utils/poppy/root-key.ts` | Parses and checks `POPPY_ROOT_KEY`. |
| create | `server/utils/poppy/kek.ts` | `sealSecret` and `openSecret` with `POPPY_KEK`. |
| create | `server/utils/poppy/signer.ts` | The `RootSigner` interface and its environment-key implementation. |
| create | `server/utils/poppy/identity.ts` | Client metadata, the key set, and the identity response. |
| create | `server/routes/poppy/agent.json.get.ts` | `GET /poppy/agent.json`. |
| create | `server/routes/poppy/jwks.json.get.ts` | `GET /poppy/jwks.json`. |
| create | `scripts/poppy/generate-keys.mjs` | Operator script that prints a new root key and KEK. |
| create | `scripts/poppy/mock-company.ts` | The `pnpm poppy:mock` entry. A stub until P3 fills it. |
| create | `scripts/poppy/prod-check.mjs` | The `pnpm poppy:prod-check` entry. Runs the boxes of the README production check that need no login. |
| create | `vitest.config.ts` | Vitest set-up. |
| create | `tsconfig.test.json` | Type-checks tests and the modules they import outside Nuxt. |
| create | `test/poppy/helpers/env.ts` | Sets and restores the four Poppy variables with a freshly generated key. |
| create | `test/poppy/config.test.ts`, `test/poppy/identity-origin.test.ts`, `test/poppy/root-key.test.ts`, `test/poppy/kek.test.ts`, `test/poppy/signer.test.ts`, `test/poppy/identity.test.ts`, `test/poppy/boundary.test.ts`, `test/poppy/identity.live.test.ts` | Unit and live tests. |
| create | `test/poppy/signer.bench.ts` | Perf probe. |
| edit | `package.json`, `pnpm-lock.yaml` | `jose` dependency, `vitest` dev dependency, four scripts. |
| edit | `docs/ENVIRONMENT.md` | New "Poppy (optional)" section. |
| edit | `AGENTS.md` | Four Quick Reference rows, `pnpm test`, `pnpm poppy:keys`, `pnpm poppy:mock`, and `pnpm poppy:prod-check`. |

`/poppy/callback` is not created here. P6 owns its handler. P2 only lists it in `redirect_uris`.

## The one change

With the four Poppy variables set, `https://<identity origin>/poppy/agent.json` and `/poppy/jwks.json` publish a permanent Personal Agent identity backed by one root-key signer, every other origin answers 404, and `pnpm test` runs.

## Protocol rules

| Rule | Source |
|---|---|
| The `client_id` is an HTTPS URL that returns the client metadata document. | spec 1.0:475-478, CIMD-03 §3 |
| The document's `client_id` equals the URL it was fetched from. | spec 1.0:491, guides 1.0:729-730 |
| Companies fetch the client metadata without following redirects, so the identity origin must answer 200 itself. | spec 1.0:1079-1080, guides 1.0:729 |
| The document is JSON served with status 200. | CIMD-03 §4 |
| The document holds no `client_secret`. | CIMD-03 §4.1 |
| `jwks_uri` is an HTTPS URL on the same domain as `client_id` and holds public keys only. | spec 1.0:492-494 |
| Each `redirect_uris` entry is an HTTPS URL on the same domain as `client_id`. | spec 1.0:495-497 |
| `token_endpoint_auth_method` is `private_key_jwt`, and assertions are signed by a key from `jwks_uri`. | spec 1.0:498-500 |
| Every key in `jwks_uri` has a `kid`. A delegation's `kid` names the key that signed it. | guides 1.0:99, spec 1.0:1015 |
| Sign client assertions and delegations with ES256. Never `none` or a symmetric algorithm. | guides 1.0:43-48, spec 1.0:511-512, spec 1.0:1012-1013 |
| The client assertion's `aud` is the Company's issuer as one string, compared character for character. | spec 1.0:501-506 |
| The client assertion has `iat`, a unique unguessable `jti`, and `exp` at most 5 minutes after `iat`. | spec 1.0:507-510, guides 1.0:62-63 |
| Every `jti` has at least 128 random bits. | guides 1.0:60-61 |
| Client assertions should carry `typ` `client-authentication+jwt` (SHOULD). Servers should not reject a JWT for lacking it. | 7523bis-11 §4 (verified) |
| The delegation has `typ` `poppy-delegation+jwt`, `iss` equal to `client_id`, `cnf.jwk` with no private members, `exp` at most 24 hours after `iat`, and a `jti`. | spec 1.0:1012-1021 |
| A delegation names no User ID, Agent ID, Company issuer, or anything else about the User or the Companies. | spec 1.0:1022-1023 |
| Round a delegation's `iat` down to the hour and keep its lifetime to a few hours. | guides 1.0:320-323 |
| Private keys stay out of model context. | spec 1.0:2444-2447, guides 1.0:324 |
| Publish a key before signing with it. Keep an old key until everything it signed has expired. Removing a key revokes its delegations once Company caches expire. | guides 1.0:100-103, spec 1.0:2532-2534 |
| Companies cache key sets per HTTP headers, within a minute and a day. | guides 1.0:131-132 |
| Keep the client private key in a key service that signs without exporting it. v1 holds it in a sensitive environment variable instead. | guides 1.0:343-344, 0004:3 |
| The identity routes answer only on the identity origin, previews included. | 0002:3 |

## Build instructions

### Part A. Tooling

1. Add the libraries.
   - Run `pnpm add jose@^6`. `jose` 6.2.3 is already in the lockfile through `better-auth` (verified in `node_modules/.pnpm`), so the direct dependency adds no new package version.
   - Run `pnpm add -D vitest`. Then run `pnpm why vite` and check that no peer warning names Vitest. The repo has Vite 8.3.6 and Node 24.22.3. Vitest 5 needs Vite 6.4 or later and Node 22.12 or later (Context7, not checked against the installed package).

2. **JOSE choice.** Use `jose`, not a port of the validator's `jose.ts` onto WebCrypto.
   - Tests need a verifier the signer did not write. A hand-written port would sign and verify with the same base64url, header and signature-encoding code, so a shared bug passes its own tests. `jwtVerify` checks `typ`, `alg`, `aud`, `iss` and `maxTokenAge` itself.
   - `calculateJwkThumbprint` gives the RFC 7638 thumbprint without hand-built canonical JSON.
   - P3's Mock Company is strict and verifies with the same functions.
   - The `RootSigner` interface hides the library from callers (0004:7), so a later key service replaces the implementation only.
   - The port would remove one dependency. It is the rejected option.
   - `POPPY_KEK` uses `node:crypto` AES-256-GCM, not JWE. Compact JWE binds extra data only through its protected header, so the context would be stored in every ciphertext and checked by hand on open. GCM with the context as additional authenticated data stores nothing extra.

3. `package.json` scripts.
   - `"test": "vitest run"`.
   - `"poppy:keys": "node scripts/poppy/generate-keys.mjs"`.
   - `"poppy:prod-check": "node scripts/poppy/prod-check.mjs"`.
   - `"poppy:mock": "node scripts/poppy/mock-company.ts"`. The README promises this command from P2 on (README, "Local development"). P2 creates `scripts/poppy/mock-company.ts` as a stub with no imports. It prints `The Mock Company lands in P3.` to stderr and exits with code 1. P3 replaces the body. Node 24 strips the types of a `.ts` file with no imports (inferred, P3 confirms it with a dry run).
   - `"typecheck": "nuxt typecheck && tsc -p tsconfig.agent.json && tsc -p tsconfig.test.json"`. AGENTS.md asks that `pnpm typecheck` keep covering every half.

4. `vitest.config.ts`.

   ```ts
   import { defineConfig } from "vitest/config";

   export default defineConfig({
     test: {
       include: ["test/**/*.test.ts"],
       environment: "node",
       benchmark: { include: ["test/**/*.bench.ts"] },
     },
   });
   ```

5. `tsconfig.test.json`. Copy `tsconfig.agent.json` and set `include` to `["test/**/*.ts", "vitest.config.ts"]`. The engine modules that tests import are then type-checked by plain `tsc`, so a Nitro auto-import inside them fails `pnpm typecheck`.

6. **Engine import rule for P2.** Every module P2 creates under `server/utils/poppy/` imports only `node:*`, `jose`, and relative paths. No Nitro auto-imports, no runtime import from `h3`, no `#imports`, no `~~` alias. `h3` does not resolve from the repo root outside Nuxt (verified, no `node_modules/h3`). The route files under `server/routes/poppy/` are the only P2 files that use Nitro auto-imports.

   Nitro auto-imports every export under `server/utils/**/*` into all server code (verified, nitropack 2.13.6 `dist/core/index.mjs:312-313`). An engine export is therefore callable from any server file without an import line. The boundary test in step 17 makes up for that.

### Part B. The engine

7. `server/utils/poppy/errors.ts` and `server/utils/poppy/config.ts`.

   ```ts
   // errors.ts. Messages name a variable and a reason, never a value.
   export class PoppyConfigError extends Error {
     constructor(readonly variable: string, readonly reason: string);
   }
   export class PoppyNotConfiguredError extends Error {}
   export class PoppySecretError extends Error {}
   ```

   ```ts
   export type PoppyConfig = {
     identityOrigin: string;          // e.g. "https://agent.example.com"
     clientId: string;                // `${identityOrigin}/poppy/agent.json`
     jwksUri: string;                 // `${identityOrigin}/poppy/jwks.json`
     redirectUri: string;             // `${identityOrigin}/poppy/callback`
     companyAllowlist: readonly string[];
     loopbackEntry: string | null;    // e.g. "localhost:4010", local development only
   };

   export function poppyConfig(env?: NodeJS.ProcessEnv): Promise<PoppyConfig | undefined>;
   export function isAllowedDomain(config: PoppyConfig, domain: string): boolean;

   export function parseIdentityOrigin(
     raw: string | undefined,
     runtime: { onVercel: boolean },
   ): string | undefined;
   ```

   `poppyConfig` behaviour, with `env` defaulting to `process.env`.
   - Returns `undefined` when any of `POPPY_IDENTITY_ORIGIN`, `POPPY_ROOT_KEY`, `POPPY_KEK` or `POPPY_COMPANY_ALLOWLIST` is unset or blank. That is Poppy off (README, "Environment variables").
   - Parses the origin with `parseIdentityOrigin(raw, { onVercel: env.VERCEL === "1" })`. `VERCEL=1` is a Vercel system variable (inferred, not checked in this repo).
   - Requires the identity origin to equal `new URL(env.BETTER_AUTH_URL).origin`, because the three act pages need a login session (README, "Environment variables"). An unset or different `BETTER_AUTH_URL` turns Poppy off with the line `[poppy] off: POPPY_IDENTITY_ORIGIN differs from BETTER_AUTH_URL`.
   - Validates the key set with `parseRootKeys` (step 8) and the KEK with `parseKek` (step 9). It keeps neither secret in the returned object.
   - Splits the allowlist on commas, trims, lowercases, and drops empty items. An empty result is Poppy off.
   - Each entry is an ASCII host name of letters, digits, hyphens and dots, with no scheme, path, port, wildcard or trailing dot. A Unicode domain is written in its `xn--` form. Any other entry turns Poppy off and names the variable.
   - One loopback entry, `localhost:<port>`, is accepted only when the identity origin is an `http://localhost` origin, which `parseIdentityOrigin` allows only off Vercel (README, "Local development"). It is kept in `companyAllowlist` and also in `loopbackEntry`. On Vercel, or with a second loopback entry, Poppy is off. `loopbackEntry` is `null` otherwise.
   - `isAllowedDomain(config, domain)` lowercases `domain` and checks exact membership in `companyAllowlist`. There is no suffix match and no `www.` folding. P3's discovery calls it for every redirect hop, and P3's request function calls it for the Company's domain before every send. P4 normalizes the domains that the Eve agent proposes.
   - An invalid value turns Poppy off and logs one line, `[poppy] off: <VARIABLE> <reason>`, once per distinct set of values. The line never contains a value.
   - Memoizes the result per distinct set of the four raw values and `BETTER_AUTH_URL`, so tests can change `env` between cases.

8. `server/utils/poppy/root-key.ts`.

   ```ts
   import type { JWK } from "jose";

   export type EcPublicJwk = { kty: "EC"; crv: "P-256"; x: string; y: string };
   export type RootPublicJwk = EcPublicJwk & { kid: string; alg: "ES256"; use: "sig" };
   export type RootKeyMaterial = { kid: string; publicJwk: RootPublicJwk; privateJwk: JWK };

   export function parseRootKeys(raw: string): Promise<RootKeyMaterial[]>;
   ```

   `parseRootKeys` throws `PoppyConfigError("POPPY_ROOT_KEY", reason)` unless all of these hold.
   - The value is one JSON object, a JWK Set `{"keys":[...]}` with at least one key (README, "Environment variables"). A bare JWK is refused. The first key signs. Every key is published, so a new key can be published before it signs and an old key kept until its delegations expire (guides 1.0:100-103).
   - No two keys share a `kid`.
   - Each key's members are only `kty`, `crv`, `x`, `y`, `d`, `kid`, `alg` and `use`. `kty` is `EC`, `crv` is `P-256`, and `x`, `y` and `d` are base64url strings that decode to 32 bytes.
   - `alg` is absent or `ES256`. `use` is absent or `sig`.
   - **The `kid` rule.** `kid` is present and equals the full RFC 7638 SHA-256 thumbprint of `{ kty, crv, x, y }`, as `calculateJwkThumbprint(publicMembers, "sha256")` returns it. The key generation script writes it. A mismatch is a misconfiguration. Sources are spec 1.0:1015 (the `kid` names the jwks key), guides 1.0:99, and spec 1.0:1039, which uses the RFC 7638 thumbprint as the `kid` of delegated keys. The validator's keygen slices the thumbprint to 16 characters. P2 keeps it whole so anyone can recompute it from the published key.
   - Self-test. `importJWK(privateJwk, "ES256")` succeeds, and a signature over a fixed payload verifies with `publicJwk`. That catches a `d` from one key pasted with `x` and `y` from another.
   - `publicJwk` is exactly `{ kty, crv, x, y, kid, alg: "ES256", use: "sig" }`, never with `d`. `alg` and `use` match the reference implementations (inferred).

9. `server/utils/poppy/kek.ts`.

   ```ts
   export function parseKek(raw: string): Buffer;
   export function sealSecret(plaintext: string, context: string): string;
   export function openSecret(sealed: string, context: string): string;
   export function deriveSubkey(info: string): Uint8Array;
   ```

   - `parseKek` accepts standard base64 that decodes to exactly 32 bytes and re-encodes to the same string. Otherwise it throws `PoppyConfigError("POPPY_KEK", reason)`.
   - `sealSecret` and `openSecret` read `POPPY_KEK` at call time through a memoized `parseKek`. Without it they throw `PoppyNotConfiguredError`.
   - Cipher is AES-256-GCM from `node:crypto` with a fresh 12-byte random IV for every seal and a 16-byte tag.
   - Additional authenticated data is the UTF-8 bytes of `poppy:v1:${context}`. `context` must be non-empty. The rule for later steps is `<table>.<column>:<row id>`, for example `poppy_keys.private_jwk:01J9...`, so a ciphertext copied to another row or column fails to open.
   - The envelope is `v1.` + base64url(IV) + `.` + base64url(ciphertext then tag). `v1` names the envelope format, not a KEK version.
   - `openSecret` throws `PoppySecretError("cannot open sealed secret")` for any failure, with no detail. The message never contains the plaintext, the context, or the envelope.
   - `deriveSubkey(info)` returns 32 bytes from HKDF-SHA256 over the KEK with an empty salt and `info` as UTF-8. `info` must be non-empty. P3 derives its request id key with `deriveSubkey("poppy request id v1")`, so the KEK itself never leaves this module. Without the KEK it throws `PoppyNotConfiguredError`.

10. `server/utils/poppy/signer.ts`. The one signer interface from 0004:7. P3 signs Session JWTs with delegated keys and never with this signer.

    ```ts
    import type { EcPublicJwk, RootKeyMaterial, RootPublicJwk } from "./root-key";

    export const CLIENT_ASSERTION_LIFETIME_SECONDS = 60;
    export const MAX_DELEGATION_LIFETIME_SECONDS = 86_400;

    export interface RootSigner {
      readonly kid: string;
      publicJwks(): Promise<{ keys: RootPublicJwk[] }>;
      signClientAssertion(input: { audience: string; now?: number }): Promise<string>;
      signDelegation(input: { delegatedKey: EcPublicJwk; lifetimeSeconds: number; now?: number }): Promise<string>;
    }

    export function createRootSigner(keys: readonly RootKeyMaterial[], clientId: string): RootSigner;
    export function rootSigner(): Promise<RootSigner | undefined>;
    ```

    - `now` is in seconds and defaults to `Math.floor(Date.now() / 1000)`. Tests pass it.
    - `kid` is the first key's `kid`. Every signature uses the first key.
    - `publicJwks` returns every key's `publicJwk`, in the order of `POPPY_ROOT_KEY`. It is async so a key service can replace the environment key without a change to callers (0004:7).
    - `rootSigner` returns `undefined` when `poppyConfig()` does. It imports the first private key once per distinct key value with `importJWK(keys[0].privateJwk, "ES256")` and caches it.
    - `signClientAssertion`.
      - Header `{ alg: "ES256", typ: "JWT", kid }`. The `typ` choice is an Operator decision. `JWT` matches the reference validator's assertions, which Companies already accept. 7523bis-11 §4 says assertions SHOULD use `client-authentication+jwt`, and that servers should not reject an untyped one. P2 picks `JWT` for interop with Cliffside Retail and leaves one constant to change.
      - Payload exactly `{ iss: clientId, sub: clientId, aud: audience, iat: now, exp: now + 60, jti }`.
      - `audience` is a non-empty string used as given, with no trailing-slash or case change (spec 1.0:501-503). The HTTPS policy for Company URLs belongs to P3's request function, so the Mock Company can run on plain HTTP.
      - `jti` is base64url of 16 random bytes from `node:crypto`.
    - `signDelegation`.
      - Header `{ alg: "ES256", typ: "poppy-delegation+jwt", kid }`.
      - Payload exactly `{ iss: clientId, cnf: { jwk: { kty, crv, x, y } }, iat, exp, jti }`, where `iat` is `Math.floor(now / 3600) * 3600` and `exp` is `iat + lifetimeSeconds`.
      - `delegatedKey` must have `kty` `EC` and `crv` `P-256`. Any `d` member throws, because a caller that passes a private key has a bug. Only `kty`, `crv`, `x` and `y` are copied.
      - `lifetimeSeconds` must be an integer from 1 to 86,400. Otherwise it throws.
      - It throws when `exp - now` is below 300. Rounding `iat` down can otherwise mint a delegation that is already expired, for example a 10-minute lifetime at 10:50.
      - The interface accepts no other claim, so no caller can add a User or Company value (spec 1.0:1022-1023).

11. `server/utils/poppy/identity.ts`.

    ```ts
    export type ClientMetadata = {
      client_id: string;
      client_name: string;
      jwks_uri: string;
      redirect_uris: [string];
      token_endpoint_auth_method: "private_key_jwt";
    };

    export type IdentityResponse = {
      status: 200 | 404;
      headers: Record<string, string>;
      body: string;
    };

    export function clientMetadata(config: PoppyConfig): ClientMetadata;
    export function guardIdentityOrigin(requestOrigin: string): Promise<PoppyConfig | undefined>;
    export function poppyIdentityResponse(document: "agent" | "jwks", requestOrigin: string): Promise<IdentityResponse>;
    ```

    `guardIdentityOrigin` is the identity-origin guard for every public route (README, "Public routes"). It returns the config when Poppy is on and `requestOrigin === config.identityOrigin` by plain string comparison, and `undefined` otherwise. The caller answers 404 on `undefined`. It takes a string, not an H3 event, so it keeps the engine import rule in step 6. P6's `/poppy/callback` calls it with `getRequestOrigin(event)`.

    The client metadata document, with keys in this order.

    ```json
    {
      "client_id": "<identity origin>/poppy/agent.json",
      "client_name": "V",
      "jwks_uri": "<identity origin>/poppy/jwks.json",
      "redirect_uris": ["<identity origin>/poppy/callback"],
      "token_endpoint_auth_method": "private_key_jwt"
    }
    ```

    - `client_name` is `agent.name` from `shared/agent.ts`, imported by relative path. Today it is `V`. It can change later, unlike `client_id`.
    - `logo_uri` is left out. The spec shows it only in an example (spec 1.0:484), and the repo has no logo asset. Adding it later changes no identity.
    - `redirect_uris` already lists `/poppy/callback`, although P6 builds the handler. Companies cache the document, so listing it now keeps the document unchanged when P6 lands.

    The key set is `{ "keys": [ { "kty": "EC", "crv": "P-256", "x": "...", "y": "...", "kid": "<thumbprint>", "alg": "ES256", "use": "sig" } ] }`, from `rootSigner().publicJwks()`, with one entry per key in `POPPY_ROOT_KEY`.

    `poppyIdentityResponse` behaviour.
    - 404 when `guardIdentityOrigin(requestOrigin)` is `undefined` or when `rootSigner()` is `undefined`. The 404 has headers `{ "cache-control": "no-store" }` and an empty body, so no cache keeps a 404 after Poppy turns on (inferred). CIMD-03 §6.2 also says fetchers must not cache errors.
    - 200 otherwise, with body `JSON.stringify(document)` and these headers.

      | Header | Value | Why |
      |---|---|---|
      | `content-type` | `application/json` | CIMD-03 §4 allows JSON. RFC 7517 also registers `application/jwk-set+json` for key sets. `application/json` is chosen for both documents because every JOSE library accepts it (inferred). |
      | `cache-control` | `public, max-age=3600` | A guess within the one-minute to one-day bounds that Companies apply (guides 1.0:131-132). One hour sets the rotation wait. A new key must be published an hour before it signs (guides 1.0:100-101). There is no `s-maxage`, so the Vercel CDN should not cache it (inferred). |
      | `x-content-type-options` | `nosniff` | Hygiene. |

12. Routes. Nitro maps `server/routes/poppy/agent.json.get.ts` to `GET /poppy/agent.json` (verified, nitropack 2.13.6 `scanServerRoutes` and `suffixRegex`, `dist/core/index.mjs:854` and `914-935`).
    - `server/routes/poppy/agent.json.get.ts` default-exports `defineEventHandler`. It calls `poppyIdentityResponse("agent", getRequestOrigin(event))`, with `getRequestOrigin` imported from `~~/server/utils/h3-node`. It then sets the status with `setResponseStatus`, the headers with `setResponseHeaders`, and returns `body`.
    - `server/routes/poppy/jwks.json.get.ts` does the same with `"jwks"`.
    - No `routeRules` entry and no `/poppy/**` middleware. P4's pages share the `/poppy/` prefix and set their own headers.
    - `getRequestOrigin` (`server/utils/h3-node.ts:12-21`) builds the origin from `x-forwarded-proto` and `x-forwarded-host`, else `http` and `Host`. On Vercel the edge sets both headers (inferred, live box L6 checks it). A client can send its own `x-forwarded-host`, but the documents are public, and their `client_id` always names the configured identity origin, so a forged header cannot create a second valid `client_id` (spec 1.0:491).

13. `scripts/poppy/generate-keys.mjs`. Operator script, plain JavaScript so Node runs it without a loader.
    - Uses `generateKeyPair("ES256", { extractable: true })`, `exportJWK` and `calculateJwkThumbprint` from `jose`, and `randomBytes` from `node:crypto`.
    - The root key is `{ kty, crv, x, y, d, kid, alg: "ES256", use: "sig" }` with `kid` per step 8. It is printed inside a JWK Set, `{"keys":[<key>]}`. The KEK is `randomBytes(32).toString("base64")`.
    - No flag prints two dotenv lines to stdout, `POPPY_ROOT_KEY='<json>'` and `POPPY_KEK=<base64>`.
    - `--root-key` prints only the JWK Set JSON. `--kek` prints only the base64. Both are meant for a pipe into `vercel env add`, so the secret never shows on screen.
    - Every mode prints `kid <thumbprint>` to stderr. The Operator records the `kid`, which is public.
    - The script writes no file.

### Part C. Documentation

14. `docs/ENVIRONMENT.md`. Add `## Poppy (optional)` between "GitHub (optional)" and "Local-only files", in the file's existing style.
    - One paragraph. Poppy is on only when the four variables are set. When off, the identity routes return 404 and the rest of the app is unchanged.
    - A table of the five variables from the README section "Environment variables" with value format, the environments to set, and who reads them. `POPPY_ROOT_KEY` and `POPPY_KEK` are added with `--sensitive`. `POPPY_IDENTITY_ORIGIN` must equal the origin of `BETTER_AUTH_URL`.
    - Generate. `pnpm -s poppy:keys --root-key | vercel env add POPPY_ROOT_KEY --environment production --sensitive`, then the same with `--kek` and `POPPY_KEK`. `vercel env add` reads the value from stdin (verified, CLI 66.0.0 help).
    - Rotate. Add a new key as the second entry of the set, wait one hour so cached key sets pick it up, move it first, and remove the old key once the longest delegation it signed has expired (guides 1.0:100-103).
    - Local development. Run `pnpm -s poppy:keys >> .env`, then add `POPPY_IDENTITY_ORIGIN=http://localhost:3000` and `POPPY_COMPANY_ALLOWLIST=localhost:4010`, with `BETTER_AUTH_URL=http://localhost:3000`. `localhost:4010` is the loopback entry where `pnpm poppy:mock` serves the Mock Company from P3 on (README, "Local development"). A local key is never the production key. `http://` and a loopback entry are accepted only off Vercel.
    - Preview. Do not set the Poppy variables for Preview (0002:7).
    - Production. Set `POPPY_IDENTITY_ORIGIN` once. Changing it makes a new Personal Agent, and every User signs in again everywhere (0002:7).
    - Keep `POPPY_KEK` in the Operator's own secret store as well. Losing it makes every stored key and token unreadable.
    - Only `server/utils/poppy/` reads these variables. Nothing under `agent/` reads them.

14a. `scripts/poppy/prod-check.mjs`. Operator script, plain JavaScript with no imports outside `node:*`.
    - Usage is `pnpm poppy:prod-check --origin <production origin> --expect-poppy on|off [--other-host <host>]`. It sends `GET` requests only, and only to the hosts it is given.
    - It checks that `/` and `/login` answer 200. With `--expect-poppy off` it checks that `/poppy/agent.json` and `/poppy/jwks.json` answer 404. With `--expect-poppy on` it checks that `/poppy/agent.json` answers 200 with `client_id` equal to the URL it fetched, that `/poppy/jwks.json` answers 200 with at least one key, and that `--other-host` answers 404 for both.
    - It prints one line per box, `PASS` or `FAIL` with the status it saw, and exits 1 on any `FAIL`. It never prints a response body.
    - It does not sign in. The chat turn, the existing tool, the settings pages, the deployment state, and the runtime logs stay boxes that a person or a browser session checks (README, "The production check").
    - **Check.** `pnpm poppy:prod-check --origin http://localhost:3000 --expect-poppy on` prints only `PASS` lines against `pnpm dev` with Poppy on, and `--expect-poppy off` prints only `PASS` lines with the four variables unset.

15. `AGENTS.md`. Add the rows `pnpm test` (Vitest), `pnpm poppy:keys` (print a new Poppy root key and KEK), `pnpm poppy:mock` (serve the Mock Company on `localhost:4010`), and `pnpm poppy:prod-check` (check the app in production) to Quick Reference.

### Part D. Tests

16. `test/poppy/helpers/env.ts`.

    ```ts
    export function withPoppyEnv(overrides?: Partial<Record<"POPPY_IDENTITY_ORIGIN" | "POPPY_ROOT_KEY" | "POPPY_KEK" | "POPPY_COMPANY_ALLOWLIST", string | undefined>>): Promise<{ kid: string; restore(): void }>;
    ```

    It generates a fresh root key set and KEK in memory, sets the four variables on `process.env` with `POPPY_IDENTITY_ORIGIN=http://localhost:3000` and `POPPY_COMPANY_ALLOWLIST=localhost:4010`, sets `BETTER_AUTH_URL=http://localhost:3000`, applies `overrides` where `undefined` deletes a variable, and `restore()` puts the old values back. No private key is committed.

17. Write the test files listed under Verification. `test/poppy/boundary.test.ts` reads files with `node:fs` and checks two rules.
    - It walks the repo and skips `node_modules`, `.git`, `.nuxt`, `.output`, `.eve`, `.data`, `.vercel`, `repos`, and every `.env*` file.
    - The strings `POPPY_ROOT_KEY` and `POPPY_KEK` appear only under `server/utils/poppy/`, `scripts/poppy/`, `test/poppy/`, `docs/`, and in `AGENTS.md` and `GLOSSARY.md`.
    - The identifiers `openSecret`, `sealSecret`, `deriveSubkey`, `parseKek`, `parseRootKeys`, `rootSigner` and `createRootSigner` appear only under `server/utils/poppy/`, `test/poppy/`, and `docs/`, because the plan itself names them.

18. Run `pnpm test`, `pnpm typecheck` and `pnpm lint`.

## Owner-written piece

`parseIdentityOrigin` in `server/utils/poppy/config.ts`, signature in step 7. It decides what the permanent `client_id` may look like, and what a typo in the variable does.

```ts
export function parseIdentityOrigin(
  raw: string | undefined,
  runtime: { onVercel: boolean },
): string | undefined {
  // owner-written, 5 to 10 lines
}
```

The trade-offs.

- **Plain HTTP on loopback.** Accepting `http://localhost:<port>` and `http://127.0.0.1:<port>` when `onVercel` is false lets every local live box and P3's Mock Company run without a tunnel. The spec requires HTTPS for every protocol URL (spec 1.0:107-110, CIMD-03 §3), so HTTPS everywhere would force a preview deploy or a tunnel for each local check. The live boxes below assume loopback HTTP is accepted off Vercel.
- **Reject or normalize.** A trailing slash, an upper-case host, an explicit `:443`, a path, a query, a fragment or userinfo can be refused, which turns Poppy off until the Operator fixes the value, or quietly normalized. Companies compare `client_id` as a plain string (CIMD-03 §3, spec 1.0:491), and it is permanent, so a normalization rule that changes later would make a new Personal Agent. Refusing is the safer default.
- **Whitespace.** `vercel env add` from a pipe may keep a trailing newline (guess). Trimming changes no meaning. Refusing is stricter and noisier.
- **What counts as Vercel.** The caller passes `onVercel` from `VERCEL === "1"`. A `NODE_ENV` check would also catch `nuxt preview` on a laptop and refuse loopback there.

**Chosen.** The value must already equal `new URL(raw).origin`, so every non-canonical form is refused rather than normalized: a trailing slash, `:443`, a path, a query, a fragment, userinfo, upper case, and surrounding whitespace. HTTPS is accepted anywhere. Plain HTTP is accepted only for the host `localhost` off Vercel, so `127.0.0.1` is refused and one loopback spelling stays in step with `BETTER_AUTH_URL`.

## Result you see

- `curl -s https://<identity origin>/poppy/agent.json` prints the five-field document whose `client_id` is that exact URL.
- `curl -s https://<identity origin>/poppy/jwks.json` prints one public key whose `kid` is the one `pnpm poppy:keys` printed.
- The same paths on any other origin, previews and the `*.vercel.app` production URL included, answer 404.
- `pnpm test` runs the Poppy tests. `docs/ENVIRONMENT.md` has a Poppy section.

## Verification

### Unit

Each file fails before P2, because the modules it imports do not exist, and passes after.

- [x] `test/poppy/identity-origin.test.ts`. Table for the owner-written piece. Rows marked "owner" are filled in by the owner with the choice they made.

  | `raw` | `onVercel` | Expected |
  |---|---|---|
  | `https://agent.example.com` | `true` | same string |
  | `https://agent.example.com/` | `true` | `undefined` |
  | `https://agent.example.com:443` | `true` | `undefined` |
  | `https://agent.example.com/poppy` | `true` | `undefined` |
  | `https://user@agent.example.com` | `true` | `undefined` |
  | `https://agent.example.com?x=1` | `true` | `undefined` |
  | `http://agent.example.com` | `false` | `undefined` |
  | `http://localhost:3000` | `false` | same string |
  | `http://localhost:3000` | `true` | `undefined` |
  | `http://127.0.0.1:3000` | `false` | `undefined` (owner) |
  | `https://Agent.Example.com` | `true` | `undefined` (owner) |
  | `"https://agent.example.com\n"` | `true` | `undefined` (owner) |
  | `undefined` and `""` | either | `undefined` |

- [x] `test/poppy/config.test.ts`.
  - With all four variables valid, `clientId`, `jwksUri` and `redirectUri` equal the identity origin plus `/poppy/agent.json`, `/poppy/jwks.json` and `/poppy/callback`.
  - `" A.example , b.example,, "` gives `["a.example", "b.example"]`.
  - Each of the four variables unset, and each blank, gives `undefined`. That is eight cases.
  - An invalid `POPPY_ROOT_KEY` gives `undefined` and one `console.error` call whose text contains `POPPY_ROOT_KEY` and none of the raw value.
  - Two calls with the same values return the same object. A changed value returns a new one.
  - `BETTER_AUTH_URL` unset, or set to `http://localhost:4000`, gives `undefined` and one log line that names `BETTER_AUTH_URL`.
  - `localhost:4010` in the allowlist gives `loopbackEntry: "localhost:4010"` off Vercel. With `VERCEL=1` and an `https://` identity origin it gives `undefined`. Two loopback entries give `undefined`.
  - The entries `https://a.example`, `a.example/x`, `*.example.com`, `a.example.` and `a.example:8443` each give `undefined`.
  - `isAllowedDomain` with `www.cliffside-retail.com` listed accepts `WWW.Cliffside-Retail.com` and refuses `cliffside-retail.com` and `www.cliffside-retail.com.evil.test`.
- [x] `test/poppy/root-key.test.ts`.
  - A generated key set parses, and each `kid` equals `calculateJwkThumbprint` of that key's public members.
  - A set of two keys parses into two entries in order.
  - Each of these throws `PoppyConfigError` naming `POPPY_ROOT_KEY`. A bare JWK. An empty set. Two keys with one `kid`. A key with a wrong `kid`. No `kid`. `crv` `P-384`. An RSA key. `alg` `ES384`. No `d`. An extra member. `x` and `y` from one key with `d` from another.
  - `publicJwk` has exactly the seven members and no `d`.
- [x] `test/poppy/kek.test.ts`.
  - `deriveSubkey` returns 32 bytes, the same bytes for the same `info`, and other bytes for another `info`.
  - Round trip of an ASCII string and of a string with multi-byte characters.
  - Two seals of the same plaintext differ.
  - Opening with another context throws `PoppySecretError`. So do a flipped ciphertext byte, a truncated envelope, and a `v2.` prefix.
  - A KEK of 31 bytes, and one with a stray character, turns Poppy off, and `sealSecret` then throws `PoppyNotConfiguredError`.
  - No error message contains the plaintext or the context.
- [x] `test/poppy/signer.test.ts`. Verify with `jwtVerify` and `createLocalJWKSet(await signer.publicJwks())`, never with signer code.
  - The client assertion verifies with `algorithms: ["ES256"]`, `audience: "https://issuer.example"` and `issuer: clientId`. With audience `https://issuer.example/` it fails.
  - Its header is exactly `{ alg: "ES256", typ: "JWT", kid }`. Its payload keys are exactly `iss`, `sub`, `aud`, `iat`, `exp` and `jti`. `sub` equals `iss`. `exp - iat` is 60.
  - `jti` decodes to 16 bytes, and 1,000 assertions have 1,000 distinct `jti` values.
  - The delegation verifies with `typ: "poppy-delegation+jwt"`. Its payload keys are exactly `iss`, `cnf`, `iat`, `exp` and `jti`. `iat % 3600` is 0. `exp - iat` equals the lifetime. `cnf.jwk` has exactly `kty`, `crv`, `x` and `y`.
  - A delegated key with `d` throws. Lifetimes 0, -1, 1.5 and 86,401 throw. 86,400 works. A 3,600-second lifetime at 10:59:00 throws, because only 60 seconds would remain.
  - With a two-key set, `publicJwks()` returns both keys, `kid` is the first key's, and every token verifies with the first key only.
- [x] `test/poppy/identity.test.ts`.
  - `"agent"` on `http://localhost:3000` gives 200, the three headers exactly, and a body that parses to exactly the five fields with the values in step 11.
  - `"jwks"` gives 200, one key with exactly seven members, and a body with no `"d"` anywhere.
  - Origins `http://127.0.0.1:3000` and `http://localhost:3000/` give 404, `cache-control: no-store`, and an empty body.
  - With `POPPY_KEK` deleted, both documents give 404.
  - An assertion from `rootSigner()` verifies against the parsed `"jwks"` body.
  - `guardIdentityOrigin` returns the config for `http://localhost:3000` and `undefined` for `http://127.0.0.1:3000`, for `http://localhost:3000/`, and when Poppy is off.
- [x] `test/poppy/boundary.test.ts` passes. Prove it can fail by adding `process.env.POPPY_KEK` to `server/utils/profile.ts`, running it, seeing it fail, and reverting.

### Live

Set up once. Run `pnpm -s poppy:keys >> .env`, note the `kid` it prints, append `POPPY_IDENTITY_ORIGIN=http://localhost:3000` and `POPPY_COMPANY_ALLOWLIST=localhost:4010` to `.env`, check that `BETTER_AUTH_URL` is `http://localhost:3000`, and run `pnpm dev`.

- [x] **L1. Client metadata.** Run `curl -si http://localhost:3000/poppy/agent.json`. Pass when the status is 200, the headers show `content-type: application/json` and `cache-control: public, max-age=3600`, and the body has exactly the five fields with `client_id` equal to `http://localhost:3000/poppy/agent.json`, `jwks_uri` equal to `http://localhost:3000/poppy/jwks.json`, and `redirect_uris` equal to `["http://localhost:3000/poppy/callback"]`.
- [x] **L2. Key set.** Run `curl -si http://localhost:3000/poppy/jwks.json`. Pass when the status is 200, there is one key, its `kid` equals the one the script printed, and `curl -s http://localhost:3000/poppy/jwks.json | grep -c '"d"'` prints `0`.
- [x] **L3. Other origins.** Run `curl -si http://127.0.0.1:3000/poppy/agent.json` and `curl -si -H 'x-forwarded-host: other.example' http://localhost:3000/poppy/agent.json`. Pass when both show status 404 and `cache-control: no-store`. `pnpm dev` listens on `localhost` only, so the first request is sent as `curl -si -H 'Host: 127.0.0.1:3000' http://localhost:3000/poppy/agent.json`, which gives the same request origin.
- [ ] **L4. Poppy off.** Comment out `POPPY_KEK` in `.env` and restart `pnpm dev`. Pass when both routes answer 404 on `localhost:3000`, the dev log shows no `[poppy] off` line because an unset variable is not an error, and signing in and chatting at `http://localhost:3000` work as before. Restore the line.
- [x] **L5. Signed against the live key set.** Run `POPPY_LIVE_ORIGIN=http://localhost:3000 pnpm test test/poppy/identity.live.test.ts`. The file is skipped unless `POPPY_LIVE_ORIGIN` is set. It loads `.env` with `process.loadEnvFile()` (Node API, inferred), fetches both documents with `redirect: "manual"`, signs one client assertion and one delegation with `rootSigner()`, and verifies both with `createRemoteJWKSet` on the fetched `jwks_uri`. Pass when Vitest reports the file passed.
- [ ] **L6. Production, Poppy off.** Run this box after the last P2 commit deploys and before the Operator checkpoint. Run `curl -si https://<production origin>/poppy/agent.json` and the same for `/poppy/jwks.json`. Pass when both answer 404 with `cache-control: no-store`, and the README production check passes with Poppy off.
- [x] **L7. Production, Poppy on.** Run this box after the Operator checkpoint. Set the four production variables with the commands in step 14 and deploy. This is the only check of how `getRequestOrigin` sees a request on Vercel. If it saw `http://`, the identity origin would answer 404. That failure leaves Poppy dark, so fix forward on `main`.
  - Run `curl -si https://<identity origin>/poppy/agent.json`. Pass when the status is 200, not 301, 307 or 308, and `client_id` equals that URL.
  - Run `curl -s https://<identity origin>/poppy/jwks.json`. Pass when the `kid` equals the one printed when the production key was generated.
  - Run `curl -si https://<immutable deployment host>/poppy/agent.json` and `curl -si https://<project>.vercel.app/poppy/agent.json`, unless one of them is the identity origin. With Deployment Protection on, add `-H "x-vercel-protection-bypass: <secret>"`. Pass when each answers 404.
  - If the identity origin domain is not chosen yet, see the open request at the end of this file.
  - Result 2026-12-14. The Operator chose `https://poppy-personal-agent.vercel.app` as the identity origin, so the `client_id` is `https://poppy-personal-agent.vercel.app/poppy/agent.json`. It answered 200 with that `client_id`, and the key set held one key with `kid` `oeko7d8HAYSEpnKpRiaOGT6X4D-fKLeufUp8ojMrGTA`. Deployment Protection sends the other hosts to `vercel.com/sso-api` with a 302 before the app runs, so the other-host requests went through `vercel curl`, which uses the CLI login. The immutable deployment host and `poppy-personal-agent-minhhung123s-projects.vercel.app` each answered 404 with `cache-control: no-store` for both documents. `pnpm poppy:prod-check --other-host` sends plain requests, so it sees the 302 on a protected host.

### Perf

The first measurement becomes the baseline. Every number here is a guess until then.

- [x] **Identity route latency, warm, local.** After one warm-up request, run `for i in $(seq 50); do curl -s -o /dev/null -w '%{time_total}\n' http://localhost:3000/poppy/jwks.json; done | sort -n | sed -n '48p'`, which prints roughly the 95th percentile in seconds. Fails above `0.050`. Baseline 2026-12-11: `0.002189`.
- [x] **Signing and sealing cost.** `test/poppy/signer.bench.ts` has three benches, `signClientAssertion`, `signDelegation`, and a `sealSecret` plus `openSecret` round trip. Run `pnpm exec vitest bench --run test/poppy/signer.bench.ts`. Fails when either signing mean is above 2 ms or the round-trip mean is above 1 ms. Baseline 2026-12-11: both signing means 0.055 ms, round trip 0.0105 ms.

### Production

- [ ] **Poppy off.** After the last P2 commit deploys, L6 passes and `pnpm poppy:prod-check --origin https://<production origin> --expect-poppy off` prints only `PASS` lines. The boxes of the README production check that need a login pass too.
- [ ] **Operator checkpoint.** The Operator confirms the `client_id` URL `https://<identity origin>/poppy/agent.json` and says go. Nobody sets the four production variables before that.
- [ ] **Poppy on.** L7 passes and `pnpm poppy:prod-check --origin https://<identity origin> --expect-poppy on --other-host <immutable deployment host>` prints only `PASS` lines. The README production check passes again, so signing in and chatting still work with Poppy on.

## Out of scope

- Session JWTs, delegated key generation and storage, and the `poppy_keys` table. P3 owns them.
- The `503` answer with code `poppy_not_configured` from the internal API. P3 adds it with the first internal route, from `poppyConfig()`.
- The `/poppy/callback` handler and DPoP. P6.
- `logo_uri`, CORS headers, and `HEAD` handling on the identity routes.
- PS384, blind signing, and a managed key service. ADR 0004 defers them behind the signer interface.
- KEK rotation. The envelope's `v1` prefix leaves room for a later format with a key id.
- Choosing the identity origin domain (README, "What stays unproven until a step runs").
- The Mock Company itself. P2 only creates the `pnpm poppy:mock` stub, and P3 fills it.

## Contract change requests

1. **Production identity check.** Settled 2026-12-14: the Operator chose `https://poppy-personal-agent.vercel.app`. If the identity origin domain is not chosen when P2's last commit lands, L7 and the Poppy-on half of the production boxes cannot run. P2's commits then stay in production with Poppy off. P3a and P3b may start, because they contact no real Company. P3c's Cliffside Retail boxes wait. Settled when the Operator chooses the domain and passes the checkpoint.
