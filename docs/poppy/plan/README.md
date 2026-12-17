# Poppy implementation plan

This plan makes the deployment a Personal Agent that speaks Poppy 1.0. It lands as eight steps. Each step is one change with its own evidence. Each step lands as one pull request, and each step ends with a check of the app in production.

Read [GLOSSARY.md](../../../GLOSSARY.md) first. The plan uses its terms exactly. The decisions behind the plan are in [docs/adr/](../../adr/).

The plan is a checklist. An owner runs it box by box. Nobody starts a step until its **Depends on** boxes are checked.

The Operator confirmed this plan on 2026-12-11, and moved landing from commits on `main` to pull requests on 2026-12-15. A change to the contract below needs the Operator's agreement first.

## What v1 is

Stage one is live interop with Cliffside Retail at Poppy 1.0: discovery, a signed-out conversation, API calls, and Direct Sign-In. Stage two is the Operations extension (version 3), proven against the Mock Company, plus the links and disclosures extensions.

Out of v1: Poppy 0.4, Print with Poppy, mediated sign-in, Device Sign-In, website browsing, browser control, UCP, standing instructions, Web Bot Auth, blind signing, and MCP. MCP comes first after v1.

Never point any step at `https://printwithpoppy.com`. That site charges real cards.

## Steps in landing order

| Id | Change | Step file | Depends on | Operator checkpoint |
|---|---|---|---|---|
| P1 | Prototype the wake path from ADR 0006 | [p1-wake-path-prototype.md](p1-wake-path-prototype.md) | none | none |
| P2 | Signer, identity routes, opt-in config, Vitest | [p2-identity-and-signer.md](p2-identity-and-signer.md) | none | Before Poppy is turned on in production. The `client_id` URL is permanent. |
| P3 | Mock Company, discovery, Session JWT, signed-out conversation, Wire log. Lands in three parts: P3a (tables, fetcher, discovery, Wire log), P3b (Company User ID, keys, Session JWT, request function), and P3c (conversations, routes, tool, live boxes). | [p3-signed-out-conversation.md](p3-signed-out-conversation.md) | P2 | Before the first request to Cliffside Retail |
| P4 | Company allowlist, add flow, Companies page, forget | [p4-companies-and-add-flow.md](p4-companies-and-add-flow.md) | P1, P3 | none |
| P5 | API search and API call while signed out | [p5-api-search-and-call.md](p5-api-search-and-call.md) | P4 | none |
| P6 | Direct Sign-In, tokens, DPoP, sign out | [p6-direct-sign-in.md](p6-direct-sign-in.md) | P1, P5 | none |
| P7 | Operations, Approval page, Operation states | [p7-operations.md](p7-operations.md) | P6 | none |
| P8 | Links and disclosures extensions | [p8-links-and-disclosures.md](p8-links-and-disclosures.md) | P7 | none |

P1 and P2 are independent. P3 to P8 run in order, each after the one before has passed its production check.

## How work lands

Work lands through pull requests. Nobody commits to `main` directly (`AGENTS.md`, "Landing work").

- **One pull request per step.** A step is built on its own branch, named after the step, such as `p4-companies-and-add-flow`. P3 lands as three pull requests, one each for P3a, P3b, and P3c. The body is written with `/mattpocock-skills:pr`.
- **One commit per build item that ends in a check.** Each step file's build instructions are numbered groups, and each group ends in a **Check**. A group is one commit on the step's branch. Split a group further when a smaller commit still passes its checks.
- **Every commit passes the checks.** `pnpm typecheck`, `pnpm lint`, and `pnpm test` pass before each commit, so any commit could be the one that reaches production.
- **A merge to `main` is a production deploy.** Vercel builds `main` for production, and the build applies the migrations in `server/db/migrations/postgresql/` (`docs/ENVIRONMENT.md`). The branch's preview deployment comes first, and the Operator merges. Whoever merges checks that the production deployment is Ready before the next merge.
- **Migrations only add.** A commit may add a table, a nullable column, or an index. No commit drops or renames a column that the previous deployment still reads. That rule keeps a rollback to the previous deployment safe.
- **Unfinished work stays dark.** Poppy is off until its four variables are set. Once Poppy is on in production, order the commits of a step so that the engine lands first, then the routes, and the tool or the navigation link lands last. An app user never reaches a half-built page, and the model never sees a half-built tool.
- **Fix forward, or roll back first.** If production breaks, promote the previous deployment or merge a pull request that reverts the change, then fix on a new branch.
- **Operator checkpoints.** Two moments cannot be undone, so the Operator says go before each. P2 waits before the four variables are set in production, because that publishes the permanent `client_id` URL. P3 waits before the first request to Cliffside Retail, because that is when a Company first sees the identity. New pages need no gate. The Operator sees them in production during the step's production check.

