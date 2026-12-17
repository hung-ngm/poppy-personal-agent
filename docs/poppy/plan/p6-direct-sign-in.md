# P6. Direct Sign-In, tokens, DPoP, sign out

## Goal

An app user signs in to an Added Company on the Company's own page, and the engine stores, sends, refreshes, and revokes the resulting tokens without any of them reaching the model.

## Depends on

- [ ] P1's result commit is on `main`, and ADR 0006 says how a parked tool call wakes and whether the tool body runs again from the top after the wake.
- [ ] P5 has landed on `main` and passed its production check, with P2, P3, and P4 before it.
- [ ] `GET /poppy/agent.json` from P2 lists exactly `config.redirectUri`, which is `${identityOrigin}/poppy/callback`, in `redirect_uris`.
- [ ] App users can sign in to the app on the identity origin. Better Auth trusts only `BETTER_AUTH_URL` (`server/utils/auth.ts:5,10`), and P2's `poppyConfig` turns Poppy off unless the identity origin equals the `BETTER_AUTH_URL` origin (README, "Environment variables").
- [ ] P6 calls earlier steps by the names in the README section "Shared engine exports". From P2 it uses `PoppyConfig`, `guardIdentityOrigin`, `sealSecret`, `openSecret`, `rootSigner`, and `RootSigner.signClientAssertion`. From P3 it uses `PoppyDeps`, `poppyDeps`, `companyRequest`, `CompanyRequest`, `CompanyAnswer`, `WireStep`, `SessionScope`, `ensureSession`, `endSession`, `jwkThumbprint`, `newLocalId`, `requestIdFor`, `poppyCallScope`, `createMockCompany`, `serveMockCompany`, `expectNoViolations`, `expectViolations`, and `testDeps`. From P4 it uses `actReaders`, `actPageUrl`, `wake`, `awaitUser`, `poppyCallScopeSchema`, `forgetCompany`, `listCompaniesForTool`, and `poppy_waits`.
- [ ] P6 adds to earlier steps' exports, as the README notes under "Shared engine exports" say. It adds `auth` and two answers to `companyRequest`, the `dpop` key kind, `accountId` to `SessionScope` and `poppy_sessions`, and the `sign_in` entry of `actReaders`.
- [ ] The Vitest setup reaches a Postgres database through a pool of at least two connections. The refresh lock test in step 8 needs two.
- [ ] For the Cliffside Retail live box only. The identity origin is chosen and deployed, and `POPPY_COMPANY_ALLOWLIST` includes `cliffside-retail.com`.

## Files

| Path | Change | Holds |
|---|---|---|
| `server/db/schema/poppy.ts` | edit | `poppySignIns`, `poppyAccounts`, and DPoP rows in `poppyKeys` |
| `server/db/migrations/postgresql/` | create | The migration that `pnpm db:generate` writes |
| `server/utils/poppy/sign-in.ts` | create | Sign-in metadata, sign-in attempts, the start, and the callback |
| `server/utils/poppy/oauth.ts` | create | Client assertion, PAR, code exchange, refresh grant, revocation |
| `server/utils/poppy/dpop.ts` | create | DPoP keys, proofs, and nonces |
| `server/utils/poppy/accounts.ts` | create | Access for a request, refresh under a row lock, sign out, `refreshDue` |
| `server/utils/poppy/challenges.ts` | create | Challenge parsing and the account choice |
| `server/utils/poppy/engine.ts` (P3) | edit | `auth`, the `challenge` and `signed_out` answers, the OAuth `WireStep` members, Session JWT `ath`, DPoP proof, nonce, refresh on `invalid_token` |
| `server/utils/poppy/sessions.ts` and the `poppy_sessions` table (P3) | edit | `accountId` on `SessionScope`, and the account in the live Session index |
| `server/utils/poppy/ids.ts` (P3) | edit | The `psi` and `pau` prefixes, and the `follow_up` request id purpose with the prefix `fup_` |
| `server/utils/poppy/waits.ts` (P4) | edit | The `sign_in` entry of `actReaders` |
| `server/utils/poppy/added-companies.ts` (P4) | edit | `forgetCompany` signs out first, `forgetAllCompanies`, and accounts in `listCompaniesForTool` |
| `server/routes/poppy/callback.get.ts` | create | The OAuth redirect |
| `server/api/poppy/sign-ins/[id].get.ts` | create | Data for the sign-in page |
| `server/api/poppy/sign-ins/[id]/start.post.ts` | create | Binds the login session, pushes the request, returns the Company URL |
| `server/api/poppy/sign-ins/[id]/cancel.post.ts` | create | The User cancels the sign-in attempt |
| `server/api/poppy/accounts/[id]/sign-out.post.ts` | create | Sign out, and a retry of unconfirmed revocations |
| `server/api/internal/poppy/sign-ins.post.ts` | create | Opens or reuses a sign-in attempt for `poppy_sign_in` |
| `server/api/internal/poppy/sign-ins/[id].get.ts` | create | Reads a sign-in attempt after a wake |
| `server/api/internal/poppy/api/call.post.ts` (P5) and `server/api/internal/poppy/message.post.ts` (P3) | edit | Challenge, park, and follow-up |
| `server/utils/auth.ts` | edit | `databaseHooks.user.delete.before` |
| `app/pages/poppy/sign-in/[id].vue` | create | The sign-in page |
| `app/pages/settings/companies.vue` | edit | Accounts per Added Company, and Sign out |
| `shared/types/poppy.ts` | edit | `PoppyAccountSummary`, `PoppySignInErrorCode`, `PoppyInternalAnswer` |
| `agent/lib/poppy-internal.ts` | edit | Fetch helpers for the two internal sign-in routes |
| `agent/tools/poppy_sign_in.ts` | create | The `poppy_sign_in` tool |
| `agent/tools/poppy_api_call.ts`, `poppy_message.ts`, `poppy_companies.ts` | edit | Park on `sign_in`, the `account` input, and accounts in the listing |
| `test/poppy/mock-company/authorization-server.ts` | create | The Mock Company's authorization server |
| `test/poppy/mock-company/breaks.ts` | create | The named deliberate breaks |
| `test/poppy/*.test.ts` | create | `sign-in`, `callback`, `oauth`, `dpop`, `tokens`, `challenges`, `sign-out`, `secret-sweep`, `sign-in.perf` |
| `scripts/poppy/mock-company.ts` (P3) | edit | The authorization server knobs on `--knobs` |
| `scripts/poppy/live-smoke.ts` (P3) | edit | The `sign-in` mode |

## The one change

Before this step, every request to a Company is signed out. After it, an app user can sign in to an Added Company with Direct Sign-In. The engine keeps one row per signed-in account, sends its access token with the scheme and proofs the Company asks for, refreshes it without losing a rotated refresh token, and revokes it on sign out and forget. A tool call that meets a sign-in challenge waits for the User and then sends its request once more.

## Protocol rules

