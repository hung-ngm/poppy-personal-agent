# Personal Agent Template

Durable personal AI assistant built with Eve and Nuxt.

## Quick Reference

| Command | Description |
|---------|-------------|
| `pnpm install` | Install dependencies |
| `pnpm dev` | Generate Nuxt types, then start Nuxt + Eve |
| `pnpm build` | Production build |
| `pnpm lint` | ESLint (`pnpm lint:fix` to autofix) |
| `pnpm typecheck` | TypeScript check — app/server/shared, `agent/`, and `test/` |
| `pnpm test` | Vitest |
| `pnpm build:agent` | Build the Eve agent on its own |
| `pnpm auth:schema` | Regenerate the Better Auth Drizzle schema |
| `pnpm db:generate` | Regenerate the auth schema, then the Drizzle migration |
| `pnpm db:migrate` | Apply migrations |
| `pnpm poppy:keys` | Print a new Poppy root key and KEK |
| `pnpm poppy:mock` | Serve the Mock Company on `localhost:4010` |
| `pnpm poppy:prod-check` | Check the app in production |

## Structure

```
personal-agent-template/
├── agent/          # Eve agent (channels, tools, skills, connections)
├── app/            # Nuxt UI (pages, components, composables)
├── server/         # Nitro API, Drizzle schema, server utils
├── shared/         # Cross-layer types and helpers
└── docs/           # Architecture, environment, customization
```

## Documentation

- [Architecture](docs/ARCHITECTURE.md) — System design, request flows, internal API
- [Environment](docs/ENVIRONMENT.md) — Environment variables
- [Customization](docs/CUSTOMIZATION.md) — Rename agent, add tools, integrations
- [README](README.md) — Quick start and feature overview

## Landing work

Never commit to `main`. Work on a branch and open a pull request. Write its body with `/mattpocock-skills:pr`.

## Code comments

Write no comments in code. When code seems to need one, carry the reason in a name, a type, a constant, or a test, and put the history in the commit message. Before committing, delete every comment the change adds.

## Eve Framework

This project uses Eve with a Nuxt frontend (`eve/nuxt` module). Before writing agent code, read the relevant guide in `node_modules/eve/docs/` — start with `docs/README.md`, which maps each task to its page.

`nuxt typecheck` does not cover `agent/`, and `eve build` bundles without typechecking. `pnpm typecheck` runs both halves; keep it that way when adding agent code.

## Internal API Pattern

The Eve agent calls Nuxt over HTTP:

```
agent/lib/*-internal.ts  →  /api/internal/*  →  server/utils/*
```

Authenticated with `Authorization: Bearer <INTERNAL_API_SECRET>`. See [`server/utils/internal-api.ts`](server/utils/internal-api.ts).

## Memory

The caller's account identity — name, timezone, locale, bio — is injected into
the session instructions by [`agent/instructions.ts`](agent/instructions.ts),
read over the internal API. That is app data the Profile page owns, distinct
from the memory slot below, which holds what the agent chooses to remember.

Eve's `fileMemory()` provider, bound in [`agent/memory/profile.ts`](agent/memory/profile.ts)
and scoped per principal. Documents live in private Vercel Blob storage; the
agent maintains them with `profile__save_memory` and `profile__remove_memory`.

## Reference Repositories

`repos/` holds gitignored clones that are read-only references. Never import from them, run them, or edit them.

- `repos/personal-agent-protocol`: study the Poppy 1.0 spec, guides and `kit/` schemas here before writing protocol code.
- `repos/pda`: study this reference Personal Agent and its mock Company for working Poppy patterns and test cases.
- `repos/print-with-poppy`: study this live Poppy Company to see the server side of every flow.
- `repos/_research`: study these research notes for the reasoning behind the plan before changing a phase.

## Customization Checklist

- [`shared/agent.ts`](shared/agent.ts) — branding
- [`agent/instructions.ts`](agent/instructions.ts) — persona
- [`agent/channels/slack.ts`](agent/channels/slack.ts) — Slack Connect slug
- [`agent/agent.ts`](agent/agent.ts) — AI model

See [docs/CUSTOMIZATION.md](docs/CUSTOMIZATION.md) for details.
