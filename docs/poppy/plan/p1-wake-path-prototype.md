# P1. Prototype the wake path

Back to the [plan](README.md). Decision under test is [ADR 0006](../../adr/0006-waits-as-eve-interactive-authorizations.md). Research behind it is [07-wake-paths.md](../../../repos/_research/07-wake-paths.md).

Source shorthand used below.

- `spec 1.0:N` is line N of `repos/personal-agent-protocol/content/versions/1.0/spec.mdx`.
- `eve:<path>:N` is line N of `node_modules/eve/docs/<path>` (eve 1.2.0).
- `eve-src:<path> symbol` is a minified file under `node_modules/eve/dist/src/`, cited by symbol.
- `07:N` is line N of `repos/_research/07-wake-paths.md`. `0006:N` is line N of ADR 0006. A README source names the README section in quotes, because the README's line numbers move.
- Labels follow the research note. **Verified** means read in a source. **Inferred** means it follows from verified facts but has not run. **Guess** means no direct evidence.

## Goal

Find out with throwaway code whether an Eve tool call can park on an Eve interactive authorization that is not an OAuth sign-in, wake from a Nitro route, and return a normal tool result, then record the answer in ADR 0006 and the README.

## Depends on

- [ ] Nothing in this plan. Branch `p1/wake-path-prototype` from `main`.
- [ ] A Postgres database you may add and drop a throwaway table in, for Development and for this branch's Preview. A Neon branch is enough.
- [ ] The repo is linked to its Vercel project (`vercel link`) and can build a preview deployment.

## Files

P1 has one branch and one commit on `main`. The prototype branch is never merged. It is the one exception to the plan's rule of commits straight to `main` (README, "How work lands"). The result commit is documentation only.

**Prototype branch `p1/wake-path-prototype`.** Delete it after the result commit is on `main`.

| Action | Path | Purpose |
|---|---|---|
| create | `server/utils/poppy/prototype-gate.ts` | `decideGate`, the owner-written piece. No imports. |
| create | `server/utils/poppy/prototype-waits.ts` | The throwaway row store and the wake fetch. |
| create | `server/api/internal/poppy/prototype/waits.post.ts` | Get or create the wait row for one tool call. |
| create | `server/api/internal/poppy/prototype/waits/[id]/gate.get.ts` | The engine's decision for a row. |
| create | `server/api/internal/poppy/prototype/waits/[id]/callback.put.ts` | Stores the Eve callback URL against the row. |
| create | `server/api/internal/poppy/prototype/expire-due.post.ts` | Deadline sweep. Built only if scenario W4 needs it. |
| create | `server/api/poppy/prototype/[id]/settle.post.ts` | Login-session route that settles the row and wakes the call. |
| create | `app/pages/poppy/prototype/[id].vue` | The page the wait card links to. |
| create | `agent/lib/poppy-internal.ts` | Fetch helpers for the prototype internal routes. |
| create | `agent/tools/poppy_wait_probe.ts` | The probe tool for path A. |
| create | `agent/tools/poppy_wait_probe_poll.ts` | The probe tool for the fallback. Built only if path A fails. |
| create | `test/poppy/prototype/decide-gate.test.ts` | Unit table for `decideGate`. |
| edit | `package.json`, `pnpm-lock.yaml` | Adds `vitest` as a dev dependency on this branch only. P2 adds it for real. |

**Result commit, straight to `main`.**

| Action | Path | Purpose |
|---|---|---|
| edit | `docs/adr/0006-waits-as-eve-interactive-authorizations.md` | Status and evidence. See build step 14. |
| edit | `docs/poppy/plan/README.md` | The "Waits on the User" contract and "What stays unproven". See build step 14. |
| create | `docs/adr/0008-waits-as-durable-polls.md` | Only if the fallback wins. |

## The one change

ADR 0006 moves from `proposed` to `accepted` or `rejected` with evidence from a running prototype, and the README names the one wake mechanism that P4 builds.

## Protocol rules

P1 sends nothing to a Company, so no wire rule of the spec applies. These are the rules the wait must keep. They come from the contract, the ADRs, the spec, and the Eve docs.