| # | Rule | Source |
|---|---|---|
| 1 | Do not start sign-in with a Company whose `poppy.json` sets `auth.disabled`. | spec 1.0:233-234 |
| 2 | Start Direct Sign-In only when `grant_types_supported` includes `authorization_code`, at the issuer's `authorization_endpoint`. The list also includes `refresh_token`. | spec 1.0:309-314 |
| 3 | Direct Sign-In is the authorization code grant with PKCE. The engine always uses S256. | spec 1.0:526-533 |
| 4 | `redirect_uri` exactly matches the entry in `redirect_uris`. | spec 1.0:548-550 |
| 5 | The redirect carries `iss`, also on `error=access_denied`. The engine checks it character for character against the issuer the sign-in attempt started with. | spec 1.0:551-554 |
| 6 | The authorization request includes `prompt=consent`. | spec 1.0:556-562, 2607-2615 |
| 7 | When `require_pushed_authorization_requests` is true, the engine pushes the request and opens the authorization endpoint with only `client_id` and `request_uri`. It also uses PAR whenever the endpoint is listed. | spec 1.0:564-569 |
| 8 | When the engine sends DPoP proofs, the pushed request carries one too. | spec 1.0:570-572 |
| 9 | A link the User opens later goes to a page of the Personal Agent's own that pushes the request when the User opens it. | spec 1.0:574-577 |
| 10 | Direct Sign-In opened on another device is a cross-device flow. The engine follows RFC 10027 §2 and receives the redirect only in the browser that opened the URL. | spec 1.0:579-587 |
| 11 | The client assertion is signed by a key from `jwks_uri`, with `aud` set to the issuer as one string. | spec 1.0:498-506 |
| 12 | The client assertion has `iat`, a unique unguessable `jti`, and `exp` at most 5 minutes after `iat`. | spec 1.0:507-510 |
| 13 | `invalid_client` or `unauthorized_client` means the Company refuses this Personal Agent or this sign-in type. The engine continues signed out and remembers the refusal for a while. | spec 1.0:514-518, 02-guides-agents.md:396-397 |
| 14 | Each sign-in request includes `scope`, with only the scopes the task needs. | spec 1.0:768-774 |
| 15 | The engine checks `scope` in the token response. An absent `scope` means every requested scope. Zero granted scopes is a decline. | spec 1.0:783-789 |
| 16 | Step-up requests every scope still needed, including kept ones, and never `resource`. The new refresh token replaces the old one, which the engine revokes. That revocation is not a sign-out. A pending or failed sign-in leaves existing tokens unchanged. | spec 1.0:775-781 |
| 17 | Refresh sends `grant_type=refresh_token` with the client assertion. A returned refresh token replaces the old one. Without one, the old one stays. | spec 1.0:634-642 |
| 18 | A refresh token is not tied to a Session. | spec 1.0:643-644 |
| 19 | A refresh carries a proof from the same DPoP key as the request that issued the lineage. | spec 1.0:649-660 |
| 20 | The engine sends DPoP proofs on token requests when the issuer lists `dpop_signing_alg_values_supported`. | spec 1.0:667-670 |
| 21 | Each DPoP key serves one Company User ID. | spec 1.0:671-672 |
| 22 | The `Authorization` scheme follows `token_type`. A Company returns `Bearer` for a token it does not bind. | spec 1.0:662-666, 673-675 |
| 23 | The Session JWT carries `ath`, the base64url SHA-256 of the access token, whenever the request carries one. | spec 1.0:676, 947-948 |
| 24 | Revocation goes to `revocation_endpoint` with `token_type_hint=refresh_token` and the client assertion. Revoking every refresh token held for an account signs it out. | spec 1.0:717-721, 1169-1175 |
| 25 | `invalid_token` from a resource means refresh. `invalid_grant` on refresh means the account continues signed out. | spec 1.0:1177-1179, 1461 |
| 26 | After a sign-out, the engine does not sign in to that account again unless the User asks. | spec 1.0:1188, 1462 |
| 27 | A 401 with no error code is handled as `insufficient_scope`. | spec 1.0:1460 |
| 28 | On `insufficient_scope`, the engine uses a refresh token that covers the scopes or has the User sign in, then retries. | spec 1.0:1462 |
| 29 | Each account at one Company uses its own Session and refresh tokens. | spec 1.0:1142-1145 |
| 30 | The Personal Agent uses Direct Sign-In only when the User signs in themselves. | spec 1.0:1147-1149 |
| 31 | No token or Session JWT goes in a URL. | spec 1.0:1198-1199 |
| 32 | After a 429, the engine waits at least `Retry-After` before sending again. | spec 1.0:1201-1205 |
| 33 | A conversation `authorization` event and its matching challenge are one need. The engine never resubmits the accepted message. After sign-in it continues the same conversation with the access token. An unknown `error` value means sign in for the scopes in `scope`. | spec 1.0:2121-2139 |
| 34 | Tokens, Session JWTs, private keys, codes, and PKCE verifiers stay out of model context. | spec 1.0:2443-2447 |
| 35 | After `use_dpop_nonce`, the engine sends once more with the nonce from `DPoP-Nonce`. | RFC 9449 §8 and §9, 02-guides-agents.md:246-247 |
| 36 | Every resend has a new Session JWT, a new DPoP proof, and a new client assertion. | 02-guides-agents.md:248, 05-print-with-poppy.md:222-223 |
| 37 | A code is single-use. A Company may revoke everything a replayed code issued. | 05-print-with-poppy.md:443 |

### How the design keeps Direct Sign-In to the User signing in themselves

Rule 30 has no protocol check. A Company cannot see who filled in its page. These parts of the design hold it.

- Only `startSignIn` builds a Company authorization URL. Only the start route calls it, and that route requires the login session of the app user who owns the sign-in attempt. The URL goes back only to that browser.
- No tool result, internal API answer, or Wire log row contains a Company authorization URL, `state`, a PKCE verifier, a `request_uri`, or a code. The Eve service never holds one, so the model cannot open, fetch, or fill a Company sign-in page.
- The engine never fetches an `authorization_endpoint`. It sends only PAR, token, and revocation requests, and none of them carries a User credential.
- The callback exchanges a code only for the login session that pressed Continue. A link forwarded to another person fails (spec 1.0:2591-2595).
- `prompt=consent` makes the Company show its consent page every time (spec 1.0:2607-2615).
- No route, script, or test takes a password, a one-time code, or a demo-account credential. The Mock Company's sign-in page has no password field. The live smoke script prints a link and waits.
- The tool descriptions tell the model never to ask the User for a password, a code, or a token (02-guides-agents.md:412-414).

## Build instructions

Do the steps in order. Each step ends in a check.

### Names from earlier steps

The names are in the README section "Shared engine exports". These are the ones this file leans on most.

- The client assertion is `(await rootSigner()).signClientAssertion({ audience: issuer })` (P2). It signs through the one signer interface (ADR 0004).
- Encryption is `sealSecret(plaintext, context)` and `openSecret(sealed, context)` (P2). The context is `<table>.<column>:<row id>` for every column in this file.
- `deps.config.clientId` and `deps.config.redirectUri` are the client id and the redirect URI (P2).
- `guardIdentityOrigin(requestOrigin)` returns the config, or `undefined`, and the route then answers 404 (P2).
- `companyRequest(deps, request)` sends every request to a Company (P3). `signSessionJwt` in `server/utils/poppy/session-jwt.ts` builds the Session JWT, and its claims have `ath` for P6.
- `CompanyRow` holds the stored `poppy.json` in `document`, and `CompanyMetadata` holds the checked protected resource metadata and issuer metadata (P3).
- `createMockCompany` and `serveMockCompany` build and serve the Mock Company, and `pnpm poppy:mock` runs it for live boxes (P3).
- `awaitUser(ctx, { act: "sign_in", id, url })` parks a tool call, and `wake(deps, "sign_in", id)` wakes every call parked on the row (P4).
- `forgetCompany(deps, userId, id)` in `server/utils/poppy/added-companies.ts` removes every row held for one Added Company (P4).

### Step 1. Tables

1. In `server/db/schema/poppy.ts`, add `poppySignIns`. `at(name)` stands for `timestamp(name)`, as P3's tables write it.

	```ts
	export const poppySignIns = pgTable("poppy_sign_ins", {
		id: text("id").primaryKey(), // "psi_"
		userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
		addedCompanyId: text("added_company_id").notNull()
			.references(() => poppyAddedCompanies.id, { onDelete: "cascade" }),
		accountId: text("account_id").references(() => poppyAccounts.id, { onDelete: "cascade" }),
		issuer: text().notNull(),
		scopes: text().notNull(),
		label: text(),
		status: text({ enum: ["pending", "completed", "denied", "expired"] }).notNull().default("pending"),
		errorCode: text("error_code"),
		stateHash: text("state_hash").unique(),
		pkceVerifierCiphertext: text("pkce_verifier_ciphertext"),
		dpopKeyId: text("dpop_key_id").references(() => poppyKeys.id, { onDelete: "set null" }),
		loginSessionId: text("login_session_id"),
		openedAt: at("opened_at"),
		exchangeStartedAt: at("exchange_started_at"),
		followUps: jsonb("follow_ups").$type<SignInFollowUp[]>().notNull().default([]),
		expiresAt: at("expires_at").notNull(),
		settledAt: at("settled_at"),
		createdAt: at("created_at").notNull().defaultNow(),
	}, (table) => [
		index("poppy_sign_ins_target_idx").on(table.userId, table.addedCompanyId, table.status),
	]);
	```

	| Column | Meaning |
	|---|---|
	| `id` | `newLocalId("psi")`, 132 random bits. It appears in the page URL. It is not a secret, because the page checks the owner. |
	| `account_id` | Null while the sign-in attempt will create a new account. Set for a re-sign-in or a step-up of that account, and set at completion for a new one. |
	| `issuer` | The issuer the sign-in attempt started with. The callback compares `iss` with this value, never with a fresh lookup. |
	| `scopes` | Requested scopes, deduplicated, sorted, and space-separated. |
	| `label` | The User's own name for a new account, such as Personal or Business. At most 40 characters. |
	| `error_code` | Why a `denied` sign-in attempt ended. Step 7 lists the values. |
	| `state_hash` | Base64url SHA-256 of `state`. The only stored form of `state` (04-pda.md:191). |
	| `pkce_verifier_ciphertext` | Ciphertext, context `poppy_sign_ins.pkce_verifier_ciphertext:{id}`. |
	| `dpop_key_id` | The DPoP key made when the User first presses Continue, if the issuer lists `ES256` for DPoP. |
	| `login_session_id` | The Better Auth `session.id` of the browser that last pressed Continue. It is not a credential. It has no foreign key, so ending that login session does not remove the row. |
	| `exchange_started_at` | Set by compare-and-swap just before the code is sent. From then on the code counts as spent. |
	| `follow_ups` | The tool calls that wait on this sign-in attempt. Step 9 defines `SignInFollowUp`. The Eve callback URLs of those calls live in P4's `poppy_waits`, never here. |
	| `expires_at` | Creation plus 1 hour, the wait cap. Pressing Continue sets it to the later of its value and now plus 10 minutes. Both numbers are guesses. |