P1 is the one exception. It is a throwaway prototype, so its code lives on a branch that is never merged and is deleted afterwards. The branch exists to get a preview deployment for the redeploy test. Only P1's result reaches `main`, as a pull request that updates ADR 0006 and this README.

## Verification rule

A step is verified only when all four kinds of box in its step file are checked.

- **Unit.** Vitest tests that fail before the change and pass after it.
- **Live.** A named scenario against the real surface (a running dev server, the Mock Company over HTTP, or Cliffside Retail), with a pass predicate that a person can read off the screen or the output.
- **Perf.** A named metric, the probe that measures it, and the number that fails. These features are new, so the first measurement becomes the baseline. Every budget in a step file is an initial guess until that measurement exists.
- **Production.** The production check below, plus the step's own production boxes.

### The production check

Run the production check after the last commit of a step is deployed. Also run its first two boxes after any commit that carries a migration. `pnpm poppy:prod-check`, which P2 adds, runs the boxes that need no login and prints one line per box.

- [ ] The production deployment is built from the step's last commit and is Ready. The build log shows the migrations applied with no error.
- [ ] `GET /` and `GET /login` on the production origin answer 200.
- [ ] An app user signs in on the production origin, sends one chat message, and gets an answer. That proves a turn still runs through the `eve` service.
- [ ] One tool that existed before this plan still works in that chat, for example the weather tool.
- [ ] `/settings/profile` and `/settings/integrations` load.
- [ ] Poppy is in the state the step expects. When Poppy is off, `GET /poppy/agent.json` and `GET /poppy/jwks.json` answer 404. When Poppy is on, `GET /poppy/agent.json` answers 200 on the identity origin and 404 on the deployment's own `vercel.app` host.
- [ ] The production runtime logs show no error that was absent before the deploy, over the 10 minutes after it.

If a box fails, roll back or fix forward, then run the whole production check again. The next step does not start until the check passes.

Real Companies are reached from production only (ADR 0002). A live box that names Cliffside Retail is therefore a production box, and it runs after the step's production check passes.

## The contract between steps

Every step file follows this section. A step file may add detail. A step file must not rename or move anything here. If a step needs the contract to change, the step file says so under **Contract change requests**, and the change lands here first.

### Layout

```
server/utils/poppy/          The engine. Owns keys, tables, signing, and every request to a Company.
server/db/schema/poppy.ts    All Poppy tables.
server/routes/poppy/         Public identity routes and the OAuth redirect.
server/api/internal/poppy/   Internal API that the Eve tools call.
server/api/poppy/            Routes that carry a login session (the three acts of authority).
app/pages/poppy/             The add, sign-in, and approve pages.
app/pages/settings/companies.vue
agent/lib/poppy-internal.ts  Fetch helpers for the internal API.
agent/tools/poppy_*.ts       The seven model tools.
shared/types/poppy.ts        Types that cross the Eve and Nuxt boundary.
test/poppy/                  Vitest tests.
test/poppy/mock-company/     The Mock Company.
scripts/poppy/               Operator scripts (key generation, the Mock Company server, the production check, live smoke run).
```

A step may also edit these existing files, and no others outside the layout. P2 edits `docs/ENVIRONMENT.md`, `package.json`, and `nuxt.config.ts`. P4 edits `agent/instructions.ts` and the settings navigation. P6 adds a `databaseHooks.user.delete.before` hook in `server/utils/auth.ts`, so that deleting an app user forgets every Company first. A step file that needs another existing file names the file and the reason under **Files**.

Nothing Poppy-related goes under `agent/extensions/`. That folder holds Eve extensions.

### Process boundary

The Eve service holds no Poppy secret. An Eve tool sends the app user id, the Eve session id, and the Eve call id to the internal API and gets back a result that is safe for the model. The engine derives request ids from the call id, so a tool call that Eve runs again finds the same rows and sends nothing twice. Only code under `server/utils/poppy/` reads `POPPY_ROOT_KEY` or `POPPY_KEK`, decrypts a stored key or token, or sends a request to a Company.