| Rule | Source |
|---|---|
| The row is the truth. A parked call only watches it. | README "Waits on the User" |
| The wake carries no authority. After a wake the engine reads the row again and decides from the row. | README "Waits on the User", 0006:19 |
| The callback URL is a bearer secret and also appears in the Eve session stream, so `completeAuthorization` decides from server state and never from callback params. | 0006:19, 07:82-90 (verified) |
| A parked call waits at most one hour. When the wait ends, or the app user sends a message first, the tool returns `needs_user` with the page URL. | README "Waits on the User" |
| The row stays open after the wait ends. A later tool call picks it up. | README "Waits on the User", 0006:19 |
| A tool sends the app user id, the Eve session id, and the Eve call id, and the engine finds its rows by the call id. | README "Process boundary" |
| Private keys, tokens and similar secrets stay out of model context. The tool result carries no callback URL and no token. | spec 1.0:2444-2447 |
| An interactive authorization needs a caller with `principalType: "user"`. Otherwise it fails with `principal_required`. | eve:connections/index.mdx:262, eve:guides/auth-and-route-protection.md:365 (verified) |
| A turn that a schedule started never opens a sign-in. Calls fail with `sign_in_unavailable`. | eve:connections/index.mdx:331 (verified) |
| A new message from the app user withdraws an open sign-in. Later calls in that turn fail with `sign_in_cancelled`. | eve:connections/index.mdx:250, eve:connections/index.mdx:329 (verified) |
| After the sign-in completes, Eve re-runs the tool call. The tool body must be idempotent up to the `ctx.getToken` call. | eve:guides/auth-and-route-protection.md:363 (verified), 07:107-109 |
| An Eve session with pending authorization stays on its deployment. A deleted deployment strands the run. | eve:concepts/execution-model-and-durability.mdx:37, eve:concepts/execution-model-and-durability.mdx:153-159 (verified) |
| Interactive authorization survives restarts and redeploys. | eve:connections/index.mdx:262 (verified in docs, not run) |
| The callback URL never carries `VERCEL_AUTOMATION_BYPASS_SECRET`. | eve:connections/index.mdx:318 (verified) |

## Build instructions

### Part A. Pre-flight

1. Branch and install.
   - Run `git switch -c p1/wake-path-prototype main`.
   - Run `pnpm add -D vitest` on this branch only.
   - Run `vercel env pull` so `.env` has `DATABASE_URL`, `INTERNAL_API_SECRET` and `BETTER_AUTH_URL` for Development.
   - Start `pnpm dev`, open `http://localhost:3000`, and sign in. Interactive authorization needs a user principal (eve:connections/index.mdx:262).

### Part B. The prototype (path A)

2. `server/utils/poppy/prototype-gate.ts`. Pure module with no imports, so Vitest can load it without Nuxt.

   ```ts
   export type ProbeStatus = "pending" | "settled" | "declined" | "expired";

   export type ProbeRow = {
     id: string;
     userId: string;
     status: ProbeStatus;
     deadlineAt: number; // ms since the epoch
   };

   export type GateDecision =
     | { kind: "proceed" }
     | { kind: "park" }
     | { kind: "fail"; reason: "wait_expired" | "wrong_user" | "declined" };

   export function decideGate(row: ProbeRow, principalId: string, now: number): GateDecision;
   ```

   The body is the owner-written piece below. Until the owner writes it, the body is `throw new Error("decideGate: owner-written")`.