2. Add `poppyAccounts`. One row is one refresh-token lineage for one Company account.

	```ts
	export const poppyAccounts = pgTable("poppy_accounts", {
		id: text("id").primaryKey(), // "pau_"
		userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
		addedCompanyId: text("added_company_id").notNull()
			.references(() => poppyAddedCompanies.id, { onDelete: "cascade" }),
		issuer: text().notNull(),
		label: text(),
		status: text({ enum: ["signed_in", "signed_out"] }).notNull(),
		signedOutBy: text("signed_out_by", { enum: ["user", "company"] }),
		scopes: text().notNull(),
		refreshTokenCiphertext: text("refresh_token_ciphertext"),
		retiredRefreshTokensCiphertext: text("retired_refresh_tokens_ciphertext"),
		accessTokenCiphertext: text("access_token_ciphertext"),
		accessTokenType: text("access_token_type", { enum: ["Bearer", "DPoP"] }),
		accessTokenObtainedAt: at("access_token_obtained_at"),
		accessTokenExpiresAt: at("access_token_expires_at"),
		dpopKeyId: text("dpop_key_id").references(() => poppyKeys.id, { onDelete: "set null" }),
		refreshGeneration: integer("refresh_generation").notNull().default(0),
		signedInAt: at("signed_in_at").notNull(),
		updatedAt: at("updated_at").notNull().defaultNow(),
	}, (table) => [
		index("poppy_accounts_company_idx").on(table.userId, table.addedCompanyId),
	]);
	```

	| Column | Meaning |
	|---|---|
	| `issuer` | The full issuer the tokens belong to (02-guides-agents.md:463). When the Company's issuer changes, the account counts as signed out (spec 1.0:254-255). |
	| `label` | Copied from the sign-in attempt. Poppy 1.0 has no field through which a Company reports which account signed in, so the User's label is the only account identity. See contract change request 1. |
	| `signed_out_by` | `user` after Sign out. `company` after `invalid_grant`, or after an issuer change. |
	| `scopes` | The granted scopes. |
	| `refresh_token_ciphertext` | Ciphertext, context `poppy_accounts.refresh_token_ciphertext:{id}`. Null once revocation of it is confirmed. |
	| `retired_refresh_tokens_ciphertext` | Ciphertext of a JSON array of refresh tokens the engine no longer uses and whose revocation is not yet confirmed, context `poppy_accounts.retired_refresh_tokens_ciphertext:{id}`. A step-up and a Sign out put tokens here. |
	| `access_token_ciphertext` | Ciphertext, context `poppy_accounts.access_token_ciphertext:{id}`. The guides keep access tokens in memory only (02-guides-agents.md:462). Function instances share no memory, so the engine stores the access token encrypted, or every cold instance would refresh and rotate. |
	| `dpop_key_id` | The DPoP key of this lineage. Null when the Company did not get proofs. |
	| `refresh_generation` | Goes up by one on every refresh, sign-in replacement, and Sign out. Step 8 uses it to tell whether someone else refreshed first. |

3. Extend `poppyKeys` for DPoP. P3 introduced it for delegated keys, and the README assigns the DPoP rows to P6. Add `"dpop"` to the `kind` enum. A DPoP row has `kind = "dpop"`, references the app user and the Added Company (so one Company User ID), holds the private JWK in `sealedPrivateJwk` with context `poppy_keys.sealed_private_jwk:{id}`, and holds the RFC 7638 thumbprint of the public key in P3's `thumbprint` column, which DPoP calls `jkt`. P3's unique index on the Company User ID covers only `kind = 'delegated'`, so one Company User ID can hold one DPoP key per account.

	Edit `poppy_sessions` (P3). Add the account column and put it in the live index.

	```ts
	accountId: text("account_id").references(() => poppyAccounts.id, { onDelete: "cascade" }), // null for a signed-out Session
	// replaces P3's live index
	uniqueIndex("poppy_sessions_live_idx")
		.on(t.userId, t.addedCompanyId, t.eveSessionId, sql`coalesce(${t.accountId}, '')`)
		.where(sql`${t.endedAt} is null`),
	```

	That Drizzle accepts an SQL expression in `on` is inferred. If it does not, write the index in the migration by hand. `SessionScope` gains `accountId: string | null`, and `ensureSession` matches on it. Each account then has its own Session in each Eve session, and no other account's token travels in it (rule 29). Add `"psi"` and `"pau"` to `LocalIdPrefix`.

4. In `server/utils/poppy/sign-in.ts`, define the follow-up record. In `shared/types/poppy.ts`, add the types that cross the Eve and Nuxt boundary.

	```ts
	// server/utils/poppy/sign-in.ts
	export type SignInFollowUp = {
		key: string;
		tool: "poppy_api_call" | "poppy_message";
		sentAt: string | null;
	};

	// shared/types/poppy.ts
	export type PoppyAccountSummary = {
		id: string;
		label: string | null;
		status: "signed_in" | "signed_out";
		signedOutBy: "user" | "company" | null;
		scopes: string[];
	};

	export type PoppySignInErrorCode =
		| "sign_in_unsupported"
		| "sign_in_refused"
		| "sign_in_declined"
		| "sign_in_failed"
		| "sign_in_expired"
		| "signed_out"
		| "account_choice_needed"
		| "scope_not_granted"
		| "scope_unknown"
		| "company_unavailable";

	export type PoppyInternalAnswer<T> =
		| PoppyToolResult<T>
		| { status: "park"; act: "sign_in"; signInId: string; url: string };
	```

	`park` goes only from the internal API to an Eve tool. The tool turns it into a wait, and the model never sees it.

5. Run `pnpm db:generate`, read the migration, then run `pnpm db:migrate` against a development database.

- [x] **Check.** The migration creates `poppy_sign_ins` and `poppy_accounts` and changes nothing else outside `poppy_keys` and `poppy_sessions`. In `test/poppy/sign-in.test.ts`, removing a `user` row removes that app user's sign-in attempts, accounts, and DPoP keys.

### Step 2. Mock Company authorization server

6. Create `test/poppy/mock-company/authorization-server.ts` with `mountAuthorizationServer(mock: MockCompany, options: MockAuthOptions): MockAuthControl`. Wire it into P3's `createMockCompany`, so `serveMockCompany` and `pnpm poppy:mock` serve it. The options are also `MockKnobs`, so `pnpm poppy:mock --knobs par=required,dpop=nonce,rotateRefreshTokens` sets them for a live box.

	```ts
	export type MockAuthOptions = {
		par: "off" | "optional" | "required";
		dpop: "off" | "on" | "nonce";
		rotateRefreshTokens: boolean;
		reuseDetection: boolean;
		accessTokenTtlSeconds: number;
		tokenDelayMs: number;
		breaks: MockBreak[];
	};

	export type MockAuthControl = {
		counts(): { par: number; token: number; refresh: number; revoke: number };
		approve(authorizationUrl: string, choice: MockChoice): Promise<string>;
		swapDpopKeyFor(refreshToken: string): void;
	};

	export type MockChoice =
		| { decision: "approve"; account: "personal" | "business"; grant?: string[] }
		| { decision: "deny" };
	```

	The Mock adds these endpoints under its issuer.

	- `GET /.well-known/oauth-authorization-server` lists `authorization_endpoint`, `token_endpoint`, `revocation_endpoint`, and `grant_types_supported` with `authorization_code` and `refresh_token`. It lists `pushed_authorization_request_endpoint` unless `par` is `off`, `require_pushed_authorization_requests` when `par` is `required`, and `dpop_signing_alg_values_supported: ["ES256"]` unless `dpop` is `off`.
	- `POST /oauth/par` checks the client assertion and any DPoP proof, then returns a `request_uri` with `expires_in: 60`.
	- `GET /oauth/authorize` shows a page with the Personal Agent's name, the scopes, the sentence "Continue only if you just asked {client_name} to sign in", and the buttons Approve as personal, Approve as business, and Deny. It has no password field. `approve()` drives the same page in tests and returns the redirect `Location`.
	- `POST /oauth/token` handles `authorization_code` and `refresh_token`. It checks PKCE S256, the exact `redirect_uri`, and the client assertion. A code works once, for 2 minutes. A second use revokes every token the code issued. It binds the code and the refresh token to the proof key. With `dpop: "nonce"`, it answers a proof without its current nonce with `use_dpop_nonce` and a `DPoP-Nonce` header.
	- `POST /oauth/revoke` revokes a refresh token and the access tokens issued under it.
	- The Mock API from P5 checks the `Authorization` scheme against the binding, the DPoP proof with `ath` and nonce, the Session JWT `ath`, and the scopes. It answers with the challenges in spec 1.0:1460-1462, and with `use_dpop_nonce` in `WWW-Authenticate`.
	- The Mock conversation from P3 adds an `authorization` event when a message needs the account, with the matching `WWW-Authenticate` on the 2xx answer.
	- A Mock Session that has seen one account's token answers `session_ended` to another account's token.

	The Mock checks client assertions as print-with-poppy does. `aud` equals the issuer as one string. `exp` minus `iat` is at most 300 seconds. A `jti` is single-use until `exp` plus 5 seconds (05-print-with-poppy.md:222-223). Each check that fails rejects the request and appends a violation to P3's `mock.violations`, with a `ViolationId` that P6 adds to P3's catalogue.

7. Create `test/poppy/mock-company/breaks.ts` with the named breaks. A break proves that a Mock check fires, so `expectNoViolations(mock)` in every other test means something.

	```ts
	export type MockBreak =
		| "wrong_iss"
		| "replayed_code"
		| "replayed_assertion_jti"
		| "changed_dpop_key_at_refresh"
		| "missing_prompt_consent"
		| "redirect_uri_mismatch";
	```

	| Break | What the Mock or the test harness does | What the engine must do | Test |
	|---|---|---|---|
	| `wrong_iss` | The redirect carries `iss` of another issuer. | Settle the sign-in attempt `denied` with `iss_mismatch`. Send no token request. | `callback.test.ts` |
	| `replayed_code` | The harness delivers the same callback URL twice, as a browser refresh would. | Send the code once. The second callback leads to the settled page. The Mock's replay count stays 0. | `callback.test.ts` |
	| `replayed_assertion_jti` | The Mock answers the first token request with `use_dpop_nonce`, the moment a careless client resends the same assertion. | Build a new client assertion and a new proof for the resend. No `jti` violation in `mock.violations`. | `oauth.test.ts` |
	| `changed_dpop_key_at_refresh` | The harness calls `swapDpopKeyFor` so the next refresh is signed by another key. The Mock answers `invalid_grant`. | Mark the account signed out by the Company. The tool returns `signed_out`. | `tokens.test.ts` |
	| `missing_prompt_consent` | A proxy in the harness strips `prompt=consent` from the request. The Mock redirects with `error=invalid_request`. | Settle `denied` with `invalid_request`. Without the break, every request carries `prompt=consent`. | `sign-in.test.ts` |
	| `redirect_uri_mismatch` | The Mock registers a different `redirect_uri` for the client. It shows an error page and never redirects. | The sign-in attempt stays pending and then expires. Without the break, PAR, the URL, and the token request all carry the exact registered URI. | `sign-in.test.ts` |