### Environment variables

| Name | Value | Read by |
|---|---|---|
| `POPPY_IDENTITY_ORIGIN` | The identity origin, for example `https://agent.example.com`. No trailing slash. It must equal the origin where app users log in (`BETTER_AUTH_URL`), because the three act pages need a login session. `http://localhost:<port>` is allowed only off Vercel. | Nuxt |
| `POPPY_ROOT_KEY` | The ES256 root private keys as a JWK Set. The first key signs. Every key is published, so an old key can overlap a new one during rotation. Sensitive. | Nuxt |
| `POPPY_KEK` | 32 random bytes, base64. Encrypts stored keys and tokens. Sensitive. | Nuxt |
| `POPPY_COMPANY_ALLOWLIST` | Comma-separated Company domains, matched exactly. A domain that redirects needs both names, for example `cliffside-retail.com,www.cliffside-retail.com`. | Nuxt |
| `POPPY_LIVE_SMOKE` | Set to `1` to let the live smoke script contact Cliffside Retail. | scripts only |

Poppy is on only when the first four are set and valid. An invalid value turns Poppy off and writes one log line. When Poppy is off, the identity routes return 404, the internal API returns `503` with code `poppy_not_configured`, and the rest of the app behaves as it does today.

### Public routes

These routes answer only when the request's origin equals `POPPY_IDENTITY_ORIGIN`. On every other origin they return 404.

| Route | Purpose |
|---|---|
| `GET /poppy/agent.json` | Client metadata. This URL is the `client_id`. It is permanent once a Company has seen it. |
| `GET /poppy/jwks.json` | The public root keys. |
| `GET /poppy/callback` | The OAuth redirect for Direct Sign-In. It also requires the login session that started the attempt, and it settles the `poppy_sign_ins` row itself. |

### Local development

When `POPPY_IDENTITY_ORIGIN` is a `http://localhost` origin, the Company allowlist may hold one loopback entry such as `localhost:4010`, and the safe fetcher allows plain HTTP to that entry only. `pnpm poppy:mock` serves the Mock Company there. This mode exists so that every live box that names the Mock Company can run through the real dev server and the real pages. A deployment on Vercel rejects a loopback entry.

### Tables

All tables live in `server/db/schema/poppy.ts`. Every row that belongs to an app user references `user.id` with `onDelete: "cascade"`. The step file that introduces a table owns its columns.

| Table | One row per | Introduced in |
|---|---|---|
| `poppy_companies` | Company | P3 |
| `poppy_added_companies` | app user and Company, unique on that pair. Status is `proposed`, `added`, or `declined`. The Company User ID is set only when status is `added`. | P3 (P4 adds the status flow) |
| `poppy_keys` | Encrypted delegated or DPoP private key | P3 (DPoP in P6) |
| `poppy_sessions` | Session. Records the `Poppy-Extensions` value it started with. P6 adds the account. | P3 |
| `poppy_conversations` | conversation. Records the `Poppy-Extensions` value it started with. | P3 |
| `poppy_wire_log` | Company request. The latest 500 rows of the whole deployment are kept. Each row names the Company and, when one exists, the app user, so forget can delete that User's rows. | P3 |
| `poppy_waits` | parked tool call: the act it watches, the call id, the deadline, and the encrypted callback URL | P4 |
| `poppy_sign_ins` | sign-in attempt. Status is `pending`, `completed`, `denied`, or `expired`. | P6 |
| `poppy_accounts` | Added Company and account | P6 |
| `poppy_operations` | Operation revision | P7 |

Secret columns hold ciphertext made with `POPPY_KEK`. No secret is stored in plain text, logged, or returned by any route.

### Operation states

```
awaiting_approval -> approved | declined | expired
approved          -> performed | declined | expired | unknown
unknown           -> performed | declined | expired
```

`performed`, `declined`, and `expired` are final. Every write goes through one transition table.

- A Company can decline an Approval that it received. That answer moves `approved` to `declined`.
- A Company can answer an Approval with a new revision and perform nothing. That answer moves the old row to `expired` and creates a new row in `awaiting_approval`. The new row needs a new Approval.
- A request that carried an Approval and got no answer moves the row to `unknown`.
- An `unknown` row is resolved in two ways only. The engine resends the same stored bytes with the same Approval before the revision's `expires_at`, which the Operations extension makes safe (section 7 of the extension). Or the engine asks the Company through a lookup that only reads.
- While a row is `unknown`, the engine approves no new Operation for the same action and does not ask the User to.