3. `server/utils/poppy/prototype-waits.ts`. The throwaway row store.
   - Use raw SQL through `db.execute(sql\`...\`)` with `db` from `@nuxthub/db` and `sql` from `drizzle-orm`. Do not add a Drizzle schema file or a migration. Migrations run at build time and on `pnpm dev` (`docs/ENVIRONMENT.md`), and a prototype migration would land in the journal of a shared database.
   - On first use in a process, run `CREATE TABLE IF NOT EXISTS poppy_p1_waits` with these columns.

     | Column | Type | Note |
     |---|---|---|
     | `id` | `text primary key` | Random, 16 bytes base64url. |
     | `user_id` | `text not null` | The app user id. |
     | `eve_session_id` | `text not null` | |
     | `call_id` | `text not null` | `unique (eve_session_id, call_id)`. |
     | `status` | `text not null` | `pending`, `settled`, `declined` or `expired`. |
     | `callback_url` | `text` | Set by `startAuthorization`. |
     | `callback_origin` | `text` | The origin of `callback_url`, kept for the record. |
     | `created_at` | `timestamptz not null default now()` | |
     | `deadline_at` | `timestamptz not null` | `created_at` plus the cap. |
     | `settled_at` | `timestamptz` | |
     | `wake_status` | `integer` | HTTP status of the wake fetch. |
     | `proceed_seen_at` | `timestamptz` | First time the gate returned `proceed`. The perf probe reads it. |
     | `runs` | `integer not null default 0` | Incremented on every gate read. |

   - The cap is `POPPY_P1_WAIT_CAP_SECONDS`, default `3600`.
   - Exports and behaviour.

     ```ts
     export function openProbeWait(input: { userId: string; sessionId: string; callId: string; origin: string }): Promise<{ id: string; pageUrl: string; deadlineAt: number }>;
     export function readProbeGate(id: string, userId: string): Promise<{ decision: GateDecision; status: ProbeStatus }>;
     export function storeProbeCallback(id: string, userId: string, callbackUrl: string): Promise<void>;
     export function settleProbeWait(id: string, userId: string, outcome: "settled" | "declined"): Promise<{ status: ProbeStatus; callbackUrl: string | null }>;
     export function wakeProbeWait(id: string, callbackUrl: string, allowedOrigins: readonly string[], query?: Record<string, string>): Promise<{ status: number; ms: number }>;
     ```

   - `openProbeWait` inserts with `ON CONFLICT (eve_session_id, call_id) DO NOTHING`, then selects. The re-run after a wake must find the same row.
   - `pageUrl` is `${origin}/poppy/prototype/${id}`. The internal route passes `getRequestOrigin(event)` as `origin`, which is the app origin the Eve tool called through `appOrigin()`.
   - `readProbeGate` calls `decideGate(row, userId, Date.now())`, increments `runs`, and sets `proceed_seen_at` once.
   - `storeProbeCallback` accepts only the path shape `/eve/v1/connections/[^/]+/callback/[^/]+/[^/]+` with no query, fragment or userinfo, the same check as `isValidEveResumeUrl` in `server/utils/connect.ts:153-175`. It does not check the origin. It records the origin in `callback_origin`.
   - `wakeProbeWait` sends `GET` to the stored URL with `redirect: "manual"`, `AbortSignal.timeout(10_000)`, no cookie, and `x-vercel-protection-bypass` when `VERCEL_AUTOMATION_BYPASS_SECRET` is set. It refuses an origin that is not in `allowedOrigins` and records the refusal. It writes `wake_status`.

4. Internal routes. Each starts with `requireInternalRequest(event)` (`server/utils/internal-api.ts`) and validates input with zod.
   - `server/api/internal/poppy/prototype/waits.post.ts`. Body `{ userId, sessionId, callId }`. Returns `openProbeWait({ ...body, origin: getRequestOrigin(event) })`.
   - `server/api/internal/poppy/prototype/waits/[id]/gate.get.ts`. Query `userId`. Returns `readProbeGate(...)`.
   - `server/api/internal/poppy/prototype/waits/[id]/callback.put.ts`. Body `{ userId, callbackUrl }`. Returns `204`.

5. `server/api/poppy/prototype/[id]/settle.post.ts`. The act route.
   - `const userId = await requireSessionUserId(event)` (`server/utils/session.ts:6`).
   - Body `{ outcome: "settled" | "declined" }`.
   - Call `settleProbeWait`. Answer `404` when the row is not this app user's, and `409` when it is not `pending`.
   - When `callbackUrl` is set, call `wakeProbeWait` with `allowedOrigins` made of `getRequestOrigin(event)`, `process.env.EVE_BASE_URL` when set, and the comma-separated `POPPY_P1_CALLBACK_ORIGINS` when set.
   - Return `{ status, wake: { status, ms } | null }`. Never return the callback URL.

6. `app/pages/poppy/prototype/[id].vue`. Shows the row id and two buttons, **Settle** and **Decline**. Each posts to the settle route and prints the JSON answer on the page.