- [x] **Check.** `pnpm test test/poppy/mock-company` passes the Mock's own tests. Each break, turned on against a hand-built request, produces its violation or its error.

### Step 3. Sign-in metadata

8. In `server/utils/poppy/sign-in.ts`, export `readSignInMetadata(company: CompanyRow): SignInMetadata | { refused: PoppySignInErrorCode }`. It reads P3's checked discovery result, `company.metadata.issuerMetadata`, `company.metadata.protectedResourceMetadata`, and `company.document`. It never repeats issuer discovery and never falls back to the domain (spec 1.0:215-217). Its callers get the row from `freshAddedCompany` in `server/utils/poppy/added-companies.ts`, which `poppy_message`, `poppy_api_call`, and `poppy_sign_in` share. It discovers the Company again when the stored row has expired, as P3's message route did, so sign-in metadata that a Company adds later is seen.

	```ts
	export type SignInMetadata = {
		issuer: string;
		authorizationEndpoint: string;
		tokenEndpoint: string;
		revocationEndpoint: string;
		parEndpoint: string | null;
		parRequired: boolean;
		dpop: boolean;
		scopesSupported: string[] | null;
	};
	```

	| Field | Source | The engine reads it to | When missing or wrong |
	|---|---|---|---|
	| `issuer` | issuer metadata, checked by P3 (spec 1.0:271-281) | set the assertion `aud`, check `iss`, and label rows | P3 refuses the Company |
	| `protected_resources` | issuer metadata, checked by P3 | nothing more in P6 | P3 refuses the Company |
	| `auth.disabled` | `poppy.json` | refuse to start sign-in | `sign_in_unsupported` |
	| `grant_types_supported` | issuer metadata | require `authorization_code` and `refresh_token` | `sign_in_unsupported` |
	| `authorization_endpoint` | issuer metadata | send the browser to the Company | `sign_in_unsupported` |
	| `token_endpoint` | issuer metadata | exchange codes and refresh | `sign_in_unsupported` |
	| `revocation_endpoint` | issuer metadata | sign out | `sign_in_unsupported` |
	| `pushed_authorization_request_endpoint` | issuer metadata | push the request | plain authorization URL, unless PAR is required |
	| `require_pushed_authorization_requests` | issuer metadata | make PAR a must | `sign_in_unsupported` if true and no PAR endpoint |
	| `dpop_signing_alg_values_supported` | issuer metadata | send proofs when it includes `ES256` | Bearer only |
	| `scopes_supported` | issuer metadata and protected resource metadata | refuse a scope that neither list names, when a list exists | `scope_unknown` |
	| `token_endpoint_auth_signing_alg_values_supported` | issuer metadata | nothing. Companies must accept `ES256` (spec 1.0:511-512) | ignored |

	Every other field is ignored (spec 1.0:327). Tokens go only to `token_endpoint`, `revocation_endpoint`, and the PAR endpoint from this metadata, and access tokens only to API hosts P5 already allows. Every endpoint is HTTPS, except on the loopback entry in local development (README, "Local development").

- [x] **Check.** `test/poppy/sign-in.test.ts` covers each refusal row with a Mock metadata variant, and a full Mock metadata yields every field.

### Step 4. OAuth client and client assertion

9. In `server/utils/poppy/oauth.ts`, export `clientAssertion(deps: PoppyDeps, issuer: string): Promise<string>`. It returns `deps.signer.signClientAssertion({ audience: issuer })`. P2 builds the claims, `iss` and `sub` set to `config.clientId`, `aud` set to the issuer as one string, `iat` now, `exp` at most `iat` plus 300, and `jti` of 128 random bits, with header `alg` `ES256` (P2 build step 10). Every call makes a new assertion. Nothing caches one.

10. Export the four OAuth calls. Each takes `deps: PoppyDeps` first and goes through `companyRequest` with no `target`, so it carries no Session JWT (README, "Protocol rules that apply to every step"). Each sets `resend: "never"`, `timeoutMs: 15_000` (a guess), `company` to the Added Company's requested domain, and `step` to `"oauth_par"`, `"oauth_token"`, or `"oauth_revoke"`, which P6 adds to `WireStep`. The request function never follows a redirect. Form fields carry `client_id`, `client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer`, and `client_assertion`.

	```ts
	export type TokenResponse = {
		accessToken: string;
		tokenType: "Bearer" | "DPoP";
		expiresIn: number | null;
		refreshToken: string | null;
		scope: string[] | null;
	};

	export type OAuthResult<T> = { ok: true; value: T } | { ok: false; error: string };

	export function pushAuthorizationRequest(
		deps: PoppyDeps,
		meta: SignInMetadata,
		params: AuthorizationParams,
		dpopKeyId: string | null,
	): Promise<OAuthResult<{ requestUri: string; expiresIn: number }>>;

	export function exchangeCode(
		deps: PoppyDeps,
		meta: SignInMetadata,
		input: { code: string; codeVerifier: string; dpopKeyId: string | null },
	): Promise<OAuthResult<TokenResponse>>;

	export function refreshGrant(
		deps: PoppyDeps,
		meta: SignInMetadata,
		input: { refreshToken: string; dpopKeyId: string | null },
	): Promise<OAuthResult<TokenResponse>>;

	export function revokeRefreshToken(
		deps: PoppyDeps,
		meta: SignInMetadata,
		refreshToken: string,
	): Promise<"revoked" | "not_revoked">;
	```

	- `error` is the OAuth error code, or `unreachable`, or `invalid_response`.
	- A token request is never sent again once it may have reached the Company. A code is single-use (rule 37), and a refresh may already have rotated. Two cases are safe to resend once, because the Company refused before acting. One is `use_dpop_nonce`. The other is a 429 whose `Retry-After` is at most 10 seconds. Each resend has a new assertion and a new proof (rule 36).
	- `exchangeCode` and `refreshGrant` accept `token_type` `Bearer` or `DPoP` in any case and reject any other value. `DPoP` without a proof in the request is `invalid_response`. `exchangeCode` requires `refresh_token`.
	- `revokeRefreshToken` sends `token_type_hint=refresh_token` and no DPoP proof (04-pda.md:425). A 200 means `revoked`. So do `invalid_token` and `invalid_grant`, since RFC 7009 treats an unknown token as revoked. Anything else, including `invalid_client`, a 5xx, and no answer, means `not_revoked`.
	- Every `DPoP-Nonce` response header is passed to `rememberDpopNonce`.

11. P3's Wire log stores no header, no body, and no query, only the step, method, origin, path template, status, outcome, and duration (P3 build step 6). No OAuth field can reach it, so P6 adds no redaction. The test below proves it.

- [x] **Check.** `test/poppy/oauth.test.ts` passes. Assertion claims are exact, `aud` is never the token endpoint, and 1,000 assertions have 1,000 distinct `jti` values. The `replayed_assertion_jti` break leaves `mock.violations` empty. No exchange is resent after a timeout. The Wire log rows hold no Mock token prefix.

### Step 5. DPoP keys and proofs

12. In `server/utils/poppy/dpop.ts`, export these.

	```ts
	export function createDpopKey(deps: PoppyDeps, input: { userId: string; addedCompanyId: string }):
		Promise<{ keyId: string; jkt: string }>;

	export function dpopProof(
		deps: PoppyDeps,
		keyId: string,
		input: { method: string; url: string; accessToken?: string },
	): Promise<string>;

	export function rememberDpopNonce(url: string, nonce: string): void;
	```

	- `createDpopKey` makes an ES256 key with WebCrypto, stores the private JWK as ciphertext in `poppy_keys` with `kind: "dpop"` and `id: newLocalId("pky")`, and returns its RFC 7638 thumbprint from P3's `jwkThumbprint`. One key serves one refresh-token lineage, and so one Company User ID (rule 21). A new Direct Sign-In makes a new key. A refresh never does (rule 19, 02-guides-agents.md:473).
	- `dpopProof` signs header `{ typ: "dpop+jwt", alg: "ES256", jwk }` with claims `jti`, `htm`, `htu`, and `iat`. `htu` is the URL without query or fragment. It adds `ath` when `accessToken` is given, and `nonce` when one is remembered for the URL's origin.
	- Nonces live in a per-instance map keyed by origin, capped at 500 entries. A nonce is not a secret, and a cold instance learns it again with one `use_dpop_nonce` answer. So it needs no table.
	- No proof goes to the revocation endpoint.

- [x] **Check.** `test/poppy/dpop.test.ts` passes. Proof claims and `htu` are exact. A `DPoP-Nonce` from one answer appears in the next proof to that origin. Two Added Companies never share a key. No proof is sent when the issuer does not list `ES256`.

### Step 6. Sign-in attempts, the sign-in page, and `poppy_sign_in`

