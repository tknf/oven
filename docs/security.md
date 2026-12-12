# Security

## What / Why

`@tknf/oven/security` bundles a set of independent, composable hardening
primitives — there's no single "security middleware", each class covers one
concern and is wired in individually:

- **`Csrf`** — token-based CSRF protection. It deliberately replaces Hono's
  built-in `csrf` middleware (which validates `Origin`/`Sec-Fetch-Site`):
  some browser/proxy setups don't send an `Origin` header reliably, which
  makes origin-only checks prone to false positives. `Csrf` instead binds a
  per-session secret and verifies a submitted token against it, with
  BREACH-resistant one-time-pad masking on every issuance.
- **`SecureHeaders`** — a thin preset over `hono/secure-headers` (no header
  logic of its own), strengthening only `xFrameOptions` to `"DENY"`. It does
  not set a `Content-Security-Policy` — see the Gotchas note below.
- **`RateLimiter` & `rateLimit`** — fixed-window rate limiting backed by a
  `KeyValueStore` (`@tknf/oven/kv`), plus the `rateLimit` Hono middleware and
  `normalizeRateLimitKey` helper for bounded, collision-resistant composite
  keys. `InMemoryKeyValueStore` and the Drizzle database KV stores
  (`{SQLite,Pg,MySql}DatabaseKeyValueStore`) implement
  `AtomicFixedWindowCounter` for atomic increments; `RateLimiter#isLimited`
  probes without mutating state for failure-only verification flows.
- **`TrustedHost`** — fail-closed `Host` header validation against an allow
  list, guarding against Host header spoofing behind misconfigured
  proxies. This is **not** an IP allow/deny list — see below.
- **`Encrypter`** — reversible AES-256-GCM encryption for values you need
  to recover later (e.g. a stored third-party API key). Never use this for
  passwords — see [Auth](./auth.md) for password hashing.
- **`UrlSigner`** — HMAC-signed, optionally time-limited URLs. A signed URL
  stays valid until it expires, however many times it is used; for password
  reset or login links use `PasswordReset`/`PasswordlessLogin` (see
  [Auth](./auth.md)).
- **`WebhookVerifier`** — verifies incoming webhook requests using HMAC-SHA256
  signatures over `<timestamp>.<rawBody>` across rotating `secrets`, checks
  `toleranceSeconds`, and optionally rejects replays via a `KeyValueStore`.
- **`MaintenanceMode`** — a `KeyValueStore`-backed toggle that serves a 503
  response to every path except the `allowPaths` prefixes (default `["/up"]`;
  a plain string prefix, so `/up` also matches `/upload`).
- **`IdempotencyKeys`** — middleware that caches cacheable responses
  (`2xx`, `3xx`, and `4xx` excluding `401`, `403`, `404`, `408`, and `429`) for
  mutating requests (`POST`/`PUT`/`PATCH`/`DELETE`) keyed by `(scope, method,
  path, Idempotency-Key)` and `(queryString, bodyHash)`, returning `422` on
  query/payload mismatches and `409 Conflict` when a matching request is in flight.

## Minimal example

```ts
// src/lib/security.ts
import { Csrf } from "@tknf/oven/security";
import type { AppEnv } from "../env.js";
import { sessionAccessor } from "./session.js";

export const csrf = new Csrf<AppEnv>({ session: sessionAccessor.use });
```

```ts
// src/main.ts
import { Hono } from "hono";
import { SecureHeaders, TrustedHost } from "@tknf/oven/security";
import type { AppEnv } from "./env.js";
import { formsRoutes } from "./domains/forms/routes.js";
import { csrf } from "./lib/security.js";
import { sessionAccessor } from "./lib/session.js";

const app = new Hono<AppEnv>()
  .use(new TrustedHost(["example.com", ".example.com"]).verify)
  .use(new SecureHeaders().register)
  .use(sessionAccessor.register)
  .use(csrf.verify)
  .route("/", formsRoutes);

export default app;
```

```ts
// src/domains/forms/routes.ts
import { Hono } from "hono";
import { csrfMetaTag } from "@tknf/oven/security";
import type { AppEnv } from "../../env.js";
import { csrf } from "../../lib/security.js";

export const formsRoutes = new Hono<AppEnv>()
  .get("/form", (c) => c.html(csrfMetaTag(csrf.csrfToken(c))))
  .post("/action", (c) => c.text("done"));
```

