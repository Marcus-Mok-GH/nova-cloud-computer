# Nova Cloud Computer

A full-stack, AI-agent-powered cloud computer. Nova gives each user a persistent personal workspace with an AI agent that can chat, run tasks, manage files, and spin up sandboxed execution environments.

> **Deployment note:** The production deployment is **Vercel** - live at [https://nova-cloud-computer.vercel.app](https://nova-cloud-computer.vercel.app). This repository is deployed via the Vercel project linked in `.vercel/`. Do **not** deploy this repo as a Zo service or any other hosting platform; Vercel is the single source of truth for production.

---

## Overview

Nova is a personal cloud computer platform. Users sign in, get a persistent workspace, and interact with an AI agent that operates on their files, runs scheduled automations, manages projects and tasks, and can execute work in isolated E2B sandboxes.

The stack is a single monorepo with a React client, an Express + tRPC server, a Neon-hosted Postgres database accessed through a shared `pg` connection pool and Drizzle ORM, and an AI-powered agent. A server-to-server AI gateway powers AI-agent inference, while E2B sandboxes handle autonomous task execution.

---

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│  Browser (React SPA, Vite)                                  │
│  /  /sign-in  /app  /app/files  /app/chats  /app/agents  /app/deployments │
└───────────────┬─────────────────────────────────────────────┘
                │  /api/trpc (tRPC, superjson) + Bearer auth
┌───────────────▼─────────────────────────────────────────────┐
│  Express server (server/app.ts → server/index.ts)           ││   • tRPC router (server/routers.ts)                          │
│     (auth, workspace, telegram, ai, agentVm, automations,    │
│      files, chats, agents, models, projects, tasks)          │
│  • Telegram webhook (/api/telegram/webhook/:token)           │
│  • Scheduled automation callback (/api/scheduled/automation)│
│  • Static SPA fallback                                      │
└───────┬──────────────────────────────┬──────────────────────┘
        │                              │
┌───────▼──────────┐          ┌────────▼─────────────────────┐
│  Neon Postgres    │          │  Agent / inference backends │
│  (Drizzle ORM)    │          │  • AI gateway (AI agent)    │
│  workspaces,      │          │  • E2B Sandbox (task exec)  │
│  chats, files,    │          │  • Server-only credentials    │
│  automations,     │          └────────────────────────────┘
│  projects, tasks   │
└───────────────────┘

        Workspace files:
        • Neon Postgres
```

- **Client** - React 19 SPA built with Vite, Tailwind CSS 4, Radix UI, tRPC + TanStack Query, wouter routing.
- **Server** - Express + tRPC (v11), session auth via Neon, scheduled automation callbacks, an inbound Telegram webhook that lets users message their Nova agent from Telegram, and an inbound AgentMail webhook that opens a new chat for a mail sent to the agent's inbox and answers it in the same email thread.
- **Database** - Neon Postgres via Drizzle ORM and a shared `node-postgres` pool; app traffic uses the pooled `DATABASE_URL`, while migrations use a direct session (`DATABASE_URL_UNPOOLED` is required when `DATABASE_URL` is pooled). Migration files are in `drizzle/neon/`.
- **Agent** - Conversational workspace work and automation planning run through the AI gateway.
- **Inference** - A server-to-server AI gateway provides AI-agent inference.
- **Agent VMs** - E2B Sandboxes for server-side agent execution; per-workspace persistent sandbox support with automatic pause/resume.

---

## Repository layout

```
.
├── api/                  # Vercel serverless entry (api/[...path].ts) - mounts the Express app
├── client/src/           # React SPA
│   ├── pages/            # Home, SignIn, Workspace, Files, Chats, Deployments, Skills, Settings
│   ├── components/       # DashboardLayout, NovaMark, ui/ (Radix + shadcn)
│   ├── contexts/         # ThemeContext
│   ├── hooks/            # useComposition, usePersistFn
│   └── lib/              # trpc client, neonAuth
├── server/               # Express + tRPC backend
│   ├── _core/            # env, context, sdk, llm, cookies, trpc, etc.
│   ├── app.ts            # Express app, route mounting
│   ├── index.ts          # HTTP server bootstrap + static SPA fallback
│   ├── routers.ts        # tRPC router (auth, workspace, telegram, ai, agentVm, automations, files, chats, models, projects, tasks, skills)
│   ├── db.ts             # Data-access layer
│   ├── telegram.ts       # Telegram bot helpers
│   ├── agentVm.ts        # E2B agent VM orchestration
│   ├── automations.ts    # Scheduled automation runner
│   ├── e2b.ts            # E2B SDK wrapper
│   ├── modelSecrets.ts   # Per-workspace model credentials
│   ├── aiGateway.ts       # Built-in AI gateway client
│   └── workspaceAgent.ts # Runs the agent against a workspace
├── shared/               # Shared types & constants (client + server)
├── drizzle/              # Drizzle schema + Neon migrations
├── docs/                 # Research & design notes (agent VMs, AI gateway)
├── dist/                 # Build output (server bundle + public SPA)
└── vercel.json           # Vercel build/routing config
```

---

## Tech stack

| Layer          | Technology                                                                      |
| -------------- | ------------------------------------------------------------------------------- |
| Frontend       | React 19, Vite 7, Tailwind CSS 4, Radix UI, wouter, TanStack Query, tRPC client |
| Backend        | Node/Express, tRPC v11, superjson                                               |
| Database       | Neon (Postgres), Drizzle ORM                                                    |
| Agent          | AI gateway (server-to-server)                                                   |
| Agent VMs      | E2B Sandbox SDK                                                                 |
| Deployment     | Vercel                                                                          |

---

## Data model

Core Drizzle tables (see `drizzle/schema.ts`):

- **workspaces** - one per user; holds model settings, persistent sandbox ID, Telegram settings.
- **users / sessions** - authentication.
- **chats / chat_messages** - conversations with the AI agent. A chat opened by inbound mail carries its email thread id (`emailThreadId`, unique per agent), which is what keeps one email conversation in one chat even when two of its messages arrive together.
- **agent_profiles / chat_agents / agent_approvals / agent_emails** - personal agents with an identity (a real AgentMail inbox when `AGENTMAIL_API_KEY` is set), a spending wallet, team chats, and approval-gated actions (purchases, outbound email). Inbound mail is stored with its AgentMail thread id and the chat that answered it, so one email conversation is one chat.
- **folders / files** - the user's workspace file tree.
- **automations / automation_runs** - scheduled tasks.
- **projects / tasks** - project & task management.
- **workspace_skills** - per-user agent skills in the Agent Skills format (name, description, instructions); the agent sees each skill's name and description in its prompt and loads one skill's instructions on demand.
- **model_provider / model_secrets** - per-workspace LLM configuration.

---

## Environment variables

Key configuration (see `server/_core/env.ts`). Set these as Vercel Production variables:

| Variable                     | Purpose                                                                         |
| ---------------------------- | ------------------------------------------------------------------------------- |
| `DATABASE_URL`               | Pooled Neon Postgres connection string for application traffic                  |
| `DATABASE_URL_UNPOOLED`      | Direct Neon connection string for migrations; required when `DATABASE_URL` is pooled            |
| `NOVA_DB_POOL_MAX`            | Optional maximum pooled connections per server instance (defaults to `5`)       |
| `NOVA_DB_CONNECT_TIMEOUT_MS`  | Optional connection timeout (defaults to `10000`)                               |
| `NOVA_DB_IDLE_TIMEOUT_MS`     | Optional idle connection timeout (defaults to `30000`)                          |
| `NOVA_DB_STATEMENT_TIMEOUT_MS` | Optional query timeout (defaults to `30000`)                                  |
| `BACKUP_DATABASE_URL`        | Optional backup Postgres connection string; its `_UNPOOLED` twin is required for DDL when the application URL is pooled. Transient primary failures fail over to it until the primary recovers (see `docs/database-failover.md`) |
| `BACKUP2_DATABASE_URL` … `BACKUP20_DATABASE_URL` | Optional further standbys (each requiring an `_UNPOOLED` direct-URL twin when its application URL is pooled); every configured one appends a hop to the failover chain and receives runtime schema/data sync |
| `NEON_AUTH_BACKUP_BASE_URL`, `NEON_AUTH_BACKUP2_BASE_URL` … `NEON_AUTH_BACKUP20_BASE_URL` | Each standby's own Neon Auth endpoint, in failover order |
| `NOVA_DB_FAILOVER_COOLDOWN_MS` | Optional time traffic stays on the backup before the primary is retried (defaults to `60000`) |
| `E2B_API_KEY`                | Server-only E2B Sandbox API key; never expose it to the browser                 |
| `E2B_MAX_SANDBOX_CREATIONS`  | Optional server-only no-card safety cap for sandbox creations; defaults to `50` |
| `POLLINATIONS_API_KEY`       | Server-only Pollinations key powering the built-in AI gateway (also used by transcription, speech, and the free-usage coder) |
| `APINEX_API_KEY`             | Server-only APInex key (`sk-apx…`) for the Plus/Pro Gemini 4 Hydrogen slot, served from APInex's free category as `free/gemini-4-hydrogen` |
| `BYNARA_API_KEY_1`         | Server-only NaraRouter key (`sk-nry-…`) for the GLM 5.3 Flash (Plus) and Subq Savant 1.5 (Pro) slots, served from NaraRouter's free daily tokens as `glm-5.3-flash-free` and `subq-savant-1.5` |
| `LLMFLUX_API_KEY`            | Server-only LLMFlux key for the Claude Sonnet 5.6 (Pro) and Claude Opus 5.5 (Pro) slots, served from LLMFlux as `claude-sonnet-5-6` and `claude-opus-5-5` (both must be enabled on the LLMFlux account) |
| `POLLINATIONS_GATEWAY_URL`   | Optional HTTPS override for the Pollinations base URL (defaults to `https://gen.pollinations.ai/v1`) |
| `POLLINATIONS_MAX_REQUESTS_PER_WORKSPACE` | Optional per-workspace gateway request cap; unset means no cap        |
| `POLLINATIONS_FALLBACK_MODEL` | Optional override for the built-in gateway fallback model (defaults to `gpt-oss-20b`); set to `none`/`disabled` to disable |
| `NOVA_SUPPORT_BOT_DAILY_LIMIT` | Optional per-instance daily cap for the public Q&A assistant on the landing and docs pages; defaults to `500` |
| `OAUTH_SERVER_URL`           | Neon auth / OAuth server URL                                                    |
| `WHOP_API_KEY`               | Server-only Whop company API key (`whop_...`); enables Pro subscription and priority checkout |
| `WHOP_PLAN_ID`               | Whop plan/variant id Pro checkout is pinned to; unset disables self-serve upgrades |
| `WHOP_PRIORITY_PLAN_ID`      | Whop one-time plan/variant id for S$4.99 priority checkout (`plan_…`); unset disables priority purchases |
| _(usage tiers)_              | No extra env var. Plus (1.5x usage) and Pro (2x usage) reuse `WHOP_PLUS_PLAN_ID`/`WHOP_PLAN_ID`; derived prices from `server/credits.ts` apply only to inline checkout when these are unset. Pinned plans charge their configured Whop price, so keep the pinned plan amount in sync with the ladder (S$9.98 for Pro). |
| `WHOP_WEBHOOK_SECRET`        | Whop webhook signing secret (`ws_...`); required to verify payment and membership webhooks |
| `WHOP_PORTAL_URL`            | Optional Whop customer portal URL surfaced in billing settings                  |
| `NOVA_WEB_APP_URL`           | Public app URL used as checkout success/cancel target; defaults to `https://novacloud.computer` |
| `NEON_AUTH_BASE_URL`         | Neon auth base URL                                                              |
| `DEFAULT_TELEGRAM_BOT_TOKEN` | Default Telegram bot token for inbound webhooks                                 |
| `POSTGRES_PASSWORD`          | Postgres password                                                               |

Remote database TLS certificates are verified, including when a connection URL
uses `sslmode=require`; only `sslmode=disable` turns TLS off.

The built-in gateway serves Pollinations' `openai/gpt-6-luna` with
`gpt-oss-20b` (the keyless anonymous lane) as the fallback for transient failures. See
[`docs/ai-gateway-contract.md`](docs/ai-gateway-contract.md) for the transport
details.

The database layer can fail over to a chain of up to 20 backup Postgres
projects when the primary becomes unreachable. Set a pooled `BACKUP*_DATABASE_URL`
and its direct `_UNPOOLED` twin for each hop you want included when the
application URL is pooled. A direct application URL needs no twin.
Runtime chain sync propagates row changes, while the automatic migrator applies
schema changes to every configured, reachable URL and retries unavailable hops.
Do not add logical replication alongside chain sync; the two can double-apply
writes. See [`docs/database-failover.md`](docs/database-failover.md) for
configuration and limits.

---

## Development

```bash
# Install dependencies
pnpm install

# Run the dev server (tsx watch)
pnpm dev

# Type-check
pnpm check

# Run tests (Vitest)
pnpm test

# Build (Vite SPA + esbuild server bundles)
pnpm build

# Start the production build locally
pnpm start

# Generate + apply DB migrations
pnpm db:push
```

---

## Deployment (Vercel)

The repo is linked to the Vercel project `nova-cloud-computer` (see `.vercel/repo.json`). Production is deployed from the `main` branch.

- Build command: `pnpm exec tsx server/migrate-deploy.ts && pnpm run build` (probes the database first: applies pending migrations when it answers, and when it does not — quota exhausted, outage — logs the reason and deploys anyway, since the runtime bootstrap retries pending migrations on the first database-backed request; skips cleanly when no database URL is present, e.g. CI. `pnpm run db:migrate:deploy` stays strict for manual runs)
- The standalone server also migrates at boot (`pnpm start`), so a self-hosted run creates any missing tables automatically
- Output directory: `dist/public`
- Serverless entry: `api/[...path].ts` (mounts the Express app)
- Routing: `/api/*` → `api/[...path].ts`, everything else → SPA `index.html`

Deploy with:

```bash
vercel --prod
```

> **Important:** Keep Vercel as the only production host. Do not create a Zo service or other deployment for this repo.
fix