13. In `server/utils/poppy/sign-in.ts`, export `openSignIn`.

	```ts
	export function openSignIn(deps: PoppyDeps, input: {
		userId: string;
		addedCompanyId: string;
		scopes: string[];
		target: { kind: "new"; label?: string } | { kind: "account"; accountId: string };
		source: "poppy_sign_in" | "challenge";
		followUp?: { key: string; tool: SignInFollowUp["tool"] };
	}): Promise<{ signInId: string; url: string } | { error: PoppySignInErrorCode }>;
	```

	- It refuses with `sign_in_unsupported` when `readSignInMetadata` refuses.
	- It refuses with `sign_in_refused` when a sign-in attempt for the same Company, by any app user, ended `unauthorized_client` or `invalid_client` less than 1 hour ago. The refusal is derived from the table and needs no column (02-guides-agents.md:396-397).
	- For an account target, the scopes become the union of the account's granted scopes and the needed ones (rule 16).
	- It reuses a pending, unexpired sign-in attempt with the same app user, Added Company, and target whose scopes include every needed scope, and whose code is not yet spent. It appends `followUp` if given. Otherwise it creates a new one and sets every older pending sign-in attempt for the same target, whose code is not spent, to `expired`.
	- `url` is `actPageUrl(deps.config, "sign_in", signInId)`, which is `${identityOrigin}/poppy/sign-in/${signInId}`.
	- Fill the `sign_in` entry of P4's `actReaders`. `open` means status `pending` and `expires_at` in the future. The prompt's displayName is "Sign in to {Company name}" and its instructions are "Open this page while signed in to sign in on {Company name}'s own page."
	- `listCompaniesForTool` adds each pending sign-in attempt of the app user to `waiting`, with act `sign_in` and its page URL (README, "Waits on the User").

14. Export the page functions.

	```ts
	export function readSignInForPage(deps: PoppyDeps, userId: string, signInId: string): Promise<PoppySignInPage | null>;

	export function startSignIn(deps: PoppyDeps, input: {
		userId: string;
		loginSessionId: string;
		signInId: string;
		label: string | null;
	}): Promise<{ authorizationUrl: string } | { status: "completed" | "denied" | "expired" | "exchanging" }>;

	export function cancelSignIn(deps: PoppyDeps, userId: string, signInId: string): Promise<void>;
	```

	`startSignIn` runs when the User presses Continue.

	1. It requires a pending, unexpired sign-in attempt owned by `userId` whose code is not spent.
	2. It makes a new `state` and a new PKCE verifier, each 32 random bytes in base64url, on every press. The latest press wins, so an older tab's redirect no longer matches.
	3. It stores `state_hash`, the verifier ciphertext, `login_session_id`, `opened_at`, `label`, and the new `expires_at`. On the first press, when the issuer lists `ES256` for DPoP, it creates the DPoP key.
	4. With a PAR endpoint, it pushes `response_type=code`, `client_id`, `redirect_uri`, `scope`, `state`, `code_challenge`, `code_challenge_method=S256`, and `prompt=consent`, with the client assertion and a DPoP proof. It returns `authorization_endpoint?client_id=…&request_uri=…`.
	5. Without one, it returns the authorization URL with the same parameters, plus `dpop_jkt` when it uses DPoP (RFC 9449 §10, not required by Poppy 1.0).
	6. A PAR answer of `invalid_client` or `unauthorized_client` settles the sign-in attempt `denied` with that code and calls `wake(deps, "sign_in", id)`. Any other PAR failure leaves the row unchanged, and the page offers Try again.

	The push happens on Continue, not on page load. A `request_uri` lasts about a minute, and a User who reads the page longer would reach the Company with a dead one. This is still the own page that pushes when the User opens it (rule 9).

15. Create the three page routes under `server/api/poppy/sign-ins/`. Each calls `guardIdentityOrigin(getRequestURL(event).origin)` and answers 404 when it returns `undefined`. Each reads the login session with `auth.api.getSession`, and answers 404 when there is no login session or the app user does not own the sign-in attempt. It never answers 403, so a stranger learns nothing.
	- `[id].get.ts` returns `PoppySignInPage`, which holds the Company name, the scopes, the status, the error code, whether it targets an existing account, that account's label, and `expires_at`.
	- `[id]/start.post.ts` takes `{ label?: string }` and returns `startSignIn`'s answer.
	- `[id]/cancel.post.ts` settles a pending sign-in attempt, whose code is not spent, as `denied` with `cancelled`, then calls `wake(deps, "sign_in", id)`.

16. Create `app/pages/poppy/sign-in/[id].vue`. The global middleware already sends an app user without a login session to `/login` and back (`app/middleware/auth.global.ts`). The page shows no text the model wrote. The page states are these.
	- Pending. It shows the Company name, the scopes, and the sentence "You sign in on {Company}'s own page. {agent name} never sees your password." For an existing account it adds "Sign in with the same {Company} account you used before ({label})." For a new account it has an optional field, Name this account. The buttons are Continue to {Company} and Cancel. Continue posts to `start`, then calls `window.location.assign(authorizationUrl)`.
	- Exchanging. It shows "Finishing sign-in" and reads the page route every second for up to 30 seconds.
	- Completed. It shows "Signed in to {Company}. You can return to your chat."
	- Denied. It shows "You declined. {agent name} will not use your {Company} account." for `access_denied` and `cancelled`, and "{Company} did not finish the sign-in." for every other code.
	- Expired. It shows "This sign-in link has expired. Ask in your chat again."

17. Create the internal routes. Both start with `requireInternalRequest(event)` and answer `503` with code `poppy_not_configured` when `poppyDeps()` is null (README, "Shared engine exports").
	- `server/api/internal/poppy/sign-ins.post.ts` takes `poppyCallScopeSchema.extend({ company, scopes, account, userAskedAgain })`, so the body is `{ userId, eveSessionId, callId, company, scopes, account?, userAskedAgain? }`. `account` is an account id or `new`. It answers `PoppyInternalAnswer<PoppyAccountSummary>`. When a signed-in account already covers the scopes, the answer is `ok` at once. When `account` names an account the User signed out, or `account` is `new` or absent while one account was signed out by the User and, for an absent `account`, no account is signed in, the answer is `error` `signed_out` and no sign-in attempt opens, unless `userAskedAgain` is true (rule 26). Otherwise it is `park`, or an `error` from `openSignIn`.
	- `server/api/internal/poppy/sign-ins/[id].get.ts` takes `userId` and answers `{ status, errorCode, account }`, where `account` is a `PoppyAccountSummary` once completed.

18. Create `agent/tools/poppy_sign_in.ts` and its helpers in `agent/lib/poppy-internal.ts`. Input is `{ company: string; scopes: string[]; account?: string; userAskedAgain?: boolean }`. It reads its caller with `poppyCallScope(ctx)` and returns `error not_linked` when that is `undefined`. On `park`, it calls `awaitUser(ctx, { act: "sign_in", id: signInId, url })`. After `"settled"` it reads the sign-in attempt and returns one of these.
	- `completed` returns `{ status: "ok", company, data: PoppyAccountSummary, companyText: [] }`, with `company` set to the requested domain.
	- `denied` with `access_denied`, `cancelled`, or `no_scope_granted` returns `error` `sign_in_declined`.
	- Any other `denied` returns `error` `sign_in_failed`, or `sign_in_refused` for the two refusal codes.
	- `expired` returns `error` `sign_in_expired`.
	- Still pending, because the wait ended or the app user sent a message, returns `needs_user` with `act: "sign_in"` and the page URL. `awaitUser` returns the same when the wait fails.

	The description says the tool asks the User to sign in on the Company's own page, and that the model must never ask the User for a password, a code, or a token. It also says that after the User signed out, the tool answers `signed_out`, and that the model sets `userAskedAgain` only when the User asked in the chat to sign in again. Rule 26 is enforced by the route rather than left to the model, because a model that only reads a description opened a new sign-in card after Sign out in the live box.

- [x] **Check.** `test/poppy/sign-in.test.ts` passes. `openSignIn` reuses and expires as described. A start with PAR yields a URL with only `client_id` and `request_uri`, and the Mock saw `prompt=consent`, S256, the exact `redirect_uri`, and a proof. A start without PAR yields every parameter. A second start replaces `state_hash`. The page routes answer 404 to another app user and to a missing login session. The `missing_prompt_consent` and `redirect_uri_mismatch` breaks behave as the table in step 2 says.

### Step 7. The callback

19. Create `server/routes/poppy/callback.get.ts`. It calls `finishSignIn` in `server/utils/poppy/sign-in.ts` and answers with `Cache-Control: no-store` and `Referrer-Policy: no-referrer`.

	```ts
	export function finishSignIn(deps: PoppyDeps, input: {
		userId: string | null;
		loginSessionId: string | null;
		query: Record<string, string>;
	}): Promise<
		| { kind: "page"; signInId: string }
		| { kind: "plain"; message: "sign_in_to_app" | "not_valid" | "other_browser" }
	>;
	```

	`page` becomes a 303 to `/poppy/sign-in/{signInId}`. `plain` becomes a small HTML page with no outside resources. Its text is "Sign in to {app name} in this browser, then open the link from your chat again." for `sign_in_to_app`, "This sign-in link is not valid. Ask in your chat again." for `not_valid`, and "This sign-in was started in another browser. Finish it there." for `other_browser`. The checks run in this order, and each failing check stops.

	1. `guardIdentityOrigin(getRequestURL(event).origin)`. `undefined` answers 404.
	2. A login session must exist. Without one, the answer is `plain` with `sign_in_to_app`, and no row changes. Better Auth's cookie is sent on this top-level GET if it is `SameSite=Lax` (inferred default).
	3. `state` must match a `state_hash`. Otherwise `plain` with `not_valid`, and no row changes.
	4. The app user and `login_session_id` must match the login session. Otherwise `plain` with `other_browser`, and no row changes. This defeats a forwarded link (rule 10, spec 1.0:2591-2595). A browser that is not the bound one changes nothing, so it cannot cancel someone's sign-in either.
	5. The sign-in attempt must be pending and its code not spent. Otherwise `page`. A replayed callback ends here, with no second exchange.
	6. `iss` must equal the stored `issuer` exactly. A missing `iss` fails too. On failure, the attempt is settled `denied` with `iss_mismatch`.
	7. An `error` parameter settles the attempt `denied` with that code. The code is stored only if it matches `^[a-z_]{1,64}$`, and otherwise as `unknown_error`. `error_description` is never stored or shown.
	8. A missing `code` settles the attempt `denied` with `invalid_request`.
	9. A compare-and-swap sets `exchange_started_at` where the status is pending and the column is null. If no row changes, the answer is `page`.
	10. `exchangeCode` runs with the opened verifier and the sign-in attempt's DPoP key.