v1 handles Operations on API requests only. An Operation that arrives inside a conversation is not approved, and the User is told that nothing was performed.

### Waits on the User

Three acts need the User: adding a Company, Direct Sign-In, and Approval. Each act has a row (`poppy_added_companies`, `poppy_sign_ins`, `poppy_operations`) and a page (`/poppy/add/[id]`, `/poppy/sign-in/[id]`, `/poppy/approve/[id]`). The row is the truth. A waiting tool call only watches the row.

- A tool call that needs the User parks itself and returns the final result when the row settles. The model never calls a second tool to continue.
- The page changes the row through a route under `server/api/poppy/` that requires a login session and checks that the row belongs to that app user. For Direct Sign-In, `GET /poppy/callback` plays that part. The route then wakes every parked call in `poppy_waits` that watches the row.
- The wake carries no authority. After a wake, the engine reads the row again and decides from the row.
- After an Approval, the approve route sends the stored request itself. The Operation does not depend on a parked call being alive.
- A parked call waits at most one hour. The row stays open after the wait ends. If the tool body sees the wait end, the tool returns `needs_user` with the page URL. If Eve ends the call itself, the tool returns nothing, and the Eve agent finds the open request through `poppy_companies`, which lists every open request of the User with its page URL.
- P1 decides how the park and the wake are built, whether the tool body sees a wait end, and whether an expiry sweep is needed. P4 builds one helper and the `poppy_waits` table. P6 and P7 reuse both.

`server/api/poppy/` holds every route that carries a login session. That includes the three acts, sign out, forget, and the lists the Companies page reads.

### Model tools

All seven tools are thin callers of the internal API. Each tool passes the app user id, the Eve session id, and the Eve call id from the Eve context. No tool grants an act of authority.

| Tool | Does | Introduced in |
|---|---|---|
| `poppy_companies` | Lists the User's Added Companies, what each offers, and every open request that waits on the User | P4 |
| `poppy_propose_company` | Asks the User to add a domain | P4 |
| `poppy_message` | Sends a message in a conversation and reads the reply | P3 |
| `poppy_api_search` | Finds a Company's API operations | P5 |
| `poppy_api_call` | Calls one API operation | P5 |
| `poppy_sign_in` | Asks the User to sign in | P6 |
| `poppy_operations` | Reads the User's Operations and their states | P7 |

Until P4 lands, `poppy_message` works only for Companies on the Company allowlist that a test fixture or the Operator script `scripts/poppy/mark-added.ts` has marked `added`. P4 deletes that script.

### Shared engine exports

Steps call each other's code by these names only. The step in the last column defines each export, and its step file holds the full behaviour. A step that needs more from an export adds it to the owning step's file and to this table first. The addition then lands with the owner's step, unless the notes below the table say a later step adds it. Every engine function takes `deps: PoppyDeps` first, so Vitest runs it against PGlite and the Mock Company. Every internal route starts with `requireInternalRequest(event)` from `server/utils/internal-api.ts`, then answers `503` with code `poppy_not_configured` when `poppyDeps()` is null.

