# Environment Variables

> Back to [README](../README.md) | See also: [Architecture](./ARCHITECTURE.md), [Customization](./CUSTOMIZATION.md)

Copy the example file and fill in the values:

```bash
cp .env.example .env
```

## Quick start (minimum required)

| Variable | How to get it |
|----------|---------------|
| `BETTER_AUTH_SECRET` | Run `openssl rand -base64 32` |
| `BETTER_AUTH_URL` | `http://localhost:3000` locally, or your production URL |
| `INTERNAL_API_SECRET` | Run `openssl rand -base64 32` (must match on web + eve services) |

On Vercel, set them on **both** the `web` and `eve` services — and add a database (see below).

## Database

### `DATABASE_URL` (required everywhere)

NuxtHub is pinned to PostgreSQL with the `postgres-js` driver, so a database is
required in development too — there is no local file fallback. Without it every
command that loads Nuxt stops with:

```
postgres-js driver requires DATABASE_URL, POSTGRES_URL, or POSTGRESQL_URL
environment variable when applyMigrationsDuringBuild is enabled
```

Provision [Neon from the Vercel Marketplace](https://vercel.com/marketplace/neon) — the
Deploy button in the README includes it — or add it to an existing project:

```bash
vercel integration add neon
```

The integration sets `DATABASE_URL` on Production and Preview. Add it to
**Development** as well (a separate Neon branch keeps local work off the
deployed data), then pull it locally:

```bash
vercel env pull
```

Migrations in [`server/db/migrations/postgresql/`](../server/db/migrations/postgresql/)
are applied at build time, and on `pnpm dev`. To apply them by hand:

```bash
pnpm db:migrate
```

The driver is pinned in [`nuxt.config.ts`](../nuxt.config.ts) rather than
auto-detected. Left to itself, NuxtHub falls back to `pglite` when no URL is
set, and pglite's WebAssembly payload does not survive the bundling eve does to
run the agent — the failure surfaces much later as a missing `pglite.data`.

### `NUXT_PUBLIC_SITE_URL` (optional)

Canonical URL for SEO — used for Open Graph images, Twitter cards, and canonical links. Set to your production URL (e.g. `https://your-app.vercel.app`). Falls back to the request origin when unset.

## Authentication

### `BETTER_AUTH_SECRET` (required)

Random secret used by [Better Auth](https://www.better-auth.com/docs/installation#set-environment-variables) to sign sessions and tokens.

```bash
openssl rand -base64 32
```

### `BETTER_AUTH_URL` (required)

Public URL of the Nuxt app. Used for auth callbacks and as the base URL for agent → Nuxt internal API calls.

| Environment | Value |
|-------------|-------|
| Local | `http://localhost:3000` |
| Production | `https://your-domain.vercel.app` |

## Internal API

### `INTERNAL_API_SECRET` (required)

Shared bearer token between the Eve agent service and the Nuxt internal API (`/api/internal/*`).

Used for:

- Caller identity for the agent's session instructions
- Slack account linking
- Phone linking lookup

**Must be identical** on both Vercel services (`web` and `eve`). If missing or mismatched, Slack and phone linking will fail silently or return 401.

## Vercel Blob (memory)

Eve's `fileMemory()` provider stores one private Blob document per user at
`eve/memory/file/<scope>/MEMORY.md`. Attach a Blob store to the project and
`BLOB_READ_WRITE_TOKEN` is provided automatically; without one the agent fails
on its first memory recall.

## Persistent workspace (optional)

| Variable | Default | Purpose |
|----------|---------|---------|
| `AGENT_DRIVE_ENABLED` | unset | Set to `1` to mount a per-user Vercel Sandbox Drive at `/data`. Must be set for the build and at runtime. |
| `AGENT_DRIVE_REGION` | `iad1` | Region for the Drives and the sandboxes that mount them. Cannot change once Drives exist. |

See [Customization](./CUSTOMIZATION.md#7-persistent-workspace-optional) for
what it does and its limits.

## AI provider

This template does not define AI keys in `.env.example`. The default model is set in [`agent/agent.ts`](../agent/agent.ts):

```typescript
model: "anthropic/claude-sonnet-5"
```

On Vercel, Eve handles provider configuration through the platform. For local development, follow [Eve docs](https://eve.dev) for your chosen provider.

## Vercel Connect (optional)

Integrations use [Vercel Connect](https://vercel.com/docs/connect) — no extra env vars in this repo for Linear or GitHub OAuth, but you must:

1. Create Connect resources (GitHub, Linear MCP, Slack) in your Vercel team
2. Update connector UIDs in [`shared/connect.ts`](../shared/connect.ts) (GitHub) or [`agent/channels/slack.ts`](../agent/channels/slack.ts) (Slack, default: `slack/personal-agent-template`)
3. Connect clients in **Settings → Integrations** in the app

See [Customization](./CUSTOMIZATION.md#integrations) for setup steps.

## GitHub (optional)

GitHub tools use per-user OAuth via Vercel Connect. Connect in **Settings → Integrations**, and the tools are available from the next message — the extension resolves them before every model call, so no new chat is needed.

## Poppy (optional)

Poppy makes the deployment a Personal Agent that Companies can identify. It is on only when all four `POPPY_*` variables below are set and valid. When it is off, `/poppy/agent.json` and `/poppy/jwks.json` answer 404 and the rest of the app is unchanged. An invalid value turns Poppy off and logs one line, `[poppy] off: <VARIABLE> <reason>`, that never contains the value. Only `server/utils/poppy/` reads these variables. Nothing under `agent/` reads them.

| Variable | Value | Set in | Read by |
|---|---|---|---|
| `POPPY_IDENTITY_ORIGIN` | The identity origin, such as `https://agent.example.com`. No trailing slash. Must equal the origin of `BETTER_AUTH_URL`. | Production, local | Nuxt |
| `POPPY_ROOT_KEY` | The ES256 root keys as a JWK Set, `{"keys":[...]}`. The first key signs. Every key is published. Add with `--sensitive`. | Production, local | Nuxt |
| `POPPY_KEK` | 32 random bytes, standard base64. Encrypts stored keys and tokens. Add with `--sensitive`. | Production, local | Nuxt |
| `POPPY_COMPANY_ALLOWLIST` | Comma-separated Company domains, matched exactly. A domain that redirects needs both names, such as `cliffside-retail.com,www.cliffside-retail.com`. | Production, local | Nuxt |
| `POPPY_LIVE_SMOKE` | `1` lets the live smoke script run. Its default mode contacts Cliffside Retail; its `sign-in` mode talks only to the deployed app. | Your shell only | scripts |

**Generate.** Pipe each secret straight into Vercel, so it never shows on screen. `vercel env add` reads the value from stdin. The script prints the key's `kid` to stderr. Record it, because it is public and the production check compares it.

```bash
pnpm -s poppy:keys --root-key | vercel env add POPPY_ROOT_KEY --environment production --sensitive
pnpm -s poppy:keys --kek | vercel env add POPPY_KEK --environment production --sensitive
```

Keep `POPPY_KEK` in your own secret store as well. Losing it makes every stored key and token unreadable.

**Production.** Set `POPPY_IDENTITY_ORIGIN` once. `https://<identity origin>/poppy/agent.json` becomes the `client_id`, and Companies tie every sign-in to it. Changing it makes a new Personal Agent, and every User signs in again at every Company. Only the identity origin answers the Poppy routes. The deployment's own `*.vercel.app` hosts answer 404.

**Preview.** Do not set the Poppy variables for Preview. Preview and local builds talk to the Mock Company only.

**Rotate the root key.** Add the new key as the second entry of the set and deploy. Wait one hour, the time Companies may cache the key set, then move the new key first. Remove the old key once the longest delegation it signed has expired, at most 24 hours later.

**Local development.** A local key is never the production key. Plain `http://` and a loopback allowlist entry are accepted only off Vercel.

```bash
pnpm -s poppy:keys >> .env
```

Then add these lines, with `BETTER_AUTH_URL=http://localhost:3000`. `localhost:4010` is where `pnpm poppy:mock` serves the Mock Company from P3 on.

```bash
POPPY_IDENTITY_ORIGIN=http://localhost:3000
POPPY_COMPANY_ALLOWLIST=localhost:4010
```

## Local-only files

These paths are gitignored and should never be committed:

| Path | Purpose |
|------|---------|
| `.env` | Local secrets |
| `.data/` | NuxtHub local state |
| `.eve/` | Eve dev cache |
| `.vercel/` | Vercel CLI link metadata |

Reset the database — destructive, it drops every table:

```bash
psql "$DATABASE_URL" -c 'drop schema public cascade; create schema public;'
pnpm db:migrate
```

Pointing `DATABASE_URL` at a fresh Neon branch does the same without dropping
anything.