20. On a successful exchange, check `scope`. An absent `scope` means the requested scopes. A present one counts only scopes that were requested, and the engine never uses an extra one. No granted scope settles the attempt `denied` with `no_scope_granted`, and the issued refresh token is revoked. Otherwise one transaction does the following.
	- For a new account, it inserts `poppy_accounts` with the label, issuer, granted scopes, tokens as ciphertext, `token_type`, expiry, and the DPoP key.
	- For an existing account, it locks the account row with `FOR UPDATE`. It moves the old refresh token into the retired list, writes the new tokens, scopes, and DPoP key, and adds one to `refresh_generation`.
	- It settles the sign-in attempt `completed` with `account_id` and `settled_at`.

	After the commit, it revokes the retired tokens with `revokeRetired` and does not wait for the result. It removes the old lineage's DPoP key, calls `wake(deps, "sign_in", id)`, and answers `page`. A failed wake is ignored, because the row is the truth.

21. Settle every outcome by this table.

	| Event | Sign-in attempt | Tool result |
	|---|---|---|
	| `error=access_denied` | `denied`, `access_denied` | `sign_in_declined` |
	| Cancel on our page | `denied`, `cancelled` | `sign_in_declined` |
	| Zero granted scopes | `denied`, `no_scope_granted` | `sign_in_declined` |
	| `error` with any other value, such as `invalid_scope`, `invalid_request`, `server_error`, `temporarily_unavailable` | `denied`, that value | `sign_in_failed` |
	| `iss` missing or different | `denied`, `iss_mismatch` | `sign_in_failed` |
	| `code` missing | `denied`, `invalid_request` | `sign_in_failed` |
	| Token endpoint `invalid_grant` | `denied`, `invalid_grant` | `sign_in_failed` |
	| PAR or token endpoint `invalid_client` or `unauthorized_client` | `denied`, that value | `sign_in_refused` |
	| Token endpoint unreachable, or no answer after sending | `denied`, `exchange_failed` | `company_unavailable` |
	| Token response not valid | `denied`, `invalid_response` | `sign_in_failed` |
	| Pending past `expires_at` with the code not spent | `expired` | `sign_in_expired` |
	| Code spent more than 2 minutes ago and still pending | `denied`, `exchange_interrupted` | `sign_in_failed` |

	The last two rows are lazy. Every read of a sign-in attempt applies them with a compare-and-swap. A crash between sending the code and the commit therefore ends as `exchange_interrupted` on the next read. The code cannot be sent again, and tokens the Company issued in that window are lost (04-pda.md:199, 218).

- [x] **Check.** `test/poppy/callback.test.ts` passes. There is one test per row of the table and per stopping check. Wrong `iss`, another login session, and no login session each send zero token requests. The `wrong_iss` and `replayed_code` breaks behave as step 2 says. `access_denied` wakes the parked call exactly once.

### Step 8. Tokens on requests and refresh

22. In `server/utils/poppy/accounts.ts`, export `accessFor` and `refreshAccount`.

	```ts
	export type AccountAccess = {
		accountId: string;
		generation: number;
		accessToken: string;
		tokenType: "Bearer" | "DPoP";
		dpopKeyId: string | null;
	};

	export function accessFor(deps: PoppyDeps, accountId: string):
		Promise<AccountAccess | { signedOut: "user" | "company" } | { error: "company_unavailable" }>;

	export function refreshAccount(deps: PoppyDeps, accountId: string, seenGeneration: number):
		Promise<AccountAccess | { signedOut: "company" } | { error: "company_unavailable" }>;
	```

	`accessFor` reads the row without a lock. A signed-out row, or one whose issuer no longer matches the Company's, returns `signedOut`. The issuer case first sets the row to signed out by the Company. When `refreshDue` (the owner-written piece) is false, it returns the stored access token. Otherwise it calls `refreshAccount` with the generation it read. The request function, not `accessFor`, picks the Session. It sets `target.scope.accountId`, so `ensureSession` returns the account's own Session in this Eve session (rule 29).

23. `refreshAccount` serializes refreshes with a Postgres row lock. Two function instances that both find an expired token must not both send the same refresh token. With rotation, the second request carries a token the first already replaced. With reuse detection, the Company then revokes the whole lineage. Without it, one of the two new refresh tokens is lost. The steps run inside `deps.db.transaction`. The postgres-js driver supports interactive transactions (`nuxt.config.ts:82-85`).
	1. `SELECT … FROM poppy_accounts WHERE id = $1 FOR UPDATE`. A second refresher blocks here until the first commits. Plain reads in `accessFor` do not block.
	2. If `refresh_generation` differs from `seenGeneration`, someone else refreshed, signed in again, or signed out. It returns that row's state and sends nothing.
	3. A signed-out row returns `signedOut`.
	4. `refreshGrant` runs with the stored refresh token and the lineage's DPoP key. It never runs with a new key (rule 19).
	5. On success, it stores the new access token, `token_type`, and expiry. It stores the new refresh token if one came back, and otherwise keeps the old one (rule 17). It adds one to `refresh_generation` and commits.
	6. On `invalid_grant`, it sets the row to signed out by the Company, clears both tokens, removes the DPoP key, adds one to `refresh_generation`, and commits (rule 25).
	7. On any other failure, it commits nothing and returns `company_unavailable`. The next call tries again with the same refresh token.

	The lock is held for the length of one token request, at most 15 seconds plus one permitted resend. This is a deliberate choice over a compare-and-swap lease. A lease that lapses while a slow request is in flight lets a second instance send the old refresh token, which is the exact loss this step prevents. A row lock lapses only when its transaction ends.

24. Edit P3's `companyRequest`. Add the input `auth?: AccountAuth`, where `AccountAuth` is `{ kind: "account"; accountId: string }` and a missing `auth` means signed out. Add two members to `CompanyAnswer`, `{ type: "challenge"; scopes: string[] | null; accountId: string | null }` and `{ type: "signed_out"; by: "user" | "company" }`. Record both in the README section "Shared engine exports".
	- For an account, it first refuses, with nothing sent, an account whose row belongs to another app user or another Added Company than `target.scope`, because the `account` id comes from the model. Then it calls `accessFor`, sets `target.scope.accountId`, and signs the Session JWT with `ath` (rule 23). It sends `Authorization: Bearer <token>`, or `Authorization: DPoP <token>` with a proof carrying `ath` (rule 22). It sends no proof with a Bearer token.
	- It attaches a token only to a Session destination, which P3's check 1 and P5's `apiOperation` decide. A request with `auth` and no `target` is refused.
	- On a 401 whose `WWW-Authenticate` has `error="use_dpop_nonce"`, it remembers the nonce and sends once more (rule 35).
	- On a 401 with `invalid_token`, it calls `refreshAccount` with the generation it used and sends once more with a new Session JWT and proof. If the account is now signed out, it returns `signed_out`. A 401 means the Company did not act, so the resend cannot duplicate an action (spec 1.0:1461). These two resends happen with `resend: "never"` too, because a 401 is an answer and ADR 0007 governs only requests that got none.
	- On a 401 with no code, or a 403 with `insufficient_scope`, it returns `challenge` to the caller, with `accountId` set to the account whose token was sent, or null.
	- A signed-out request never carries an access token. A Session that has carried one account's token never carries another's.

- [x] **Check.** `test/poppy/tokens.test.ts` passes. Rotation stores the new token, and the old one stays when none comes back. Three refreshes carry the same `jkt`. `changed_dpop_key_at_refresh` ends signed out by the Company. Ten concurrent `accessFor` calls with an expired token, on separate pool connections, cause exactly one Mock token request and return the same access token, with `reuseDetection` on and no lineage revoked. `invalid_token` leads to one refresh and one resend. A 5xx at refresh leaves the row untouched.

### Step 9. Challenges in `poppy_api_call` and `poppy_message`