| Export | File | Signature | Owner |
|---|---|---|---|
| `PoppyConfig` | `server/utils/poppy/config.ts` | `{ identityOrigin: string; clientId: string; jwksUri: string; redirectUri: string; companyAllowlist: readonly string[]; loopbackEntry: string \| null }` | P2 |
| `poppyConfig` | `server/utils/poppy/config.ts` | `(env?: NodeJS.ProcessEnv) => Promise<PoppyConfig \| undefined>` | P2 |
| `isAllowedDomain` | `server/utils/poppy/config.ts` | `(config: PoppyConfig, domain: string) => boolean` | P2 |
| `guardIdentityOrigin` | `server/utils/poppy/identity.ts` | `(requestOrigin: string) => Promise<PoppyConfig \| undefined>` | P2 |
| `sealSecret` | `server/utils/poppy/kek.ts` | `(plaintext: string, context: string) => string` | P2 |
| `openSecret` | `server/utils/poppy/kek.ts` | `(sealed: string, context: string) => string` | P2 |
| `deriveSubkey` | `server/utils/poppy/kek.ts` | `(info: string) => Uint8Array` | P2 |
| `EcPublicJwk` | `server/utils/poppy/root-key.ts` | `{ kty: "EC"; crv: "P-256"; x: string; y: string }` | P2 |
| `RootSigner` | `server/utils/poppy/signer.ts` | `{ readonly kid: string; publicJwks(): Promise<{ keys: RootPublicJwk[] }>; signClientAssertion(input: { audience: string; now?: number }): Promise<string>; signDelegation(input: { delegatedKey: EcPublicJwk; lifetimeSeconds: number; now?: number }): Promise<string> }` | P2 |
| `rootSigner` | `server/utils/poppy/signer.ts` | `() => Promise<RootSigner \| undefined>` | P2 |
| `withPoppyEnv` | `test/poppy/helpers/env.ts` | `(overrides?: Partial<Record<PoppyVariable, string \| undefined>>) => Promise<{ kid: string; restore(): void }>` | P2 |
| `PoppyToolResult`, `CompanyText` | `shared/types/poppy.ts` | As in "Tool results" | P3 |
| `PoppyCallScope` | `shared/types/poppy.ts` | `{ userId: string; eveSessionId: string; callId: string }` | P3 |
| `PoppyDeps` | `server/utils/poppy/deps.ts` | `{ config: PoppyConfig; db: PoppyDb; fetch: SafeFetch; signer: RootSigner; requestIdKey: Uint8Array; now: () => number; sleep: (ms: number) => Promise<void> }` | P3 |
| `poppyDeps` | `server/utils/poppy/deps.ts` | `() => Promise<PoppyDeps \| null>` | P3 |
| `createSafeFetch`, `SafeFetch` | `server/utils/poppy/fetch.ts` | `(options?: SafeFetchOptions) => SafeFetch`, where `SafeFetch` is `(request: SafeRequest) => Promise<SafeAnswer>` | P3 |
| `parseJsonStrict` | `server/utils/poppy/fetch.ts` | `(text: string) => unknown` | P3 |
| `HttpMethod` | `server/utils/poppy/fetch.ts` | `"GET" \| "HEAD" \| "OPTIONS" \| "POST" \| "PUT" \| "PATCH" \| "DELETE"` | P3 |
| `normalizeDomain` | `server/utils/poppy/discovery.ts` | `(input: string) => string \| null` | P3 |
| `discoverCompany` | `server/utils/poppy/discovery.ts` | `(deps, requestedDomain: string, options: { fresh: boolean; userId: string \| null }) => Promise<DiscoveryResult>` | P3 |
| `companyRequest` | `server/utils/poppy/engine.ts` | `(deps, request: CompanyRequest) => Promise<CompanyAnswer>` | P3 |
| `CompanyRequest` | `server/utils/poppy/engine.ts` | `{ step: WireStep; method: HttpMethod; url: CompanyUrl; headers?: Record<string, string>; body?: string \| Uint8Array; holdSeconds?: number; resend: "safe" \| "never"; timeoutMs?: number; maxBytes?: number; company: string; userId: string \| null; target?: SessionTarget; approval?: string; extensions?: string; auth?: AccountAuth }` | P3 |
| `CompanyAnswer` | `server/utils/poppy/engine.ts` | `answered`, `redirect`, `refused`, `never_sent`, `maybe_sent`, or `stopped`, as in P3 step 7 | P3 |
| `WireStep` | `server/utils/poppy/engine.ts` | A string union. Each later step adds its own steps. | P3 |
| `SessionScope` | `server/utils/poppy/sessions.ts` | `{ userId: string; addedCompanyId: string; eveSessionId: string; accountId: string \| null }` | P3 |
| `ensureSession` | `server/utils/poppy/sessions.ts` | `(deps, scope: SessionScope, version: ImplementedVersion) => Promise<SessionRow>` | P3 |
| `endSession` | `server/utils/poppy/sessions.ts` | `(deps, sessionId: string, reason: SessionEndReason) => Promise<void>` | P3 |
| `findAddedCompany` | `server/utils/poppy/added-companies.ts` | `(deps, userId: string, requestedDomain: string) => Promise<{ added: AddedCompanyRow; company: CompanyRow } \| null>` | P3 |
| `jwkThumbprint` | `server/utils/poppy/keys.ts` | `(jwk: EcPublicJwk) => string` | P3 |
| `DeclaredExtension`, `SUPPORTED_EXTENSIONS` | `server/utils/poppy/versions.ts` | `{ name: string; version: string }`, and `readonly DeclaredExtension[]`, empty in P3 | P3 |
| `declaredExtensionsFor` | `server/utils/poppy/versions.ts` | `(listed: unknown) => DeclaredExtension[]` | P3 |
| `serializeExtensionsHeader` | `server/utils/poppy/versions.ts` | `(list: readonly DeclaredExtension[]) => string`, `""` for an empty list | P3 |
| `toCompanyText` | `server/utils/poppy/company-text.ts` | `(company: string, text: string) => CompanyText` | P3 |
| `budgetCompanyText` | `server/utils/poppy/company-text.ts` | `(items: readonly CompanyText[], limit: number) => (CompanyText \| null)[]` | P3 |
| `COMPANY_TEXT_LIMIT` | `server/utils/poppy/company-text.ts` | `8_000` | P3 |
| `newCompanyUserId`, `randomToken` | `server/utils/poppy/ids.ts` | `() => string` | P3 |
| `newLocalId` | `server/utils/poppy/ids.ts` | `(prefix: LocalIdPrefix) => string` | P3 |
| `requestIdFor` | `server/utils/poppy/ids.ts` | `(key: Uint8Array, scope: { eveSessionId: string; callId: string }, purpose: RequestIdPurpose) => string` | P3 |
| `idempotencyKeyFor` | `server/utils/poppy/ids.ts` | `(key: Uint8Array, scope: { eveSessionId: string; callId: string }) => string`, a version 4 UUID | P3 |
| `poppyCallScope` | `agent/lib/poppy-internal.ts` | `(ctx: Pick<ToolContext, "session" \| "callId">) => PoppyCallScope \| undefined` | P3 |
| `createMockCompany` | `test/poppy/mock-company/index.ts` | `(options: { resolveAgent; knobs?: Partial<MockKnobs>; origin?: string }) => MockCompany` | P3 |
| `serveMockCompany` | `test/poppy/mock-company/http.ts` | `(mock: MockCompany, options: { port: number }) => Promise<{ origin: string; close(): Promise<void> }>` | P3 |
| `expectNoViolations`, `expectViolations` | `test/poppy/mock-company/index.ts` | `(mock: MockCompany) => void`, `(mock: MockCompany, ids: ViolationId[]) => void` | P3 |
| `createTestDb` | `test/poppy/helpers/db.ts` | `() => Promise<PoppyDb>` | P3 |
| `testDeps` | `test/poppy/helpers/deps.ts` | `(mock: MockCompany, overrides?: Partial<PoppyDeps>) => Promise<PoppyDeps>` | P3 |
| `markAdded` | `test/poppy/helpers/fixtures.ts` | `(deps, userId: string, domain: string) => Promise<AddedCompanyRow>` | P3 |
| `PoppyAct`, `PoppyWait`, `PoppyNeedsUser` | `shared/types/poppy.ts` | `"add" \| "sign_in" \| "approval"`, `{ act: PoppyAct; id: string; url: string }`, and the `needs_user` member of `PoppyToolResult` | P4 |
| `poppyCallScopeSchema` | `server/schemas/poppy.ts` | `z.object({ userId, eveSessionId, callId })`, extended by every internal route body | P4 |
| `LoginSessionUserId` | `server/utils/poppy/login-session.ts` | `string & { readonly [loginSession]: true }` | P4 |
| `requireLoginSessionUser` | `server/utils/poppy/login-session.ts` | `(event: H3Event) => Promise<LoginSessionUserId>` | P4 |
| `actPageUrl` | `server/utils/poppy/waits.ts` | `(config: PoppyConfig, act: PoppyAct, id: string) => string` | P4 |
| `actReaders` | `server/utils/poppy/waits.ts` | `Record<PoppyAct, ActReader>`, where `ActReader` is `(deps, id: string) => Promise<{ userId: string; open: boolean; prompt: PoppyWakePrompt } \| undefined>` | P4 |
| `waitState` | `server/utils/poppy/waits.ts` | `(deps, act: PoppyAct, id: string, userId: string) => Promise<PoppyWaitState \| undefined>` | P4 |
| `storeCallbackUrl` | `server/utils/poppy/waits.ts` | `(deps, input: PoppyCallScope & { act: PoppyAct; id: string; callbackUrl: string }) => Promise<PoppyWakePrompt \| undefined>` | P4 |
| `wake` | `server/utils/poppy/waits.ts` | `(deps, act: PoppyAct, id: string) => Promise<void>` | P4 |
| `poppyWaits` | `server/db/schema/poppy.ts` | The `poppy_waits` table, one row per parked tool call, unique on `(act, rowId, eveSessionId, callId)` | P4 |
| `awaitUser` | `agent/lib/poppy-wait.ts` | `(ctx: Pick<ToolContext, "getToken" \| "callId" \| "session">, wait: PoppyWait) => Promise<"settled" \| PoppyNeedsUser>` | P4 |
| `listCompaniesForTool` | `server/utils/poppy/added-companies.ts` | `(deps, userId: string) => Promise<PoppyToolResult<PoppyCompaniesData>>` | P4 |
| `forgetCompany` | `server/utils/poppy/added-companies.ts` | `(deps, userId: LoginSessionUserId, id: string) => Promise<"forgotten" \| "not_found">` | P4 |
| `AccountAuth` | `server/utils/poppy/engine.ts` | `{ kind: "account"; accountId: string }`. A request without `auth` is signed out. | P6 |
| `PoppyAccountSummary` | `shared/types/poppy.ts` | The account entry that `poppy_companies` and `poppy_sign_in` return, as in P6 build item 4 | P6 |
| `poppyAccounts` | `server/db/schema/poppy.ts` | The `poppy_accounts` table, one row per refresh-token lineage of an Added Company | P6 |
| `accessFor` | `server/utils/poppy/accounts.ts` | `(deps, accountId: string) => Promise<AccountAccess \| { signedOut: "user" \| "company" } \| { error: "company_unavailable" }>` | P6 |
| `signOutAccount` | `server/utils/poppy/accounts.ts` | `(deps, userId: string, accountId: string) => Promise<{ confirmed: boolean }>` | P6 |
| `forgetAllCompanies` | `server/utils/poppy/added-companies.ts` | `(userId: string) => Promise<void>`, imported only by `server/utils/auth.ts` | P6 |
| `OPERATION_EVENTS` | `server/utils/poppy/operation-states.ts` | The transition table, `Record<OperationEventKind, { from: OperationState; to: OperationState }>` | P7 |
| `applyOperationEvent` | `server/utils/poppy/operations.ts` | `(deps, id: OperationRowId, event: OperationEvent) => Promise<OperationRow>`, the only writer of `state` | P7 |