`Csrf` must run downstream of a `SessionAccessor` (it stores its per-session
secret in the `Session` — see [Sessions](./sessions.md)); running
`csrf.verify` before `sessionAccessor.register` throws on the first
POST/PUT/PATCH/DELETE with the session key's name embedded, the same as any other unregistered `ContextAccessor`.
By default, form token extraction accepts bodies up to 64 KiB (65,536 bytes).
Larger forms receive `403 Invalid CSRF token`; header tokens do not read the body.

## Common tasks

**Injecting the CSRF token into a form / layout, and reading it back on
submit:**

```ts
import { csrfMetaTag, CSRF_FORM_FIELD_NAME } from "@tknf/oven/security";

export const booksRoutes = new Hono<AppEnv>().get("/new", (c) => {
  const token = csrf.csrfToken(c);
  return c.html(`
    ${csrfMetaTag(token)}
    <form method="post" action="/books">
      <input type="hidden" name="${CSRF_FORM_FIELD_NAME}" value="${token}" />
      <!-- ... -->
    </form>
  `);
});
```

Non-form requests (e.g. `fetch`) should send the token via the
`X-CSRF-Token` header instead; `Csrf.verify` checks the header first and
only falls back to the form body when the content type indicates a form
submission.

**Rotating the CSRF secret on login or privilege changes:**

```ts
app.post("/login", async (c) => {
  // ... authenticate user
  sessionAccessor.use(c).regenerate();
  csrf.rotate(c); // invalidates any pre-login CSRF token/secret
  return c.redirect("/dashboard", 303);
});
```

`Csrf#rotate(c)` replaces the stored secret in the session so a pre-login
token (including one fixated via subdomain cookie tossing) cannot be used after
authentication. Pair with a `__Host-` session cookie name in production.

**Allowing larger HTML forms:**

```ts
const csrf = new Csrf<AppEnv>({
  session: sessionAccessor.use,
  maxFormBodyBytes: 256 * 1024,
});
```

`maxFormBodyBytes` must be a positive safe integer in bytes. The cap covers
the entire encoded form, including multipart boundaries and files, regardless
of `Content-Length`. A token placed first does not exempt the rest of the
body. Oversized, malformed, or unreadable forms fail with the usual 403.
For large file uploads, send `X-CSRF-Token` or raise the cap to the accepted
form size. A non-empty header takes precedence even when its token is invalid.
Successful form verification preserves the body for downstream Hono parsing.

**Exempting a legitimate cross-site POST** (e.g. an OAuth provider's
callback), instead of disabling CSRF protection wholesale:

```ts
const csrf = new Csrf<AppEnv>({
  session: sessionAccessor.use,
  exceptions: [{ origin: "https://provider.example", path: "/auth/callback" }],
});
```

**Reading the client IP address with `clientIp`:**

A forwarding header is only trustworthy when a proxy in front of the app
overwrites it; on a server clients reach directly, any client can send
`CF-Connecting-IP` or `X-Forwarded-For` and pick its own rate-limit key.
`clientIp(c, source)` makes the trusted source explicit and returns
`undefined` when it carries no address:

```ts
import { clientIp } from "@tknf/oven/security";
import type { ClientIpSource } from "@tknf/oven/security";

// Cloudflare Workers, or an origin that only accepts Cloudflare's IP ranges.
const ipSource: ClientIpSource = { source: "cloudflare" };
// Behind one reverse proxy that appends to X-Forwarded-For:
//   { source: "x-forwarded-for", trustedProxies: 1 }
// Node server reached directly (getConnInfo from @hono/node-server/conninfo):
//   { source: "connection", getConnInfo }

const ip = clientIp(c, ipSource);
```

Do not replace a missing address with a shared constant such as `"unknown"`:
every request without one would share a single bucket, so one client could lock
everyone out. Reject the request or use a different key instead.

**Rate-limiting requests with `rateLimit` middleware and composite keys:**

