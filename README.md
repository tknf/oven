# oven

A full-stack framework for server-rendered apps, built directly on Hono: it gives your app a place for everything and a way to do it. npm: `@tknf/oven`.

oven delivers a convention-driven development experience on the Hono + Hono/JSX (SSR) + Turbo/Stimulus stack. It is runtime- and backend-agnostic: platform-specific implementations (such as the Node and Cloudflare Workers adapters) are isolated behind subpath exports. Only patterns that were grown and proven inside a production app are extracted here.

## 30-second example

```ts check
// src/domains/books/routes.ts
import { Hono } from "hono";

export const booksRoutes = new Hono()
	.get("/", (c) => c.text("books-index"))
	.get("/:id", (c) => c.json({ id: c.req.param("id") }));
```

```ts
// src/main.ts
import { Hono } from "hono";
import { booksRoutes } from "./domains/books/routes.js";

const app = new Hono().route("/books", booksRoutes);
export type AppType = typeof app;
export default app;
```

Routes are plain Hono apps written as method chains, so Hono's `hc` client and `testClient` stay fully typed. Each feature lives in its own domain directory (`src/domains/books/`) beside its schema, model, form, policy, and views.

## Installation

```sh
pnpm add @tknf/oven hono drizzle-orm
```

Peer dependencies: `hono` (`^4.12.27 || ^5.0.0`) and `drizzle-orm@^0.45.2` are required. Add `@libsql/client@^0.17.4` for SQLite (Turso/libSQL) and `@cloudflare/workers-types@^5.0.0` if you deploy to Cloudflare Workers. This package is ESM-only. See [`docs/getting-started.md`](docs/getting-started.md) for a full walkthrough.

## Documentation

- [Getting started](docs/getting-started.md) — installation, the domain-based project layout, and your first route.
- [Concepts](docs/concepts.md) — why routes are plain Hono chains while Model, Session, Storage, and the rest share one class-based idiom.
- [Documentation index](docs/README.md) — a guide per subpath export: routing, view, models, forms, sessions, auth, security, storage/kv/cache, jobs, realtime, mailer, i18n, admin, pagination, audit, database, datasource, logging, helpers, support, vite, deployment, and testing.

## Documentation and agent skill in the package

The npm package includes `docs/`, the agent skill under `skills/oven/`, and an
[`llms.txt`](llms.txt) index, so `node_modules/@tknf/oven/` always holds the
guides for the installed version. Point an agent at
`node_modules/@tknf/oven/llms.txt` rather than the GitHub `main` branch, which
can describe a newer release.

The [skill](skills/oven/SKILL.md) covers the class idiom, the `register`/`use`
wiring convention, the subpath API map, and security defaults. It uses the
`SKILL.md` format, so several agents can load it:

- **Claude Code**: copy it into the project with
  `cp -R node_modules/@tknf/oven/skills/oven .claude/skills/oven`.
- **Codex**: copy it to `.agents/skills/oven/` the same way, or install it
  with the built-in skill installer:

  ```text
  $skill-installer Install the oven skill from https://github.com/tknf/oven/tree/main/skills/oven
  ```

Copy the skill again after upgrading `@tknf/oven` so it matches the new version.

## Supported runtimes

oven targets Web-standard `Request`/`Response` and runs anywhere Hono does, including Node.js (22.12 or later; CI tests Node 22 and 24) and Cloudflare Workers. Platform-specific glue lives behind subpath exports so the core stays backend-agnostic:

- `@tknf/oven/node` — Node.js adapter.
- `@tknf/oven/cloudflare` — Cloudflare Workers adapter (KV/R2-backed implementations of the abstract `KeyValueStore` / `Storage` interfaces).

## Design principles