7. `agent/lib/poppy-internal.ts`. Three helpers that follow `agent/lib/profile-internal.ts`.
   - `openProbeWait(input)`, `fetchProbeGate(id, userId)` and `storeProbeCallback(id, userId, callbackUrl)`.
   - Each calls `${appOrigin()}/api/internal/poppy/prototype/...` with `internalHeaders()` (`agent/lib/internal-api.ts`), plus `x-vercel-protection-bypass` when `VERCEL_AUTOMATION_BYPASS_SECRET` is set.
   - Each throws on a non-2xx answer. The probe must not mistake an outage for a decision.

8. `agent/tools/poppy_wait_probe.ts`. Default export `defineTool` from `eve/tools`.
   - `description` is "P1 prototype only. Waits until the app user settles a test row on a web page, then reports the outcome. Call it only when the app user asks to run the wait probe."
   - `inputSchema` is `z.object({})`.
   - `execute(_input, ctx)` does these steps in order.
     1. Read `userId` from `ctx.session.auth.current?.principalId`. Without one, return `{ status: "error", code: "no_user", message: "Sign in to the web app first." }`.
     2. `const wait = await openProbeWait({ userId, sessionId: ctx.session.id, callId: ctx.callId })`.
     3. Log one line `p1.probe.run` with `waitId`, `callId`, `deploymentId` (`process.env.VERCEL_DEPLOYMENT_ID ?? "local"`) and `Date.now()`.
     4. Call `await ctx.getToken(probeGate(wait, userId), { authKey: \`poppy-${wait.id}\`, connection: { url: \`${wait.pageUrl}#session=${encodeURIComponent(ctx.session.id)}&call=${encodeURIComponent(ctx.callId)}\` }, displayName: "Poppy test wait" })`. The fragment is how P4's provider learns the call id (P4 build item 16).
     5. Catch only errors where `isConnectionAuthorizationFailedError(error)` is true (`eve/connections`, eve:connections/index.mdx:342). Return `{ status: "needs_user", act: "approval", url: wait.pageUrl, debug: { reason: error.reason, callId: ctx.callId } }`. Rethrow every other error. Eve parks the call through what `ctx.getToken` throws, so swallowing it breaks the park.
     6. Read the gate again with `fetchProbeGate`. The token carries no authority. Return `{ status: "ok", company: "prototype", data: { outcome, waitId, callId, deploymentId }, companyText: [] }`.
     7. Before each return, log one line `p1.probe.return` with `waitId`, the result `status` and `Date.now()`.
   - `probeGate(wait, userId)` returns `defineInteractiveAuthorization<{ waitId: string }>({ ... })` from `eve/connections` with these three members.
     - `getToken({ principal })`. Throw `ConnectionAuthorizationFailedError(\`poppy-${wait.id}\`, { reason: "wrong_user", retryable: false })` when `principal.type !== "user"` or `principal.id !== userId`. Then map `fetchProbeGate` as follows. `proceed` returns `{ token: \`wait:${wait.id}\` }`. `park` throws `ConnectionAuthorizationRequiredError(\`poppy-${wait.id}\`)`. `fail` throws `ConnectionAuthorizationFailedError` with the decision's reason and `retryable: false`.
     - `startAuthorization({ connection, callbackUrl })`. Log one line `p1.probe.connection` with whether `connection.url` arrived with the `#session=...&call=...` fragment intact and whether its call id equals `ctx.callId`. Never log the callback URL. Call `storeProbeCallback(wait.id, userId, callbackUrl)`. Return `{ challenge: { url: wait.pageUrl, displayName: "Poppy test wait", instructions: "Open the page to settle the test wait.", expiresAt: new Date(wait.deadlineAt).toISOString() }, resume: { waitId: wait.id } }`. `expiresAt` is documented to clamp the authorization deadline (`eve-src:connections/errors.d.ts` `ConnectionAuthorizationChallenge.expiresAt`). The clamp was not found in the runtime source, so W4 tests it.
     - `completeAuthorization({ resume, callback })`. Throw `ConnectionAuthorizationFailedError(..., { reason: "wait_mismatch", retryable: false })` when `resume?.waitId !== wait.id`. Log the names of `callback.params`, never the values. Read the gate. `proceed` returns the token. `fail` throws with the decision's reason and `retryable: false`. `park` with `callback.params.error` set throws with reason `wait_withdrawn` and `retryable: false`. Eve itself calls back with `params: { error: <reason> }` when it ends a sign-in without completion (`eve-src:harness/hitl/sign-in-callbacks.js` `signInsEnded`, verified). `park` without `error` throws with reason `not_settled` and leaves `retryable` out, so the next probe may open a new wait.