```ts
import { clientIp, rateLimit, RateLimiter, normalizeRateLimitKey } from "@tknf/oven/security";
import { SQLiteDatabaseKeyValueStore, sqliteKeyValueTable } from "@tknf/oven/kv";

const kvEntries = sqliteKeyValueTable();
const rateLimiter = new RateLimiter(new SQLiteDatabaseKeyValueStore(db, kvEntries));

export const loginRoutes = new Hono<AppEnv>().post(
  "/login",
  rateLimit({
    limiter: rateLimiter,
    prefix: "login:ip-email",
    keys: async (c) => {
      const body = await c.req.parseBody();
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      // Without an address, fall back to the email alone rather than a shared key.
      return [clientIp(c, ipSource) ?? "no-ip", email];
    },
    limit: 5,
    windowSeconds: 300,
    onLimited: (c, result) =>
      c.text("Too many attempts", 429, {
        "Retry-After": String(Math.max(1, result.retryAfterSeconds)),
      }),
  }),
  async (c) => {
    // ... authenticate user
    const body = await c.req.parseBody();
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    await rateLimiter.reset(
      await normalizeRateLimitKey([clientIp(c, ipSource) ?? "no-ip", email], {
        prefix: "login:ip-email",
      }),
    );
    return c.redirect("/dashboard", 303);
  },
);
```