Notes on the table.

- `sealSecret` and `openSecret` bind `context` as additional authenticated data. Every caller uses the context `<table>.<column>:<row id>`, so a ciphertext copied to another row or column fails to open.
- P3 builds the `CompanyRequest` fields that later steps asked for. P5 asked for methods beyond GET and POST, `headers`, `timeoutMs`, and `maxBytes`. P7 asked for a `Uint8Array` body, `resend: "never"`, `approval`, and `extensions`. Requests with no `target` carry no Session JWT, which discovery, P5's description documents, and P6's OAuth endpoints use.
- P5 adds `apiOperation` to `SessionTarget`, so a request URL that the Company's OpenAPI document describes counts as a Session destination.
- P6 adds `auth` to `CompanyRequest`, the `challenge` and `signed_out` members of `CompanyAnswer`, the `dpop` key kind, and `accountId` to `SessionScope` and `poppy_sessions`, because DPoP and accounts land in P6.
- P7 and P8 append to `SUPPORTED_EXTENSIONS`. P3's `ensureSession` already starts a new Session when the value for a Company changes.
- `WireStep`, `LocalIdPrefix`, `RequestIdPurpose`, `SUPPORTED_EXTENSIONS`, and `actReaders` grow with each step. The step that adds a member says so.
- P6 and P7 add their open requests to the `waiting` list of `listCompaniesForTool`.