9. `test/poppy/prototype/decide-gate.test.ts`. The unit table under Verification. Run it with `pnpm exec vitest run test/poppy/prototype`, because `pnpm test` arrives only with P2.

### Part C. The fallback, only if path A fails

10. `agent/tools/poppy_wait_probe_poll.ts`. Build it only when the decision rule in step 13 picks the fallback. Default export `defineWorkflowTool` from `eve/tools` with `execute`.
    - The body starts with `"use workflow"` (eve:tools/workflows.mdx:81-82).
    - A `"use step"` helper opens the wait with `openProbeWait`. A second `"use step"` helper reads the gate with `fetchProbeGate`. Steps own every fetch and every `process.env` read (eve:tools/workflows.mdx:83-86).
    - The loop reads the gate. `proceed` returns `ok`. `fail` returns `needs_user`. `park` races `sleep(5_000)` from `eve/workflow` against a promise that resolves on `ctx.abortSignal` `abort`, exactly as eve:tools/workflows.mdx:838-849 shows. When the abort wins, return `needs_user`. A paused body does not see the abort by itself (eve:tools/workflows.mdx:831-832).
    - The settle route needs no wake for this path. The callback URL column stays empty.
    - Then rerun scenarios W1 to W5 against this tool and record the results the same way.

### Part D. Run, decide and record

11. Run every live and perf box under Verification on the local dev server, then on the preview deployment. Keep a results table with one row per scenario. Its columns are the scenario id, pass or fail, the observed values that the box asks you to record, and the commit hash.

12. Record these observations even when every box passes. The result commit quotes them.
    - The callback URL host on local dev and on the preview deployment. Production uses `https://${VERCEL_PROJECT_PRODUCTION_URL}` (07:78-81, verified in source), and P1 cannot exercise it.
    - What the chat sign-in card shows for the wait. `useAuthorizationChallenges` renders a card for every `request.kind === "sign-in"` (`app/composables/chat/useAuthorizationChallenges.ts:62-86`, 07:99-101).
    - The `reason` the probe caught in W3 and W4, and whether the probe body ran again or Eve settled the call itself.
    - The `name` segment of the callback path. It shows how Eve derives the connection name from `authKey`.
    - The `p1.probe.connection` line. It shows whether the fragment on `connection.url` reaches `startAuthorization` intact. P4 build item 16 reads the call id from it.

13. Decide with this rule. Path A is adopted only when W1, W2, W3, W4, W5b and W6 all pass. Any failure among them picks the fallback, which must then pass W1, W3, W4 and W5b in its own run. If both fail, stop and escalate to the Operator with the results table.

    | Id | Predicate that must hold for path A |
    |---|---|
    | W1 | A `GET` of the stored callback URL from the Nitro settle route wakes the parked call, and the chat shows the probe's `ok` result within 10 seconds of clicking **Settle**. |
    | W2 | The re-run reuses `ctx.callId`. Exactly one `poppy_p1_waits` row exists per probe call. |
    | W3 | A message from the app user during the wait ends the call with the probe's own `needs_user` result, produced by the tool body. |
    | W4 | With a 120-second cap and no action, the probe returns `needs_user` within 180 seconds, either through `challenge.expiresAt` alone or through the deadline sweep. |
    | W5b | On a preview deployment, a wait parked on deployment A and settled after deployment B is live returns `ok`, and the re-run logs deployment A's id. |
    | W6 | A wake while the row is still `pending` never yields `ok`. |

    W4 passing only through the sweep still adopts path A. In that case the sweep becomes part of the design, and contract change request 2 applies.