25. In `server/utils/poppy/challenges.ts`, export these.

	```ts
	export type Challenge = { scheme: "Bearer" | "DPoP"; error: string | null; scope: string[] | null };

	export function parseChallenges(header: string | null): Challenge[];

	export type AccountChoice =
		| { kind: "send_with"; accountId: string }
		| { kind: "sign_in"; target: { kind: "new" } | { kind: "account"; accountId: string } }
		| { kind: "error"; code: "signed_out" | "account_choice_needed" | "scope_unknown" };

	export function chooseAccount(deps: PoppyDeps, input: {
		accounts: PoppyAccountSummary[];
		needed: string[] | null;
		sentWith: string | null;
		requested: string | null;
	}): AccountChoice;
	```

	`parseChallenges` reads every challenge in `WWW-Authenticate`, with quoted values and both schemes. `chooseAccount` follows this table. `requested` is the `account` input the model passed. `needed` comes from the challenge `scope`, or from the conversation event's `scope`.

	| Case | Choice |
	|---|---|
	| `needed` is null | `scope_unknown` |
	| `requested` names a signed-in account that covers `needed` | `send_with` that account |
	| `requested` names a signed-in account that lacks a scope | `sign_in` for that account |
	| `requested` names a signed-out account | `signed_out` (rule 26) |
	| The request carried account A's token | `sign_in` for A, a step-up |
	| No token. One signed-in account covers `needed` | `send_with` it |
	| No token. One signed-in account lacks a scope | `sign_in` for it |
	| No token. Two or more signed-in accounts | `account_choice_needed` |
	| No token. No signed-in account, and a signed-out one exists | `signed_out` (rule 26) |
	| No token. No accounts | `sign_in` for a new account |

26. Define the follow-up. A tool call that parks on a sign-in records a follow-up key on the sign-in attempt. The key is `requestIdFor(deps.requestIdKey, scope, "follow_up")`, and P6 adds `"follow_up"` to `RequestIdPurpose` with the prefix `fup_`. A re-run of the same tool call after the wake has the same Eve session id and call id, so it finds its record (README, "Process boundary"). P1 decides whether the tool body runs again (07-wake-paths.md:71, 107-108). The record works either way.

27. Edit the internal route behind `poppy_api_call` (P5) and its tool. Add the optional input `account`. The route runs in this order.
	1. It computes the follow-up key and looks for a sign-in attempt of this app user that records it.
	2. If the attempt is pending, the answer is `park` on it again.
	3. If it is `completed` and the follow-up has no `sentAt`, the route sets `sentAt` under a row lock and sends the original request once, with the account's token. A second challenge returns `error` `scope_not_granted` and never opens another sign-in attempt (02-guides-agents.md:405-408).
	4. If it is `denied` or `expired`, the route marks the follow-up sent and returns the matching error from step 7.
	5. Otherwise, or when the follow-up was already sent, it is a fresh call. It sends the request. On a `challenge` answer, it calls `chooseAccount`. `send_with` resends once with that account. `sign_in` calls `openSignIn` with `source: "challenge"` and the follow-up, and answers `park`.

	The tool turns `park` into `awaitUser(ctx, { act: "sign_in", id: signInId, url })`. The model never calls a second tool to continue.

28. Edit the internal route behind `poppy_message` (P3) and its tool. Add the optional input `account`. Its order matches item 27, with one difference that rule 33 requires. A 2xx answer with an `authorization` event, a matching `WWW-Authenticate`, or both is one need. The message was accepted, so the follow-up never sends it again. After a completed sign-in, the follow-up reads the conversation's events after its saved cursor, once, with the account's access token (spec 1.0:1773-1776). An `authorization` event with an unknown `error` value is still a need for its `scope` (spec 1.0:2122-2124). Whether a Company answers the earlier message on that read without a new message is inferred.

- [x] **Check.** `test/poppy/challenges.test.ts` passes. It covers one test per row of the table, multi-challenge headers, and a quoted `scope`. After sign-in, `poppy_api_call` sends its request exactly twice in total, and a second challenge returns `scope_not_granted`. `poppy_message` posts the message exactly once, and the Mock's count of message posts is 1. A sign-out followed by a challenge returns `signed_out` and opens no sign-in attempt.

### Step 10. Sign out, forget, and account deletion

29. In `server/utils/poppy/accounts.ts`, export these.

	```ts
	export function signOutAccount(deps: PoppyDeps, userId: string, accountId: string): Promise<{ confirmed: boolean }>;
	export function revokeRetired(deps: PoppyDeps, accountId: string): Promise<{ remaining: number }>;
	```

	`signOutAccount` locks the row with `FOR UPDATE`. It sets the account signed out by the User, moves the refresh token into the retired list, clears the access token, removes the DPoP key, adds one to `refresh_generation`, and commits. The engine stops using the account at once, and an in-flight refresh sees the new generation. Then it calls `revokeRetired`. `revokeRetired` revokes each retired token and removes the ones that come back `revoked`, under the row lock. `confirmed` is true when none remain. The Company User ID in `poppy_added_companies` is untouched. Sessions that used the account continue signed out (spec 1.0:1171-1175). An `ok` refresh or sign-in at the same issuer also calls `revokeRetired` for that account, without waiting for it. There is no scheduler. A User who sees "not confirmed" presses Sign out again, which retries.

30. Create `server/api/poppy/accounts/[id]/sign-out.post.ts`. It starts with `requireLoginSessionUser(event)` (P4), checks ownership, answers 404 otherwise, and returns `{ confirmed }`.

31. Edit P4's `forgetCompany` in `server/utils/poppy/added-companies.ts` into its final form. Forget calls `signOutAccount` for every account of the Added Company, with all of them in parallel and an overall cap of 15 seconds (a guess). Then it removes every row as P4 does, plus the `poppy_accounts` and `poppy_sign_ins` rows of the Added Company and the `poppy_waits` rows of those sign-ins, whatever the revocations returned. Erasure does not wait on the Company (04-pda.md:3260-3263). The page reports which Companies did not confirm the sign-out, and tells the User they can also remove the Personal Agent in that Company's account settings.

32. Export `forgetAllCompanies(userId: string): Promise<void>` from `server/utils/poppy/added-companies.ts`, beside P4's `forgetCompany`. It calls `poppyDeps()` itself and forgets every Added Company of the app user. When Poppy is off, it skips revocation and returns, and the cascade removes the rows. `forgetCompany` takes a `LoginSessionUserId` and the delete hook has none. Both functions therefore call one unexported helper in the same file that takes a plain user id, and no code outside `login-session.ts` writes `as LoginSessionUserId`. P4's authority test gains one check, that only `server/utils/auth.ts` imports `forgetAllCompanies`.

33. Edit `server/utils/auth.ts`. Add `databaseHooks.user.delete.before`, which calls `forgetAllCompanies(user.id)` through a dynamic import of `./poppy/added-companies`, the file where P4 put forget. The dynamic import keeps `pnpm auth:schema` from loading the engine. The hook never returns `false`. A revocation failure must not block the deletion. A database error throws, and Better Auth then aborts the deletion so it can be retried. This hook is the right place. Better Auth 1.7.2's `internalAdapter.deleteUser` deletes the login sessions and Better Auth accounts, then deletes the user through `deleteWithHooks`, which runs `databaseHooks.user.delete.before` (`node_modules/better-auth/dist/db/internal-adapter.mjs:233-247`, `with-hooks.mjs:115-135`). Every Better Auth path that deletes a user goes through it, including `/delete-user` (`dist/api/routes/update-user.mjs:293-346`). This repo does not turn on `user.deleteUser` today, so no app user can delete their own account yet. A raw SQL delete skips the hook, so the cascade removes the rows without revoking.

	```ts
	databaseHooks: {
		user: {
			delete: {
				before: async (user) => {
					const { forgetAllCompanies } = await import("./poppy/added-companies");
					await forgetAllCompanies(user.id);
				},
			},
		},
	},
	```

34. Edit `app/pages/settings/companies.vue` and the `poppy_companies` tool. Under each Added Company, list its accounts with label (or "Account 1", "Account 2" by `signed_in_at`), scopes, and status. A signed-in account has a Sign out button. A signed-out account with retired tokens shows "Sign-out not confirmed by {Company}" and a Try again button that posts to the same route. `poppy_companies` returns `accounts: PoppyAccountSummary[]` on each entry of `added` in `PoppyCompaniesData`, so the model can pass `account`.

- [x] **Check.** `test/poppy/sign-out.test.ts` passes. Sign out revokes with `token_type_hint=refresh_token`, the assertion, and no proof. The Company User ID stays. The next request carries no `Authorization`. With the Mock's revoke endpoint down, the account is signed out here, the token stays retired, and a second Sign out with the endpoint up confirms it. Forget with the endpoint down still removes every row. `auth.$context` `internalAdapter.deleteUser` on an app user with two Added Companies revokes both at the Mock before the rows vanish.

### Step 11. Live smoke script

35. Edit `scripts/poppy/live-smoke.ts` (P3). Add a `sign-in` mode.

	```text
	POPPY_LIVE_SMOKE=1 node scripts/poppy/live-smoke.ts sign-in \
		--company <domain> --app-user <app user id> --scope <scope> --operation <operationId>
	```

	- It exits at once without `POPPY_LIVE_SMOKE=1`.
	- It talks only to the deployed app at the identity origin, through the internal API with `INTERNAL_API_SECRET`. It never contacts the Company itself. It sends `eveSessionId` and `callId` values that start with `live-smoke-` and end with the start time, so each run has its own request ids.
	- It opens a sign-in attempt and prints the sign-in page URL and the path the metadata selects, PAR or plain, DPoP or Bearer.
	- It never opens a browser, never fetches a Company page, and has no option, prompt, or environment variable for a password, a one-time code, or a demo-account credential. A person signs in.
	- It polls the sign-in attempt every 2 seconds for up to 10 minutes.
	- It prints the outcome, the granted scopes, and the token type, then calls `--operation` once through the internal route behind `poppy_api_call` and prints the HTTP status.
	- It prints only status words, never a token, code, or URL with a Company query string.
	- Run it with `node`, as P2's scripts run, so keep it to erasable TypeScript syntax.