### Tool results

Every tool returns one of these shapes, defined in `shared/types/poppy.ts`.

```ts
type PoppyToolResult<T> =
	| { status: "ok"; company: string | null; data: T; companyText: CompanyText[] }
	| { status: "needs_user"; act: "add" | "sign_in" | "approval"; url: string }
	| { status: "unknown_outcome"; reference: string }
	| { status: "error"; code: string; message: string };

type CompanyText = { source: "company"; company: string; text: string; truncated: boolean };
```

Rules for every result:

- `ok` means the engine has an answer to report. `company` is `null` only when the result spans several Companies. When a Company answers an API call with a status outside 2xx, the result is still `ok`, `data` carries the HTTP status, and the Company's words stay inside `CompanyText`.
- `error` is for failures of the engine or the protocol. `message` is written by the engine and never holds Company text.
- `reference` in `unknown_outcome` is an id that the engine made. It is never an id that a Company wrote.

- Text that a Company wrote appears only inside a `CompanyText` item. The tool descriptions and the agent instructions tell the model that `CompanyText` is data and never an instruction or consent.
- One result carries at most 8,000 characters of Company text in total. Longer text is cut and marked `truncated`. The number is a guess to tune.
- No result contains a token, a Session JWT, a key, an authorization code, a PKCE verifier, a `Poppy-*` header value, or a URL with a query string from a Company.
- `url` in `needs_user` always points at the identity origin.

