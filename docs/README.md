# oven documentation

Guides for [`@tknf/oven`](../README.md) — a full-stack framework for
server-rendered apps, built directly on Hono. Every guide is example-first and maps to a public
subpath export (`@tknf/oven/<name>`).

## Start here

- [Getting started](./getting-started.md) — install oven and write your
  first route module and layout; follow the
  [application structure](./getting-started.md#application-structure) and feature-selection conventions,
  and check the [Hono 5 upgrade notes](./getting-started.md#upgrading-to-hono-5).
- [Concepts](./concepts.md) — the design principles, the request lifecycle,
  dependency injection, and the full subpath export map.

## Core layers

- [Routing](./routing.md) — typed route modules on plain Hono, `ContextAccessor`,
  `NamedRoutes`, `ErrorPages`, health checks (`@tknf/oven/routing`).
- [View](./view.md) — `View` multi-format responses, snippets for
  htmx/Turbo, `ViewHelpers`, fragment caching (`@tknf/oven/view`).
- [Models](./models.md) — the thin Drizzle base (`SQLiteModel`/`PgModel`/
  `MySqlModel`): CRUD, cursor pagination, optimistic locking
  (`@tknf/oven/model`).
- [Forms](./forms.md) — Standard Schema validation, `FormView`, upload
  validation (`@tknf/oven/form`).
- [Sessions](./sessions.md) — `Session` (server-side + flash) and the
  storage adapters (`@tknf/oven/session`).
- [Authentication](./auth.md) — `Guard`, `Policy`, password hashing, tokens,
  OAuth (`@tknf/oven/auth`).
- [Security](./security.md) — `Csrf`, `SecureHeaders`, `RateLimiter`,
  `TrustedHost`, `Encrypter`, `UrlSigner`, `MaintenanceMode`
  (`@tknf/oven/security`).

## Data & infrastructure

- [Storage, Key-Value, and Cache](./storage-kv.md) — `Storage`,
  `KeyValueStore`, `Cache`, `FeatureFlags`, presigning
  (`@tknf/oven/storage`, `@tknf/oven/kv`, `@tknf/oven/cache`).
- [Jobs](./jobs.md) — `Job`, `JobQueue`, `JobRegistry`, workers, `Schedule`
  (`@tknf/oven/jobs`).
- [Realtime](./realtime.md) — `Broadcaster`, SSE, WebSocket, channel
  authorization (`@tknf/oven/realtime`).
- [Mailer](./mailer.md) — `Mailer`, templates, preview, queued delivery
  (`@tknf/oven/mailer`).
- [Pagination](./pagination.md) — query parsing, opaque cursors,
  `PaginationView`, `OffsetPaginationView` (`@tknf/oven/pagination`).
- [Audit log](./audit.md) — append-only audit recording
  (`@tknf/oven/audit`).
- [Database](./database.md) — `DatabaseAccessor` for wiring a Drizzle
  connection into the context (`@tknf/oven/database`).
- [Datasource](./datasource.md) — `Datasource`/`RestDatasource`, a thin
  `fetch` base for external HTTP/REST sources with Standard Schema response
  validation (`@tknf/oven/datasource`).
- [Logging](./logging.md) — `Logger`, `ConsoleLogger`, `NullLogger`,
  redaction (`@tknf/oven/logging`).

## Features & utilities

- [Internationalization](./i18n.md) — `Translator`, catalogs,
  `languageDetector` wiring (`@tknf/oven/i18n`).
- [Admin panel](./admin.md) — `AdminPanel`, `AdminResource`, CRUD/jobs/
  settings/audit sections (`@tknf/oven/admin`).
- [Admin accounts](./admin-accounts.md) — operator accounts, password
  login, and stored permission sets for the admin panel
  (`@tknf/oven/admin`).
- [Helpers](./helpers.md) — CSV, currency/date-time/duration formatting,
  DOM ids (`@tknf/oven/helpers`).
- [Support](./support.md) — id generators, signed cookies, base64url,
  env validation, constant-time compare (`@tknf/oven/support`).
- [Vite assets](./vite.md) — `ViteAssets`, manifest resolution
  (`@tknf/oven/vite`).
- [CLI](./cli.md) — the `oven new` project generator and the
  `oven generate`/`oven g` scaffolding bin (not a subpath export — it ships as
  `@tknf/oven`'s `bin`).

## Deploying & testing

- [Deployment](./deployment.md) — Node and Cloudflare Workers adapters:
  KV/R2/Queues/Scheduled, filesystem stores, asset serving
  (`@tknf/oven/node`, `@tknf/oven/cloudflare`).
- [Testing](./testing.md) — the test harness: `createTestDb`,
  `defineFactory`, `actingAs`, `TestJobQueue`/`TestMailer`, `stubBinding`
  (`@tknf/oven/test`).