- [ ] **Check.** The script, pointed at `pnpm dev` with `pnpm poppy:mock` (README, "Local development"), completes once a person presses Approve as personal on the Mock page, and prints `sign-in completed`.

## Owner-written piece

`refreshDue` in `server/utils/poppy/accounts.ts`. Only `accessFor` calls it. The `invalid_token` path refreshes whatever it returns.

```ts
/**
 * Whether accessFor refreshes before it sends a request.
 * expiresAt is null when the token response had no expires_in.
 */
export function refreshDue(
	token: { obtainedAt: Date; expiresAt: Date | null },
	now: Date,
): boolean {
	// The owner writes this body, 5 to 10 lines.
}
```

The trade-off is between two costs.

- An early refresh means fewer requests meet `invalid_token`. But each refresh may rotate the refresh token. A crash between the Company's answer and the commit loses the new token and signs the account out. More refreshes open that window more often, load the Company's token endpoint, and spend its rate limit.
- A late refresh costs an `invalid_token` round trip, a new Session JWT, and a new proof. With a DPoP nonce it may cost one more. No request is lost, because the engine refreshes and resends once.
- A fixed margin, such as pda's 30 seconds (04-pda.md:223), ignores the token's lifetime. A share of the lifetime, such as refreshing after 80 percent, fits 5-minute and 24-hour tokens alike. Clock skew between the deployment and the Company eats into either.
- With no `expires_in`, the choice is between never refreshing ahead and assuming a lifetime.

The tests pin only the edges. An expired token returns true. A token obtained now with an hour left returns false. The null case is the owner's call, and the owner adds a test that records it.

## Result you see

- In chat, asking for something that needs the account, such as "show my Cliffside orders", shows a card that says Sign in to Cliffside Retail. The card opens `/poppy/sign-in/{id}` on the identity origin.
- That page names the Company and the scopes, and says the User signs in on the Company's own page and the Personal Agent never sees the password. Continue leads to the Company's own sign-in and consent page.
- After approval, the page says "Signed in to Cliffside Retail. You can return to your chat." In chat, the waiting tool call finishes with the orders. The model did not call a second tool.
- Declining shows "You declined" on the page, and the chat says the sign-in was declined.
- The Companies page lists each account with its label, scopes, status, and a Sign out button. Forget signs out first, then removes the Added Company.
- The sign-in page and the Companies page change are new screens, so the Operator looks at them in production during the production check.

## Verification

### Unit

Every file below is new, so each test fails before the step because its module does not exist. Each test also ends with P3's `expectNoViolations(mock)`, or `expectViolations(mock, ids)` when it turns on a break.

- [x] `test/poppy/sign-in.test.ts` covers the refusals, reuse and expiry of sign-in attempts, PAR and plain URLs, `prompt=consent`, S256, the exact `redirect_uri`, a new `state` on each press, ownership 404s, `sign_in_refused` within an hour of `unauthorized_client`, and the `missing_prompt_consent` and `redirect_uri_mismatch` breaks.
- [x] `test/poppy/callback.test.ts` covers every stopping check, every row of the outcome table, scope subset, absent scope, zero scope with revocation, lazy expiry, `exchange_interrupted`, and the `wrong_iss` and `replayed_code` breaks.
- [x] `test/poppy/oauth.test.ts` covers assertion claims, 1,000 unique `jti` values, `aud` equal to the issuer, no resend after a timeout, one resend after `use_dpop_nonce` and after a 429, revocation outcomes, no OAuth field in any Wire log row, and the `replayed_assertion_jti` break.
- [x] `test/poppy/dpop.test.ts` covers proof claims, `htu` without query, `ath`, nonce memory, one key per Added Company, and no proofs without `ES256`.
- [x] `test/poppy/tokens.test.ts` covers rotation, the same `jkt` on every refresh, `invalid_grant` to signed out, `invalid_token` to one refresh and one resend, the 5xx case, the issuer change, ten concurrent refreshes making one token request, the Bearer and DPoP schemes, Session JWT `ath`, separate Sessions for two accounts, and the `changed_dpop_key_at_refresh` break.
- [x] `test/poppy/challenges.test.ts` covers the account choice table, header parsing, one resend for `poppy_api_call`, `scope_not_granted` on a second challenge, one message post for `poppy_message`, and `signed_out` with no new sign-in attempt.
- [x] `test/poppy/sign-out.test.ts` covers revocation shape, Company User ID kept, the signed-out next request, unconfirmed revocation and retry, step-up revoking the replaced token, forget with the Company down, and the Better Auth delete hook.
- [x] `test/poppy/secret-sweep.test.ts` runs a full sign-in, three refreshes, a step-up, and a sign out against the Mock. The Mock's tokens and codes carry the prefixes `mock_at_`, `mock_rt_`, and `mock_code_`. No tool result, internal answer, Wire log row, or captured console line contains one of them, a string starting with `eyJ`, or a Company URL with a query string.

### Live

- [ ] **Sign in through chat against the Mock Company.** Run `pnpm poppy:mock --knobs par=required,dpop=nonce,rotateRefreshTokens` and `pnpm dev` with the local setup from the README section "Local development", with `localhost:4010` added for your app user through the add page. In chat, ask for the Mock orders. Click the card, press Continue, then press Approve as personal on the Mock page. Pass when the chat shows the orders within 5 seconds of the approval, the page says "You can return to your chat", the Wire log shows one PAR and one code exchange, and Ctrl-C in the `pnpm poppy:mock` terminal prints `violations: 0`.
- [x] **Decline.** Repeat, and press Deny on the Mock page. Pass when the page says "You declined" and the chat says the sign-in was declined.
- [ ] **Step-up.** After the first box, ask for an action that needs `orders:write`. Approve again. Pass when the action completes and the Mock's state shows the old refresh token revoked.
- [ ] **Forwarded link fails.** Copy the Company URL that Continue opens and finish the Mock approval in a private window where a different app user has a login session. Pass when that window shows "This sign-in was started in another browser", the Wire log shows no code exchange, and the original sign-in attempt is still pending.
- [ ] **Sign out and forget.** On the Companies page, press Sign out on the Mock account, then ask for the orders again. Pass when the page shows Signed out, the Mock shows the token revoked, and the chat says the account is signed out and asks whether to sign in again, with no card. Then press Forget. Pass when the Added Company is gone and the Mock shows no live refresh token.
- [ ] **Cliffside Retail sign-in.** Run the step 11 command with `--company cliffside-retail.com`, the narrowest read scope Cliffside's `auth.scopes` lists, and a read operation from its OpenAPI document. Open the printed link in a browser with a login session as that app user, press Continue, and sign in on Cliffside's own page with a demo account that you type yourself. Pass when the script prints `sign-in completed`, a non-empty scope list, the token type, and a 2xx for the call. Then press Sign out on the Companies page. Pass when it shows Signed out with no "not confirmed" note.

### Perf

Each budget is a guess until the first run, which becomes the baseline.

- [x] **`sign_in_callback_ms`.** The probe is `pnpm test test/poppy/sign-in.perf.test.ts`, which runs 50 sign-ins against the in-process Mock and times the callback from request start to the 303. It fails when p95 exceeds 800 ms.
- [x] **`refresh_contention_p95_ms`.** The same file runs 20 concurrent `accessFor` calls on one account with an expired token, with `tokenDelayMs: 200` on the Mock. It fails when the Mock counts more than one token request, or when p95 exceeds 700 ms.
- [x] **`token_requests_per_account_hour`.** The same file sends one request a minute for 60 minutes on a fake clock, with `accessTokenTtlSeconds: 3600`. It fails when the Mock counts more than 2 refreshes. This number follows from the owner's `refreshDue`.

### Production

- [ ] The README production check passes after the last P6 commit deploys, and `pnpm poppy:prod-check` prints only `PASS` lines. The build log shows the migration for `poppy_sign_ins` and `poppy_accounts` applied with no error.
- [ ] **Signed-out paths still work.** A conversation and a signed-out API call with Cliffside Retail still succeed in the production chat.
- [ ] **Direct Sign-In at Cliffside Retail.** The Cliffside Retail live box above passes in production. A person signs in with a demo account on Cliffside Retail's own page. No script, agent, or model types a password.
- [ ] **Sign out.** Press **Sign out** on `/settings/companies`. Pass when the account shows as signed out and the next signed-in API call asks for sign-in again.
- [ ] **New screens.** The Operator looks at `/poppy/sign-in/<id>` and the changed `/settings/companies` page in production.

## Out of scope

- Mediated Sign-In, Device Sign-In, browser sign-in, and the `poppy:browser-sign-in` scope.
- MCP, and tokens for one service with `resource` (RFC 8707).
- A refresh that asks for fewer scopes.
- Blind signing and `PS384`.
- A scheduler that retries revocation. A User retries by pressing Sign out again.
- Turning on Better Auth's `user.deleteUser`, which lets app users delete their own account.
- Remembering which account a conversation used. With two signed-in accounts, the model passes `account`.
- Telling two rows for the same Company account apart. Poppy 1.0 gives no account identity.
- Operations and the Approval page, which are P7.

## Contract change requests

1. **No account identity.** Poppy 1.0 has no field that names the Company account a sign-in used. P6 keys `poppy_accounts` rows by its own id, takes a label from the User, and cannot detect a re-sign-in or step-up that used a different Company account. What settles it is the Operator's decision whether to ask the spec authors for an account hint in the token response. Until then the README's "Added Company and account" means one row per refresh-token lineage, and the limit stays recorded here and in the out of scope list.