14. Open `p1/wake-path-result` from `main` and edit these places with the result.

    | File and place | If path A is adopted | If the fallback is adopted |
    |---|---|---|
    | `0006:2` | `status: accepted` | `status: rejected` |
    | `0006:9` | Replace with one sentence naming the date, the commit, the scenarios run, and the one gap. The production callback base was not exercised. | Replace with the failed predicate id and its observed value. Point at ADR 0008. |
    | `0006:15` | Keep. The poll loop stays the fallback. | Replace with "Chosen. See ADR 0008." |
    | `0006:19` | Append the observed facts. How the deadline ends a wait (`challenge.expiresAt` or the sweep). What the app user's message yields. The callback URL host. | Keep, and add that the poll interval is the wake latency. |
    | `docs/adr/0008-waits-as-durable-polls.md` | Not created. | Create with the decision, the interval, and the replay-growth cost (07:213-216). |
    | README "Waits on the User", the bullet that ends "The route then wakes every parked call in `poppy_waits` that watches the row." | Append "It wakes a call by fetching the call's Eve callback URL from the server." | Change the last sentence to "The parked call sees the change on its next poll. Nothing wakes it." |
    | README "Waits on the User", the bullet that starts "A parked call waits at most one hour." | Keep, unless W3 showed Eve settles the call itself. Then apply contract change request 1. | Keep. |
    | README "Waits on the User", the bullet that starts "P1 decides how the park and the wake are built" | Replace with "ADR 0006 records how the park and the wake are built. P4 builds one helper and the `poppy_waits` table. P6 and P7 reuse both." | Same sentence with ADR 0008. |
    | README "What stays unproven until a step runs", the first bullet | Replace with "The production callback base of an Eve wait has not been exercised. P4's first production deploy checks it." | Remove the bullet. |

    If the `p1.probe.connection` line shows that the fragment did not arrive intact, also edit P4 build item 16 in the same commit, so the provider finds the call id another way. Also apply the accepted contract change requests below to the README in the same commit.

## Owner-written piece

`decideGate` in `server/utils/poppy/prototype-gate.ts`, signature in build step 2. It turns a row into the gate's decision. P4's wait helper inherits the rule, so the choice outlives the prototype.

```ts
export function decideGate(row: ProbeRow, principalId: string, now: number): GateDecision {
  // owner-written, 5 to 10 lines
}
```

The trade-offs.

- **Settled after the deadline.** The row is the truth (README "Waits on the User"), so a row settled after its deadline may `proceed`. A hard deadline instead fails it as `wait_expired` and makes the app user ask again even though they acted.
- **Declined.** Returning `proceed` makes the probe report the decline as an `ok` result the model reads in its own words. Returning `fail` with `declined` makes Eve settle the sign-in as failed. With `retryable: false`, Eve then refuses to ask again in the same turn (eve:connections/index.mdx:327), and the model reads Eve's sign-in text instead of the tool's.
- **Wrong user.** Failing loudly stops a call that watches another app user's row. Parking hides the error and holds the turn open until the deadline.
- **Order of checks.** The order decides which reason wins when two apply, such as a wrong user on an expired row.

## Result you see

- In the web chat, "Run the wait probe" opens a sign-in card titled "Poppy test wait" that links to `/poppy/prototype/<id>`.
- Clicking **Settle** on that page shows `wake.status` and, within seconds, the chat shows the probe's `ok` result.
- A results table with one row per scenario, and a documentation commit on `main` that sets ADR 0006 to `accepted` or `rejected`.

## Verification

### Unit

- [ ] `pnpm exec vitest run test/poppy/prototype` fails while `decideGate` throws, and passes after the owner writes it. The table has one case per row below, plus cases the owner adds for their chosen order of checks.

  | Row status | Principal | Now vs deadline | Expected decision |
  |---|---|---|---|
  | `pending` | the row's app user | before | `park` |
  | `pending` | the row's app user | after | `fail`, `wait_expired` |
  | `settled` | the row's app user | before | `proceed` |
  | `settled` | the row's app user | after | the owner's choice, stated in the test name |
  | `declined` | the row's app user | before | the owner's choice, stated in the test name |
  | `expired` | the row's app user | any | `fail`, `wait_expired` |
  | `pending` | another app user | before | `fail`, `wrong_user` |