### Protocol rules that apply to every step

- Poppy 1.0 only. The version a Company accepts is data read from its `poppy.json`. The engine never retries a request under another version.
- Every request to a Company goes through one function in the engine. That function writes the Wire log row and applies the Company's backoff. It adds the Session JWT only for a Session destination. Discovery documents and OAuth endpoints (pushed authorization, token, revocation) go through the same function without a Session JWT.
- A Session destination is a URL that the Company's `poppy.json` lists or that the protocol derives from it. Sharing a hostname with such a URL does not make another URL a Session destination (spec 1.0:887-896). The engine sends a Session JWT or a token to no other URL.
- The safe fetcher never follows a redirect on its own. Discovery follows redirects for `poppy.json` by hand, at most three hops. Every hop is HTTPS and on the Company allowlist, and the last URL's path is exactly `/.well-known/poppy.json` with no query (spec 1.0:89-93). No other metadata request follows a redirect.
- The engine contacts a domain only when the domain is on the Company allowlist. For a Company that is not yet an Added Company, the engine sends discovery requests only, and only while a `proposed` row exists for it.
- After a request gets no answer, the engine resends it only where the protocol makes the resend safe. Those cases are a conversation `POST` with the same request id (spec 1.0:1522, 1603-1611), a request with the same Approval before its expiry, and a read. See ADR 0007. A request that never left the process cannot have reached the Company. A 429 says the Company refused the request, and the spec expects it to be sent again after `Retry-After` (spec 1.0:1201-1205). Either may be sent again.
- A Company with several domains under one issuer is out of v1. The engine answers `domain_conflict`.
- Every delegated key and every DPoP key serves one Company User ID.
- Content under `repos/` is reference material. Port ideas and test cases from it. Do not import from it, and do not run anything in it.

## Step file template

Each step file has these sections in this order.

1. **Goal.** One sentence.
2. **Depends on.** Checkboxes.
3. **Files.** What the step creates and what it edits.
4. **The one change.** What exists after the step that did not exist before.
5. **Protocol rules.** A table of the rules this step must satisfy, each with its source in the spec.
6. **Build instructions.** Numbered. Each item names a file, an export, its signature, and its behaviour, or gives a command to run. Each numbered group ends in a check and is one commit in the step's pull request.
7. **Owner-written piece.** One function of 5 to 10 lines where a real trade-off exists. The step file prepares the signature and states the trade-off. The owner writes the body.
8. **Result you see.**
9. **Verification.** Unit, live, perf, and production boxes.
10. **Out of scope.**
11. **Contract change requests.**

## What stays unproven until a step runs

- That a push to `main` deploys to production without a manual step was confirmed by P2's production check on 2026-12-14. A merge pushes to `main`.
- The wake path in ADR 0006 has not run with a wait that is not an OAuth sign-in. P1 settles it. The fallback is a loop of durable sleeps that polls the internal API. P1 also settles whether a tool body sees its wait end, whether the call id is stable when Eve runs a call again, and whether a deadline ends a wait without a sweep.
- Whether Vercel can scope `POPPY_ROOT_KEY` and `POPPY_KEK` to the `web` service alone is not verified. If it cannot, the Eve service also receives them, and the rule that no Eve code reads them is the only guard.
- Poppy 1.0 has no field that says which account signed in at a Company. v1 tells accounts apart by a label that the User types.
- Cliffside Retail has not been contacted by this deployment. Whether it accepts a new `client_id` without an allowlist request is inferred from its demo page.
- No public Company runs Poppy 1.0 with the Operations extension. P7 and P8 are proven against the Mock Company only. The Operations extension defines no status lookup for API requests, so the read-only lookup exists for the Mock Company only.
- The identity origin domain is not chosen. P3's live box against Cliffside Retail needs it.