1. **Build on Hono, unmodified** — routing, middleware, rendering, and the request/response model are Hono's own, and oven uses Hono's built-ins (jsx-renderer, cookie helpers, languageDetector, etc.) wherever they do the job. On top of them, oven provides what a web app needs beyond routing: sessions, authentication, forms, models, jobs, mail, realtime delivery, and an admin panel. The one intentional replacement is CSRF (Origin checking → token-based).
2. **Classes for behavior, plain Hono for routes** — SessionStorage / Storage / Mailer / Model and the wiring layer (`ContextAccessor` and friends) share the vocabulary of an abstract base class plus inheritance; routes stay plain Hono method chains so their types reach `hc` and `testClient`.
3. **Backend-agnostic** — the core depends only on abstractions such as `KeyValueStore` and `Storage`. Cloudflare KV / R2 are just one adapter.
4. **No magic** — no file-based routing, no lifecycle hooks, no auto-discovery or app registry. Explicit declaration only.

## What it provides

- **Project layout and generator** — the domain-based layout (`src/domains/<name>/`), `oven new` for a runnable project, and `oven generate` scaffolding.
- **Routing and views** — `ContextAccessor` DI (`register`/`use`), `NamedRoutes`, `ErrorPages`, health checks, `View` multi-format responses, layouts, and fragment caching.
- **Data** — `Model` (a thin base over Drizzle for SQLite, PostgreSQL, and MySQL), `DatabaseAccessor`, `Datasource`/`RestDatasource`, pagination, and an append-only audit log.
- **Forms** — Standard Schema validation, `FormView`, and upload validation.
- **Sessions and authentication** — server-side sessions with flash, `Guard`, `Policy`, password hashing, remember tokens, password reset, passwordless login, email verification, TOTP, and OAuth 2.0 / OIDC login flows.
- **Security** — token-based `Csrf`, `SecureHeaders`, `TrustedHost`, `RateLimiter`, `Encrypter`, `UrlSigner`, `WebhookVerifier`, `IdempotencyKeys`, and `MaintenanceMode`.
- **Storage and caching** — `Storage` (R2/S3/GCS/filesystem adapters with presigning), `KeyValueStore`, `Cache`, and `FeatureFlags`.
- **Background work and realtime** — `Job`, `JobQueue`, database job workers, `Schedule`, and `Broadcaster` with SSE and WebSocket delivery.
- **Mail and i18n** — `Mailer` with templates, previews, and queued delivery; `Translator` catalogs.
- **Admin panel** — `AdminPanel` CRUD, jobs, settings, and audit sections, plus operator accounts with stored permission sets.
- **Utilities and testing** — logging with redaction, CSV and formatting helpers, Vite asset resolution, and a test harness (`@tknf/oven/test`).

See the [documentation index](docs/README.md) for a guide per subpath export.

## Development

Codex contributors should start with [`AGENTS.md`](AGENTS.md). Project agents live
under [`.codex/agents/`](.codex/agents/), and reusable development workflows live
under [`.agents/skills/`](.agents/skills/).

```sh
vp install
vp check          # lint + format
vp run typecheck
vp test           # two projects: node (L1/L2) + workerd (L3)
```

## Security notes

- The `secure` attribute on the session cookie and remember token is **not** set by default (an intentional choice that keeps local HTTP development frictionless). **In production you must set `secure: true` explicitly via the cookie options.**
- The `secrets` you pass to `CookieSessionStorage`, `UrlSigner`, `Encrypter`, etc. must be high-entropy random values of ~32 bytes (do not reuse a human-chosen passphrase).
- The two points above are not enforced at runtime (nothing is thrown); oven only emits a `console.warn` so you can catch a misconfiguration (when a `secret` is short, or when `secure` is unset in a production-like environment or a cookie without `Secure` is set on an HTTPS request). The default behavior itself is unchanged; a future major release will require the `secure` option.
- This package is ESM-only: it ships ES modules and its `exports` declares only the `default` condition. Use it from an ESM project.

## Status

- Published on npm as [`@tknf/oven`](https://www.npmjs.com/package/@tknf/oven), currently on the `4.x` line. See [`CHANGELOG.md`](CHANGELOG.md) for release history.
- oven ships as one package; features are split by subpath export, not by separate packages.
- Removals and default changes are announced first: a minor release deprecates the old behavior (with a warning where practical), and the next major release removes or changes it. See [`SECURITY.md`](SECURITY.md) for which versions receive security fixes.

## License

MIT