### Live

Unless a box says otherwise, run each scenario on `pnpm dev` at `http://localhost:3000`, signed in. Start each one by typing "Run the wait probe" in a new chat and waiting for the card. Read rows with `psql "$DATABASE_URL" -c "select id, status, runs, wake_status, callback_origin from poppy_p1_waits order by created_at desc limit 3"`.

- [ ] **W1. Wake from Nitro.** Click the card link, then **Settle**. Pass when the page shows a `wake.status` in the 2xx range and the chat shows the probe result with `"status":"ok"` and `"outcome":"settled"` within 10 seconds, with no second card. Record the `wake.status` value and the `p1.probe.connection` line.
- [ ] **W2. Stable re-run.** After W1, read the logs for `p1.probe.run`. Pass when every line for this probe has the same `callId` and the query above shows one row for it with `runs` of 2 or more.
- [ ] **W3. Message during the wait.** With the card open, type "never mind" in the chat. Pass when the probe result is `"status":"needs_user"` with `url` ending in `/poppy/prototype/<id>`, a `p1.probe.return` log line shows the probe body returned it, and the model's reply mentions the page. Record `debug.reason`. Then click **Settle** on the page. Pass when the page shows a `wake.status`, no new turn starts in the chat, and no error card appears. Record that `wake.status`.
- [ ] **W4. Deadline.** Restart `pnpm dev` with `POPPY_P1_WAIT_CAP_SECONDS=120`. Start the probe and do nothing.
  - D1 passes when the probe returns `needs_user` within 180 seconds with no action. Record `debug.reason`.
  - If D1 fails, build `server/api/internal/poppy/prototype/expire-due.post.ts`. It marks overdue `pending` rows `expired` and calls `wakeProbeWait` with `query: { error: "wait_expired" }`. Run `curl -s -X POST -H "authorization: Bearer $INTERNAL_API_SECRET" http://localhost:3000/api/internal/poppy/prototype/expire-due`. D2 passes when the probe returns `needs_user` within 10 seconds of the curl.
  - W4 passes when D1 or D2 passes. Record which.
- [ ] **W5a. Local restart, an approximation.** A new `eve dev` server leaves earlier runs dormant unless it starts with `--resume` (eve:reference/cli/index.md:326-328). `pnpm dev` starts eve dev itself, so run the two halves apart.
  - Terminal 1 runs `pnpm exec eve dev --no-ui --port 2000`.
  - Terminal 2 runs `EVE_BASE_URL=http://localhost:2000 pnpm dev` (eve:guides/frontend/nuxt.mdx:87).
  - Start the probe. Stop terminal 1 with Ctrl-C, then run `pnpm exec eve dev --no-ui --port 2000 --resume`. Click **Settle**.
  - Pass when the chat shows `ok`. Also edit a comment in `agent/tools/poppy_wait_probe.ts` while a probe is parked, then settle. Pass when the chat shows `ok` (eve:reference/cli/index.md:326 says rebuilds keep runs eligible).
  - This box does not test Vercel deployment pinning, the routing of `/eve/v1/*` to the `eve` service, the Vercel Workflow queue, Deployment Protection, or the production callback base.