`rateLimit` passes `keys(c)` to `normalizeRateLimitKey`, which SHA-256 hashes the
tuple into `${prefix}:sha256:<digest>` so attacker-controlled inputs cannot forge
tuple boundaries or exceed KV (512-byte), MySQL (`varchar(255)`), or filesystem
key limits. Returning `null` or `undefined` from `keys` skips rate limiting for
that request. When backed by `{SQLite,Pg,MySql}DatabaseKeyValueStore`,
`InMemoryKeyValueStore`, or `DurableObjectKeyValueStore`
(`@tknf/oven/cloudflare`), `RateLimiter#attempt` and `consume` use atomic
fixed-window increments (`AtomicFixedWindowCounter`). On Cloudflare Workers,
use `DurableObjectKeyValueStore` — see
[Deployment § Wiring a Cloudflare Worker](./deployment.md#wiring-a-cloudflare-worker).

**Rate-limiting failed login attempts:**

```ts
import { clientIp, RateLimiter } from "@tknf/oven/security";
import { InMemoryKeyValueStore } from "@tknf/oven/kv";

const rateLimiter = new RateLimiter(new InMemoryKeyValueStore());

export const accountsRoutes = new Hono<AppEnv>().post("/login", async (c) => {
  const ip = clientIp(c, { source: "cloudflare" });
  if (ip === undefined) return c.text("Bad request", 400);
  const key = `login:${ip}`;
  if (await rateLimiter.isLimited(key, 5, 60)) {
    return c.text("Too many failed attempts", 429);
  }

  const credentialsAreValid = await verifyCredentials(c);
  if (!credentialsAreValid) {
    const counted = await rateLimiter.consume(key, 5, 60);
    if (!counted) return c.text("Too many failed attempts", 429);
    return c.text("Invalid credentials", 401);
  }

  return c.redirect("/dashboard");
});
```

This failure-only flow probes before verification, consumes only after a failed
verification, and does not reset or consume after success. `isLimited` accepts
`windowSeconds` for symmetry with `consume`, but an existing active `resetAt`
remains authoritative; a probe never starts or extends a window.

**Encrypting a value bound to its purpose:**

```ts
import { Encrypter } from "@tknf/oven/security";

const encrypter = new Encrypter({ secrets: [env.ENCRYPTION_SECRET] });

const stored = await encrypter.encrypt(apiKey, { purpose: "integration.api-key" });
const apiKeyAgain = await encrypter.decrypt(stored, { purpose: "integration.api-key" });
```

With `purpose`, the value is stored as `v1.<iv>.<ciphertext>`: the AES key is
derived from the secret with HKDF-SHA256, and the purpose is bound as AES-GCM
additional authenticated data, so a value encrypted for one purpose returns
`null` when decrypted for another. `decrypt` still reads values written
without a purpose (the legacy `<iv>.<ciphertext>` format) whether or not you
pass one, so existing data keeps working; re-encrypt it with `purpose` to bind
it. Calling `encrypt` without `purpose` is deprecated and logs a one-time
warning.

**Signing and verifying a time-limited link** (replayable until it expires):

```ts
import { UrlSigner } from "@tknf/oven/security";

const urlSigner = new UrlSigner({
  secrets: [process.env.URL_SIGNING_SECRET ?? ""],
  format: "v1",
});

const link = await urlSigner.sign("https://example.com/downloads/report?id=1", {
  expiresInSeconds: 60 * 60 * 24, // 24 hours
});

export const downloadsRoutes = new Hono<AppEnv>().get("/report", async (c) => {
  const ok = await urlSigner.verify(c.req.raw);
  if (!ok) return c.text("Link expired or invalid", 400);
  // ... serve the report
  return c.body(null, 204);
});
```

`format: "v1"` signs with a key derived from the secret for `UrlSigner` only
(HKDF-SHA256) and writes `signature=v1.<signature>`, so a signature another
oven class made with the same secret never verifies as a link. `verify`
accepts both the `v1` and the legacy format whatever `format` says, so during
a rolling deploy switch to `"v1"` only once every instance can verify it.
`DataToken` takes the same `format` option. The default is `"legacy"`; a
future major release will default to `"v1"`.

**Verifying incoming webhooks with HMAC and replay protection:**

```ts
import { WebhookVerifier } from "@tknf/oven/security";
import { InMemoryKeyValueStore } from "@tknf/oven/kv";

const webhookVerifier = new WebhookVerifier({
  secrets: [env.WEBHOOK_SECRET, env.PREVIOUS_WEBHOOK_SECRET], // rotate secrets without downtime
  header: "X-Webhook-Signature",
  toleranceSeconds: 300,
  replayStore: new InMemoryKeyValueStore(),
  idHeader: "X-Webhook-Id", // optional delivery ID header for replay keys
});

export const webhooksRoutes = new Hono().post("/webhooks/provider", async (c) => {
  const verified = await webhookVerifier.verify(c);
  if (!verified.ok) return c.text("Invalid webhook", 400);
  const event = JSON.parse(verified.rawBody);
  // ... process event
  return c.body(null, 200);
});
```

**Restricting access by client IP.** oven has no IP allow list; use Hono's
`hono/ip-restriction`. `TrustedHost` validates the `Host` header, not the
connecting address.

**Limiting request body size.** `Csrf` bounds only its own form-token
extraction. Use Hono's `hono/body-limit` to enforce an application-wide
request size limit, including requests authenticated by a CSRF header:

```ts
import { bodyLimit } from "hono/body-limit";

app.use(bodyLimit({ maxSize: 10 * 1024 * 1024 })); // before body-consuming middleware
app.use(csrf.verify);
```

This does not increase `maxFormBodyBytes`: larger uploads still need a
header token or an explicitly raised form cap. Handlers that parse uploads
buffer the body before `validateUploadedFile` checks an individual file;
see [Forms](./forms.md#validating-an-uploaded-files-size-and-mime-type).
`AdminPanel` exposes Hono's body limit through `bodyLimitBytes` (see the
[admin guide](./admin.md)).

**Toggling maintenance mode:**

```ts
import { MaintenanceMode } from "@tknf/oven/security";
import { InMemoryKeyValueStore } from "@tknf/oven/kv";

const maintenanceMode = new MaintenanceMode(new InMemoryKeyValueStore(), {
  allowPaths: ["/up", "/status"],
});

app.use(maintenanceMode.use);

// From an ops script or admin action:
await maintenanceMode.enable();
await maintenanceMode.disable();
```

**Making mutating API endpoints idempotent with `IdempotencyKeys`:**

```ts
import { IdempotencyKeys } from "@tknf/oven/security";
import { InMemoryKeyValueStore } from "@tknf/oven/kv";

const idempotency = new IdempotencyKeys(new InMemoryKeyValueStore(), {
  ttlSeconds: 86_400, // keep completed responses for 24 hours
  scope: (c) => currentAccountId(c), // isolate keys per caller/tenant
});

export const ordersRoutes = new Hono()
  .use("/orders/*", idempotency.use)
  .post("/orders", async (c) => {
    const body = await c.req.json(); // request body remains readable downstream
    const order = await createOrder(body);
    return c.json(order, 201);
  });
```

**Failing tests on an insecure configuration:**

oven logs a one-time `console.warn` when a security option is missing or
unsafe: a cookie-backed class without `secure`, a short secret,
`Encrypter#encrypt` without `purpose`, a non-atomic `RateLimiter` store,
`AdminPanel` without `csrf` or (with login) `rateLimiter`, `MailPreviewHandler`
without `authorize`, `WebSocketHandler#middleware` without `allowedOrigins`, a
`cacheFragment` fragment with a CSRF field, and a `Logger` without `redact`.
`setSecurityWarningMode("throw")` makes each of these throw a
`SecurityWarningError` (with a `code` such as `"admin-csrf-missing"`) on every
occurrence, so the tests that exercise the configuration fail:

```ts
// vitest.setup.ts (listed in test.setupFiles)
import { setSecurityWarningMode } from "@tknf/oven/security";

setSecurityWarningMode("throw");
```

In this mode an unset cookie `secure` is reported in every environment, not
only under `NODE_ENV=production`; pass `secure: false` explicitly where plain
HTTP is intended. A warning raised inside a request handler becomes a `500`
response. Only code that runs is checked. Keep the default `"warn"` in
production.

## Gotchas / Security notes

- **Forwarding headers are client-controlled unless a proxy overwrites them.**
  Read the client IP with `clientIp` and the source your deployment actually
  trusts; `{ source: "cloudflare" }` on a Node server reached directly lets any
  client choose its own rate-limit key.
- **`secrets` (for `CookieSessionStorage`, `Encrypter`, `UrlSigner`, `WebhookVerifier`, and the
  `DataToken`-based flows such as `PasswordReset`) must be high-entropy random values
  equivalent to ~32 bytes.** Human-chosen passphrases are vulnerable to
  brute force and are not acceptable substitutes. Weak secrets only log a
  `console.warn` at construction time — they are not rejected at runtime,
  so don't rely on this check catching misconfiguration in CI.
- **`WebhookVerifier#verify` reads and caches the raw request body** (capped at
  `maxBodyBytes`, default `1_048_576` / 1 MiB) and populates Hono's `c.req`
  body cache so downstream handlers can still call `c.req.json()`/`c.req.text()`
  (calling `verify(rawRequest)` twice on the same consumed `Request` throws a
  `TypeError`). HMAC-SHA256 is computed directly over raw bytes (`<timestamp>.<rawBody>`),
  preserving UTF-8 BOMs and binary payloads. Exclude webhook routes from
  session-based `Csrf` verification if providers post cross-site requests.
  When `replayStore` is configured, replay entries are written only after HMAC
  and timestamp checks succeed: it always deduplicates on the HMAC-authenticated
  `(timestamp, rawBody)` digest first, and additionally deduplicates on `idHeader`
  when present (`idHeader` itself is not signed in the HMAC). `KeyValueStore`
  checks remain read-then-write — back critical delivery deduplication with a
  unique database constraint if concurrent duplicate deliveries require atomic guarantees.
- **`secure` is not on by default** on any cookie in oven (session cookies,
  remember tokens). Set it explicitly in production; prefer a `__Host-`
  cookie name (`__Host-session`) over HTTPS so sibling subdomains cannot
  tossing-fixate session or CSRF state. See [Sessions](./sessions.md) and
  [Auth](./auth.md) for where.
- **When mounting `AdminPanel`, wire CSRF verification into its write
  routes yourself** (via the panel's CSRF option, or by applying
  `csrf.verify` upstream of it) — it is not automatic.
- **`SecureHeaders` sets no `Content-Security-Policy`.** For your app's own
  routes, pass `hono/secure-headers`'s own `contentSecurityPolicy` option
  directly (`SecureHeaders` only wraps that middleware and doesn't add
  CSP logic of its own). `AdminPanel` (`@tknf/oven/admin`) is the
  exception: it sends a strict default CSP on its own mounted routes
  regardless of whether `SecureHeaders` is wired elsewhere — see [Admin
  panel](./admin.md#content-security-policy).
- **Run `csrf.verify` before body-consuming middleware.** Its form fallback
  bounds the read to `maxFormBodyBytes` (64 KiB by default) before parsing.
  It supports already-cached Hono bodies, but cannot undo buffering performed
  upstream. Cached `FormData` is re-encoded as multipart, so its cap applies to
  that representation rather than the original wire bytes. Header tokens,
  safe methods, and configured origin/path exceptions
  skip the form read; apply a separate request body limit to upload handlers.
- **WebSocket routes need an Origin check and connection authorization**
  to prevent Cross-Site WebSocket Hijacking: pass `allowedOrigins` to
  `WebSocketHandler#middleware` and authorize the connection in
  `BroadcastWebSocket`'s `authorize` hook. See [Realtime](./realtime.md).
- **`RateLimiter` atomicity depends on the injected `KeyValueStore`.**
  `InMemoryKeyValueStore`, `SQLiteDatabaseKeyValueStore`,
  `PgDatabaseKeyValueStore`, `MySqlDatabaseKeyValueStore`, and
  `DurableObjectKeyValueStore` implement `AtomicFixedWindowCounter` for atomic
  fixed-window increments. Stores that only implement basic `get`/`set`/`delete`
  (such as `CloudflareKVStore`, `UpstashRedisStore`, or `FileKeyValueStore`)
  fall back to non-atomic two-step updates where concurrent requests against the
  same key can exceed `limit`; `RateLimiter` logs a warning for such a store
  unless you pass `{ allowNonAtomic: true }`, and a future major release will
  throw. `CloudflareKVStore` also throws when the same key is written more than
  once per second, so a burst against one key fails the request. In
  a failure-only flow, `isLimited` → verification → `consume` is also non-atomic
  across all stores because of the gap between probing and consuming. If a key
  uses a client IP, read only the address attached by a trusted proxy layer, not
  a client-spoofable header such as `X-Forwarded-For` taken at face value.
- **`rateLimit` does not implicitly scope keys by request path.** Only the
  values returned by `keys(c)` and the optional `prefix` distinguish buckets;
  include `c.req.path` (or a dedicated `prefix`) when limiting multiple routes
  against one `RateLimiter`. When `keys` reads a request body, run `rateLimit`
  downstream of `hono/body-limit` and `csrf.verify` (after body-size and CSRF
  checks have passed).
- **`IdempotencyKeys` is non-atomic on eventually consistent `KeyValueStore`
  backends.** While synchronous same-isolate races are blocked in memory and
  in-flight lock release/completion writes are fenced by `lockId`, `IdempotencyKeys`
  still performs `get` then `set` against `KeyValueStore`, so simultaneous retries
  across workers or stale KV reads can still race. Always configure `scope(c)` on
  authenticated or multi-tenant routes, note that request query strings are
  included in the payload fingerprint (so query mismatches return `422`), `Set-Cookie` /
  `Set-Cookie2` / `Clear-Site-Data` / `WWW-Authenticate` / `Connection`-nominated
  hop-by-hop headers are stripped on replay (while `Content-Encoding` is preserved
  with the compressed bytes), transient responses (`<200`, `401`, `403`, `404`,
  `408`, `429`, `>=500`), `text/event-stream` responses, and responses exceeding
  `maxResponseBodyBytes` bypass caching without cloning and release the lock,
  upstream Hono `c.req` `bodyCache` (including deterministic `FormData` hashing)
  and `c.header(...)` are supported cleanly, request bodies above
  `maxRequestBodyBytes` (1 MiB default) return `413`, and back critical financial
  writes with a unique database constraint inside a transaction.
- **Keep user input from forging another key prefix.** Prefer
  `rateLimit` / `normalizeRateLimitKey` when keys include user-supplied strings;
  raw `RateLimiter` calls preserve short keys verbatim for compatibility and hash
  empty, `"."`/`".."`, and oversized keys.
- **`UrlSigner` excludes the origin (scheme/host/port) from what gets
  signed** — only the path and query are covered. This is intentional (a
  reverse proxy's internal hostname often differs from the public one),
  but it also means the signature does not protect against the link being
  served from an unexpected host; combine it with `TrustedHost` if that
  matters for your deployment.
- **None of the secret-based classes stretches the secret** (unlike
  `hashPassword`'s PBKDF2). In their `v1` formats, `Encrypter` (with
  `purpose`), `UrlSigner` and `DataToken` (with `format: "v1"`), and
  `CookieSessionStorage` (with `ttlSeconds` or `absoluteTimeoutSeconds`) derive
  a key per class from the secret with HKDF-SHA256; their legacy formats use the
  secret directly as the HMAC-SHA256 key (or, for `Encrypter`, one SHA-256 pass).
  This is fine given a genuinely high-entropy secret, but it means these
  classes are not a substitute for password hashing — see
  [Auth](./auth.md).

## See also

- [Sessions](./sessions.md) — `Csrf` stores its secret in the `Session`
  established by `SessionAccessor`, and cookie `secure` defaults are
  covered there in full.
- [Auth](./auth.md) — password hashing, token issuance, and `Guard`, which
  typically sit alongside these primitives on the same routes.
- [Concepts](./concepts.md) — why `Csrf` replaces Hono's own CSRF
  middleware, and why middleware fields such as `csrf.verify`,
  `secureHeaders.register`, `trustedHost.verify`, and `maintenanceMode.use`
  are arrow-function fields that can be passed by reference.