- [ ] **W5b. Preview redeploy, the real test.** Do the pre-flight once, then the test.
  - Pre-flight. Run `vercel env ls preview`. If the Preview `DATABASE_URL` is the production database, add a branch-scoped one with `vercel env add DATABASE_URL --environment preview --git-branch p1/wake-path-prototype`. `appOrigin()` prefers `BETTER_AUTH_URL` (`agent/lib/internal-api.ts`), so if Preview carries the production URL, add a branch-scoped `BETTER_AUTH_URL` equal to the branch alias URL the same way. If Deployment Protection is on for previews, turn on Protection Bypass for Automation so `VERCEL_AUTOMATION_BYPASS_SECRET` exists (inferred), and pass Vercel Authentication in the browser (eve:connections/index.mdx:318).
  - Deploy A. Push the branch. Open the chat on the branch alias URL, not the immutable deployment URL, so the next deploy moves the alias. Start the probe and wait for the card. Note deployment A's id from the `p1.probe.run` log in `vercel logs`.
  - Deploy B. Run `git commit --allow-empty -m "p1: redeploy" && git push`. Wait until `vercel ls` shows the new deployment as Ready. If the project has no Git connection, deploy with `vercel deploy` both times and move a stable alias with `vercel alias set <deployment-url> <alias>`.
  - Settle. Open the card link on the alias, so deployment B serves the page and the settle route. Click **Settle**.
  - Pass when the chat shows `ok` and the re-run's `p1.probe.run` log shows deployment A's id while the settle route's log shows deployment B's id. Record the callback URL host from `callback_origin`.
  - Cleanup. Remove each branch-scoped variable with `vercel env remove <name> --environment preview --git-branch p1/wake-path-prototype` (verified, CLI 66.0.0 help), and drop the table with `psql "$DATABASE_URL" -c "drop table poppy_p1_waits"`.
- [ ] **W6. Early wake.** Start the probe. Copy `callback_url` with `psql "$DATABASE_URL" -c "select callback_url from poppy_p1_waits order by created_at desc limit 1"` and run `curl -s -o /dev/null -w '%{http_code}\n' "<callback_url>"` without settling. Pass when the chat never shows `ok` for this probe while the row is `pending`. A second card or a `needs_user` result both pass. Then click **Settle** on the newest card. Pass when the chat shows `ok`. Record the curl status code.

### Perf

The first measurement becomes the baseline. Every number here is a guess until then.

- [ ] **Wake latency.** The time from `settled_at` to `proceed_seen_at` on the same row, read from one clock, the database. Probe `psql "$DATABASE_URL" -c "select round(extract(epoch from (proceed_seen_at - settled_at)) * 1000) as ms from poppy_p1_waits where proceed_seen_at is not null order by created_at desc limit 5"` after five W1 runs. Fails when the median is above 5,000 ms locally or above 10,000 ms on the preview. For the fallback, it fails above the poll interval plus 2,000 ms.
- [ ] **Steering latency.** The time from sending "never mind" in W3 to the probe's `needs_user` return, on one machine. Probe the start time of the message request in the browser devtools Network panel against the `p1.probe.return` log line. Fails above 10,000 ms.

### Production

P1 ships no code to production. Its result commit changes documentation only.

- [ ] The production check in the README passes after the result commit deploys. `pnpm poppy:prod-check` does not exist yet, so run the boxes by hand. Poppy is off, and `GET /poppy/agent.json` answers 404.
- [ ] The prototype is gone. `git branch -a` lists no `p1/` branch, the branch-scoped Preview variables are removed, and the table `poppy_p1_waits` is dropped.

## Out of scope

- The real tables, the wait helper, and the three act pages. P4, P6 and P7 build them.
- Changing the chat sign-in card for Poppy waits. P4 decides that from the W1 observation.
- Slack and SMS channels. A wait opened from Slack shows Slack's sign-in prompt. P4 tests it.
- The identity origin. The prototype page runs on the app's own origin.
- A production deploy of the prototype. The production callback base stays unexercised, as step 14 records.
- Hardening the prototype routes beyond the login session and the internal bearer check.

## Contract change requests

The README already holds the call id in "Process boundary", the `poppy_waits` table in "Tables", and the server-side wake in "Waits on the User". Two requests stay open, and each depends on a result.

1. **Only if W3 shows Eve settles the call itself.** The README's "Waits on the User" says the tool returns `needs_user` when the app user sends a message. If Eve fails the call without running the tool body again, the model reads Eve's sign-in-ended text (eve:connections/index.mdx:329) and no page URL. The contract would then say the next tool call for the same act returns `needs_user` with the URL. The W3 result settles it. A `p1.probe.return` line for the probe's own `needs_user` closes the request.
2. **Only if W4 passes through the sweep alone.** Add an internal route under `server/api/internal/poppy/` that expires overdue waits and wakes them, and a Vercel Schedule that calls it every minute. Without it, an unanswered wait holds the turn open, and an Eve session never expires while a turn is open (eve:agent-config.md:312-316 via 07:220-221). The W4 result settles it. D1 passing closes the request.
