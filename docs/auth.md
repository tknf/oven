# Auth

## What / Why

`@tknf/oven/auth` covers four separate concerns, kept as separate classes
rather than folded into a single "auth module":

- **Authentication** — deciding *who* is making the request. `Guard`
  (extends `ContextAccessor`, the same `register`/`use` convention as
  everything else in oven) resolves a subject either from a `Session`
  identifier through `provider`, or directly from the request through
  `authenticate`. It registers a non-nullish result with `c.set`, or hands
  off to `onFailure` when resolution returns `null`/`undefined`.
- **Authorization** — deciding *what* an already-identified subject is
  allowed to do. `Policy` is an abstract base class: subclass it, declare
  abilities as boolean-returning arrow-function fields
  (`canUpdate = (user, book) => user.id === book.ownerId`), and call
  `policy.authorize(policy.canUpdate(user, book))` to enforce one. Denial
  throws an `HTTPException` (404 by default, matching oven's
  information-disclosure-prevention convention of not distinguishing "not
  found" from "not allowed").
- **Credentials and tokens** — `password.ts`'s `hashPassword`/
  `verifyPassword` (PBKDF2-HMAC-SHA256 via Web Crypto), `ApiToken`
  (long-lived, non-rotating tokens for API clients), `RememberToken`
  (rotating "remember me" cookies), `EmailVerification`/`PasswordReset`/
  `PasswordlessLogin` (signed, expiring one-time links), `OAuthClient` (low-level
  OAuth 2.0 client), and `OAuthFlow` (session-bound OAuth 2.0 / OIDC flow
  orchestrator with PKCE, `state`/`nonce` management, and ID token verification).
- **TOTP two-factor codes** — `totp.ts`'s `generateTotpSecret`/
  `buildOtpauthUrl`/`generateTotpCode`/`verifyTotpCode` implement RFC 6238
  (Time-Based One-Time Password) on Web Crypto alone, no dependency. Admin
  accounts' built-in enrollment/login flow (see
  [Admin accounts](./admin-accounts.md)) is the primary consumer, but these
  are standalone primitives any app can use for its own 2FA.

Apply `require` to the routes or sub-app that need protection. `Guard` also
accepts `except`, a list of exact request paths it lets through itself, so a
public path under a protected mount (e.g. `/admin/login`) does not depend on
where it is registered. It is exact-match only (no glob/prefix matching).

```ts
export const accountGuard = new Guard<AppEnv, "account">("account", {
  session: sessionAccessor.use,
  identityKey: "accountId",
  provider: (identity) => accounts.get(identity),
  onFailure: (c) => c.redirect("/login", 303),
  except: ["/admin/login"], // exact match only; keep the list minimal
});
```

On an excepted path, `require` does nothing but `await next()` — it never
reads the session, calls `provider`/`authenticate`, or `c.set`s the subject. Only use
`except` for genuinely public routes that don't also call `accountGuard.use(c)`.

## Minimal example

```ts check
// src/env.ts
import type { Session } from "@tknf/oven/session";

export type Account = { id: string; name: string };
export type AppEnv = { Variables: { session: Session; account: Account } };
```

```ts
// src/lib/auth.ts
import { Guard } from "@tknf/oven/auth";
import type { Account, AppEnv } from "../env.js";
import { sessionAccessor } from "./session.js";

const accounts = new Map<string, Account>([["acc_1", { id: "acc_1", name: "Alice" }]]);

export const accountGuard = new Guard<AppEnv, "account">("account", {
  session: sessionAccessor.use,
  identityKey: "accountId",
  provider: (identity) => accounts.get(identity),
  onFailure: (c) => c.redirect("/login", 303),
});
```

```ts
// src/domains/accounts/routes.ts
import { Hono } from "hono";
import type { AppEnv } from "../../env.js";
import { accountGuard } from "../../lib/auth.js";
import { sessionAccessor } from "../../lib/session.js";

export const accountsRoutes = new Hono<AppEnv>()
  .post("/login", (c) => {
    const session = sessionAccessor.use(c);
    session.set("accountId", "acc_1");
    session.regenerate(); // a new session id for the new identity (session fixation)
    return c.text("logged in");
  })
  .get("/dashboard", accountGuard.require, (c) => c.text(`hello, ${accountGuard.use(c).name}`));
```

```ts
// src/main.ts
import { Hono } from "hono";
import type { AppEnv } from "./env.js";
import { accountsRoutes } from "./domains/accounts/routes.js";
import { sessionAccessor } from "./lib/session.js";

const app = new Hono<AppEnv>().use(sessionAccessor.register).route("/", accountsRoutes);

export default app;
```

`sessionAccessor` is the `SessionAccessor` from the [session guide](./sessions.md).

## Common tasks

### Authenticate each request without a session

Use `authenticate(c)` when a verified external assertion, API credential, or
another request credential is the source of identity. No `SessionAccessor` or
session variable is required for this mode. `Guard` calls the callback for every
non-excepted request and never caches subjects across requests.

For example, Cloudflare Access forwards an assertion in `Cf-Access-Jwt-Assertion`.
The application must validate it; merely decoding a JWT or trusting an identity
header is insufficient. See [Cloudflare's JWT validation guide](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/).

```ts
import { Hono } from "hono";
import { Guard } from "@tknf/oven/auth";
import { verifyAccessAssertion } from "./access_assertion.js";
import type { AccessSubject } from "./access_assertion.js";

/**
 * access_assertion.ts is application-owned, not an oven API.
 * AccessSubject contains the validated identity, including id: string.
 */
type AppEnv = {
  Bindings: { ACCESS_ISSUER: string; ACCESS_AUDIENCE: string };
  Variables: { account: AccessSubject };
};

const accountGuard = new Guard<AppEnv, "account">("account", {
  authenticate: async (c) => {
    const assertion = c.req.header("Cf-Access-Jwt-Assertion");
    if (!assertion) return null;
    return verifyAccessAssertion(assertion, {
      issuer: c.env.ACCESS_ISSUER,
      audience: c.env.ACCESS_AUDIENCE,
    });
  },
  onFailure: (c) => c.json({ error: "unauthorized" }, 401),
});

export const meRoutes = new Hono<AppEnv>().get("/", accountGuard.require, (c) =>
  c.json(accountGuard.use(c)),
);
```

`verifyAccessAssertion` above must return `Promise<AccessSubject | null>` and
validate the signature with trusted keys, the allowed algorithm, expected issuer
and audience, expiry, and the required claim types before constructing the
subject. Treat invalid credentials as `null`; let key-fetch/network/service
failures throw. `Guard` does not install a JWT library or catch these exceptions:
they reach Hono's error handler instead of `onFailure` or the protected handler.
Do not put authentication subjects in an application-wide cache.

Choose exactly one option shape:

- Session: `session`, `identityKey`, `provider`, and optional `remember`, `stamp`, `stampKey`.
- Request: `authenticate`, with none of the session-mode properties.

Both require `onFailure` and support the same `require`/`register`/`use`, `except`,
and `cacheControl` behavior. Types reject incomplete modes and mixing configured
values from both modes. Construction also throws `TypeError` for these cases,
including a non-function `authenticate`. Omit properties from the other mode
entirely, even when their value would be `undefined`: without TypeScript
[`exactOptionalPropertyTypes`](https://www.typescriptlang.org/tsconfig/exactOptionalPropertyTypes.html),
optional `never` properties still accept explicit `undefined` at compile time,
but Guard rejects their presence at runtime. `null`/`undefined` results do not register a subject or run the next
handler. `use(c)` still throws when no subject was registered. Successful protected
responses get `Cache-Control: no-store` by default; `cacheControl: false` disables
that addition.

### Keep CSRF sessions independent of authentication

Request authentication does not replace CSRF protection for browser write
requests. A separate session may hold only the CSRF secret; the request guard
neither reads it for identity nor creates, updates, or regenerates it.
Continue from the request guard above, extending its environment for CSRF:

```ts
import { Csrf } from "@tknf/oven/security";
import { SessionAccessor } from "@tknf/oven/session";
import type { Session } from "@tknf/oven/session";
import { csrfStorage } from "./session.js";

type FormEnv = AppEnv & { Variables: AppEnv["Variables"] & { csrfSession: Session } };
const csrfSession = new SessionAccessor<FormEnv, "csrfSession">("csrfSession", csrfStorage);
const csrf = new Csrf<FormEnv>({ session: csrfSession.use });

export const formsRoutes = new Hono<FormEnv>()
  .use(accountGuard.require, csrfSession.register, csrf.verify)
  .get("/token", (c) => c.text(csrf.csrfToken(c)))
  .post("/action", (c) => c.json({ accountId: accountGuard.use(c).id }));
```

`csrfStorage` is an application-owned `SessionStorage` configured as in the
[session guide](./sessions.md). Submit the issued token in the form's `csrf_token`
field or `X-CSRF-Token` header. The session middleware manages the CSRF session's
cookie; this does not turn it into an authentication session. Keep `except` to
exact public paths, which skip authentication and do not make `use(c)` available.

**Authorizing an action with `Policy`:**

```ts
// src/domains/books/policies.ts
import { Policy } from "@tknf/oven/auth";
import type { Account } from "../../env.js";

export class BookPolicy extends Policy {
  readonly canUpdate = (user: Account, book: { ownerId: string }): boolean =>
    user.id === book.ownerId;
}
```

```ts
// src/domains/books/routes.ts
const policy = new BookPolicy();

export const booksRoutes = new Hono<AppEnv>().post("/:id/update", accountGuard.require, async (c) => {
  const book = await findBook(c.req.param("id"));
  await policy.authorize(policy.canUpdate(accountGuard.use(c), book)); // throws 404 if denied
  // ... update
  return c.redirect(`/books/${encodeURIComponent(book.id)}`, 303);
});
```

**Hashing and verifying passwords:**

```ts check
import { hashPassword, verifyPassword } from "@tknf/oven/auth";

const stored = await hashPassword("correct horse battery staple");
const ok = await verifyPassword("correct horse battery staple", stored);
```

To prevent account-enumeration via response-time differences, always call
`verifyPassword` against a dummy hash even when the account doesn't exist,
generated with the same `iterations` as stored hashes, so PBKDF2 always runs
the same amount of work.

**Moving stored hashes to new settings as users sign in:**

```ts
import { hashPassword, needsRehash, verifyPassword } from "@tknf/oven/auth";

const iterations = 600_000; // Node only; workerd caps PBKDF2 at 100,000
if (await verifyPassword(password, account.passwordHash)) {
  if (needsRehash(account.passwordHash, { iterations })) {
    await accounts.updatePasswordHash(account.id, await hashPassword(password, { iterations }));
  }
  // ... sign in
}
```

`needsRehash` returns `true` for a different scheme, a different iteration
count, or a malformed string. `{SQLite,Pg,MySql}AdminAccounts#authenticate`
already does this with its own `iterations` option.

**"Remember me" login persistence, integrated with `Guard`:**

```ts
import { RememberToken } from "@tknf/oven/auth";
import { InMemoryKeyValueStore } from "@tknf/oven/kv";

const rememberToken = new RememberToken<AppEnv>({
  store: new InMemoryKeyValueStore(),
  // Optional: bind tokens to the current credential fingerprint so a password
  // reset or change invalidates previously issued remember cookies.
  fingerprint: (identity) => accounts.get(identity)?.passwordHash,
});

const accountGuard = new Guard<AppEnv, "account">("account", {
  session: sessionAccessor.use,
  identityKey: "accountId",
  provider: (identity) => accounts.get(identity),
  onFailure: (c) => c.redirect("/login", 303),
  remember: rememberToken, // tried only when the session has no identifier
});

export const accountsRoutes = new Hono<AppEnv>()
  .post("/login", async (c) => {
    const session = sessionAccessor.use(c);
    session.set("accountId", "acc_1");
    session.regenerate();
    csrf.rotate(c); // rotate CSRF secret on privilege transition
    await rememberToken.issue(c, "acc_1"); // sets a rotating cookie
    return c.redirect("/dashboard");
  })
  .post("/logout", async (c) => {
    // Removes the identity, regenerates the session ID, rotates the CSRF
    // secret, and clears this device's remember cookie.
    await accountGuard.logout(c);
    return c.redirect("/login");
  })
  .post("/logout-all", async (c) => {
    // Also revokes every device's remember token (`remember.forgetAll`).
    await accountGuard.logout(c, { everywhere: true });
    return c.redirect("/login");
  });
```

`Guard#logout` keeps other session values, such as a flash message set after
it. To discard the whole session, call `sessionStorage.destroy(session)` and
append its `Set-Cookie` value (see the session guide).

### Revoke sessions and remember tokens on credential changes

Configure `stamp` on a session-mode `Guard` to bind both session logins and
remember cookies to a credential stamp (such as `account.passwordHash` combined
with a per-account revocation counter or `totpEnabledAt`), and establish
logins with `guard.login`:

```ts
const accountGuard = new Guard<AppEnv, "account">("account", {
  session: sessionAccessor.use,
  identityKey: "accountId",
  provider: (identity) => accounts.get(identity),
  stamp: (account) => `${account.passwordHash}:${account.sessionVersion}`,
  remember: rememberToken,
  onFailure: (c) => c.redirect("/login", 303),
});

app.post("/login", async (c) => {
  const account = await authenticateAccount(c);
  if (!account) return c.redirect("/login?error=invalid", 303);
  // Sets identityKey + SHA-256 hashed stampKey, regenerates session + CSRF secret,
  // and optionally issues a stamp-bound RememberToken cookie.
  await accountGuard.login(c, account.id, { subject: account, remember: true });
  return c.redirect("/dashboard", 303);
});

app.post("/password", accountGuard.require, async (c) => {
  const account = accountGuard.use(c);
  await updateAccountPassword(account.id, newHash); // also bumps passwordHash / sessionVersion
  // Other devices' active sessions and remember cookies now fail stamp verification.
  // Call login() again here if the current browser should stay signed in:
  await accountGuard.login(c, account.id, { remember: true });
  return c.redirect("/dashboard", 303);
});
```

Both `Guard` and `RememberToken` hash the raw stamp with SHA-256 before writing
it to the session or key-value store and compare digests in constant time on
every request. On mismatch (or when an existing session or remember token carries
no stamp at all), `Guard` fails closed, unsets `identityKey` and `stampKey`,
regenerates the session ID and CSRF secret, clears any remember cookie, and
delegates to `onFailure`. `Guard#login` validates options and completes any
`remember.issue` or `remember.forget` update before mutating the session; when
called without `remember: true`, it clears any pre-existing remember cookie and
KV selector so an account switch never leaves an earlier user's remember token
active. `RememberToken#issue` and `RememberToken#consume` also accept `{ stamp }`
and `{ expectedStamp }` directly when used standalone.

### Reset passwords atomically

`PasswordReset` handles token delivery, verification, and password hashing. Its
required `updatePassword(user, passwordHash, expectedFingerprint)` callback must
perform a single conditional write and return whether that write succeeded.
Use the full stored password hash as the fingerprint so the condition can compare
one column directly. For SQLite or Postgres with Drizzle:

```ts
import { and, eq } from "drizzle-orm";
import { PasswordReset } from "@tknf/oven/auth";

const passwordReset = new PasswordReset<Account>({
  secrets: [env.RESET_TOKEN_SECRET],
  findByEmail: (email) => accounts.findByEmail(email),
  provider: (identity) => accounts.get(identity),
  identityOf: (account) => account.id,
  fingerprintOf: (account) => account.passwordHash,
  resetUrl: (token) => `https://example.com/reset?token=${encodeURIComponent(token)}`,
  deliver: (account, url) => mailer.deliver(new PasswordResetMail(account.email, url)),
  updatePassword: async (account, passwordHash, expectedFingerprint) => {
    const updated = await db.update(accountsTable)
      .set({ passwordHash })
      .where(and(
        eq(accountsTable.id, account.id),
        eq(accountsTable.passwordHash, expectedFingerprint),
      ))
      .returning({ id: accountsTable.id });
    return updated.length === 1;
  },
});

await passwordReset.request(email, {
  waitUntil: c.executionCtx.waitUntil.bind(c.executionCtx), // uniform response timing
});
const preview = await passwordReset.verify(token); // display/pre-check only, does not consume
const account = await passwordReset.reset(token, validatedPassword);
// null for an invalid token, removed account, or a concurrent reset/password change
```

For MySQL, use the driver's affected-row result instead of `returning()`.
Keep the comparison and update in the same database statement: a separate read
followed by an unconditional write, or a lock in one process, cannot prevent
requests on different instances from both succeeding. `expectedFingerprint` is
captured during signature verification; do not replace it with a fresh value
read from the user or the database after hashing. Only a literal `true` from the
callback makes `reset()` return the verified user; hash/storage errors propagate.
The returned user is the verified snapshot, not a fresh database read.

**Migration from the old callback (breaking change):** replace
`updatePassword(user, passwordHash): void | Promise<void>` with the three-argument,
boolean-returning callback above. There is no unconditional fallback. Do not
merely append `return true` to the old write: implement the conditional update
and return its actual outcome. If you keep an existing fingerprint expression,
the database condition must compare that same expression; changing the fingerprint
to the full hash invalidates already-issued links, so request new links afterward.
Every successful update must change the fingerprint, including when resetting to
the same password: the default `hashPassword` uses a fresh salt, and a custom
`hash` function must provide the same property. Validate the new password in the
application before calling `reset`, and retain the handler's CSRF/rate limits.

**Passwordless (magic-link) login.** `PasswordlessLogin` follows the same
`request`/`verify` shape as `EmailVerification`/`PasswordReset`, plus `login`
to complete the flow. A login-granting link must be genuinely single-use
(anyone who observes the URL — mail forwarding, a shared machine, a proxy
log — must not be able to replay it). Like `PasswordReset`'s atomic password
update, this flow needs a conditional change to its fingerprint. To get
single-use here, wire `fingerprintOf` to a per-user random nonce and
`rotateNonce` to a compare-and-swap that only replaces it when the stored
value still matches the nonce `login` just verified against — a blind
unconditional write would let two concurrent `login` calls for the same
token both succeed (see `rotateNonce`'s JSDoc for why):

```ts
import { and, eq } from "drizzle-orm";
import { PasswordlessLogin } from "@tknf/oven/auth";
import { encodeBase64Url } from "@tknf/oven/support";

// `loginNonce` needs an initial random value set at account creation time,
// the same way `fingerprintOf`/`rotateNonce` require thereafter.
const passwordlessLogin = new PasswordlessLogin<Account>({
  secrets: [env.LOGIN_TOKEN_SECRET],
  findByEmail: (email) => accounts.findByEmail(email),
  provider: (identity) => accounts.get(identity),
  identityOf: (account) => account.id,
  fingerprintOf: (account) => account.loginNonce,
  loginUrl: (token) => `https://example.com/login/magic/${token}`,
  deliver: (account, url) => mailer.deliver(new MagicLinkMail(account.email, url)),
  rotateNonce: async (account, expectedNonce) => {
    const fresh = encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const updated = await db
      .update(accountsTable)
      .set({ loginNonce: fresh })
      .where(and(eq(accountsTable.id, account.id), eq(accountsTable.loginNonce, expectedNonce)))
      .returning();
    return updated.length > 0; // false means another concurrent login already consumed this token
  },
});

export const passwordlessRoutes = new Hono<AppEnv>()
  .post("/request", async (c) => {
    const { email } = await c.req.parseBody();
    await passwordlessLogin.request(String(email)); // enumeration-safe: same response either way
    return c.redirect("/login/check-your-email");
  })
  // GET only checks the link and renders a confirmation form, so a mail client
  // or link scanner that prefetches the URL cannot consume the single-use token.
  .get("/:token", async (c) => {
    const token = c.req.param("token");
    if (!(await passwordlessLogin.verify(token))) return c.redirect("/login?error=invalid_or_expired");
    return c.render(<ConfirmLoginPage token={token} csrfToken={csrf.csrfToken(c)} />, {
      title: "Log in",
    });
  })
  // The CSRF-protected POST consumes the token and establishes the session.
  .post("/:token", async (c) => {
    const account = await passwordlessLogin.login(c.req.param("token"));
    if (!account) return c.redirect("/login?error=invalid_or_expired");
    const session = sessionAccessor.use(c);
    session.set("accountId", account.id); // session establishment stays app-side
    session.regenerate();
    return c.redirect("/dashboard");
  });
```

Mount it at `/login/magic` and point `loginUrl` there. `ConfirmLoginPage` is an
application component whose form posts back to the same URL.

**API token authentication for non-browser clients.** `ApiToken` only
issues/verifies the token string — pulling it out of the
`Authorization: Bearer <token>` header and rejecting the request when it's
missing is already Hono's own `hono/bearer-auth`, so wire `ApiToken.verify`
into its `verifyToken` option instead of parsing the header by hand:

```ts
import { bearerAuth } from "hono/bearer-auth";
import { ApiToken } from "@tknf/oven/auth";

const apiToken = new ApiToken({ prefix: "oven_" });

const issued = await apiToken.issue(); // { token, selector, validatorHash }
// Persist `selector`/`validatorHash` in your own token table; hand `token` to the client once.

export const apiRoutes = new Hono<AppEnv>().use(
  bearerAuth({
    verifyToken: async (token, c) => {
      const record = await apiToken.verify(token, (selector) =>
        db.apiTokens.findBySelector(selector),
      );
      if (!record) return false;
      c.set("apiTokenRecord", record); // verifyToken returns a boolean, not the record
      return true;
    },
  }),
);
```

**Running OAuth 2.0 / OIDC login flows with `OAuthFlow`:**

```ts
import { Hono } from "hono";
import { OAuthClient, OAuthError, OAuthFlow, OAuthFlowError } from "@tknf/oven/auth";
import type { AppEnv } from "../../env.js";
import { csrf } from "../../lib/security.js";
import { sessionAccessor } from "../../lib/session.js";

const googleClient = new OAuthClient({
  authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenEndpoint: "https://oauth2.googleapis.com/token",
  clientId: env.GOOGLE_CLIENT_ID,
  clientSecret: env.GOOGLE_CLIENT_SECRET,
  timeoutMs: 10_000,
});

const googleFlow = new OAuthFlow<AppEnv>({
  client: googleClient,
  session: sessionAccessor.use,
  redirectUri: "https://example.com/auth/google/callback",
  scopes: ["openid", "email", "profile"],
  jwks: {
    issuer: "https://accounts.google.com",
    jwksUri: "https://www.googleapis.com/oauth2/v3/certs",
    allowedAlgorithms: ["RS256"],
    clockToleranceSeconds: 60,
    timeoutMs: 10_000,
  },
});

export const oauthRoutes = new Hono<AppEnv>()
  .get("/auth/google", (c) => googleFlow.begin(c))
  .get("/auth/google/callback", async (c) => {
    try {
      const { idTokenClaims } = await googleFlow.complete(c);
      const user = await upsertOAuthAccount(idTokenClaims?.sub ?? "");
      const session = sessionAccessor.use(c);
      session.set("accountId", user.id);
      session.regenerate();
      csrf.rotate(c);
      return c.redirect("/dashboard", 303);
    } catch (error) {
      // Catch both so SessionAccessor commits the consumed single-use OAuth state
      // cleanly even on provider errors (such as error=access_denied).
      if (error instanceof OAuthFlowError) {
        return c.text(`OAuth sign-in failed (${error.code})`, 400);
      }
      if (error instanceof OAuthError) {
        return c.text(`OAuth provider error (${error.error})`, 400);
      }
      throw error;
    }
  });
```

`begin(c)` stores random `state`, the bound `clientId`, PKCE `code_verifier` (`pkce: true` by default),
OIDC `nonce` (`nonce: true` by default), and expiration in the session before
redirecting with `Cache-Control: no-store`. `complete(c)` checks `state` in
constant time, consumes the session record single-use before verifying `clientId`,
`redirectUri`, and exchanging the code, validates OIDC ID tokens (`iss`, `aud`,
`azp`, `exp`, `nbf`, `iat` with `clockToleranceSeconds` leeway defaulting to `60`,
required `sub`, and `nonce`) via `hono/jwt`'s `verifyWithJwks` when `jwks` is
configured, and returns `{ tokens, idTokenClaims, nonce }`.

**Decoding an OAuth ID token — and verifying it when the trust chain
requires it.** `OAuthClient.exchangeCode` returns `OAuthTokens.idToken` as
a raw JWT string. `decodeIdToken` (a function exported from
`@tknf/oven/auth`) only base64url-decodes its payload for convenience; **it
does not verify the signature** (see its JSDoc). That's an acceptable shortcut only when the
token came straight back from the provider's token endpoint over TLS — the
transport itself is what you're trusting, not the signature. Any other
path (a token forwarded from a client-side redirect, a mobile app handing
you an ID token it obtained separately, ...) needs the signature actually
checked before the payload is trustworthy. oven doesn't add its own JWT
verifier for this — use Hono's, from `hono/jwt`:

```ts
import { verify } from "hono/jwt";

// Symmetric example (an HMAC secret shared with the provider):
const payload = await verify(idToken, provider.jwtSecret, {
  alg: "HS256",
  iss: provider.issuer,
  aud: clientId,
});
```

```ts
import { verifyWithJwks } from "hono/jwt";

// Asymmetric example — the common case for OpenID Connect providers that
// publish a JWKS endpoint (e.g. Google):
const payload = await verifyWithJwks(idToken, {
  jwks_uri: "https://www.googleapis.com/oauth2/v3/certs",
  allowedAlgorithms: ["RS256"],
  verification: { iss: "https://accounts.google.com", aud: clientId },
});
```

Pass the expected issuer and audience as shown: Hono's `verify` checks them
only when given. Also compare the OIDC `nonce` claim with the value you sent.
On success both return the decoded payload, so `decodeIdToken` is redundant.

**RFC 6238 TOTP two-factor codes.** `generateTotpSecret` returns a random
Base32 secret; `buildOtpauthUrl` turns it into an `otpauth://totp/...`
provisioning URL (the "Key URI Format" most authenticator apps and QR-code
libraries understand — QR rendering itself is out of scope, bring your own
library); `generateTotpCode`/`verifyTotpCode` generate/check codes against
it. `generateTotpSecret` takes only a `byteLength` (default 20); the other
three default to HMAC-SHA1, 6 digits, and a 30-second period (the
values every mainstream authenticator app assumes); `algorithm` also accepts
`"SHA-256"`/`"SHA-512"` if your app controls both ends.

```ts
import { buildOtpauthUrl, generateTotpSecret, verifyTotpCode } from "@tknf/oven/auth";

// Enrollment: generate a secret, show it as a QR code (bring your own QR library).
const secret = generateTotpSecret();
const otpauthUrl = buildOtpauthUrl({ secret, issuer: "My App", accountName: user.email });
// Persist `secret` against the user once they confirm a code (see below).

// Verification: `driftSteps` (default 1) accepts the previous/current/next 30s step,
// tolerating small clock drift between the server and the operator's device.
const step = await verifyTotpCode({ secret, code: submittedCode });
if (step === null) {
  // reject — no step in the drift window matched
}
```

`verifyTotpCode` returns the MATCHED time step (not just `true`/`false`)
specifically so you can persist it and reject a future verification against
that same step — a code is otherwise valid for the whole `periodSeconds`
window and anyone who observes it (over someone's shoulder, in a log, ...)
could replay it until the window closes. Store the returned step (e.g. in a
`lastUsedStep` column) and only accept a NEW verification whose step is
strictly greater, in one conditional update so two concurrent submissions of
the same code cannot both pass:

```ts
import { and, eq, isNull, lt, or } from "drizzle-orm";

const step = await verifyTotpCode({ secret, code: submittedCode });
if (step === null) return reject(); // no step in the drift window matched

const updated = await db
  .update(users)
  .set({ lastUsedStep: step })
  .where(and(eq(users.id, userId), or(isNull(users.lastUsedStep), lt(users.lastUsedStep, step))))
  .returning();
if (updated.length === 0) return reject(); // a replay of an already-used step
```

`@tknf/oven/admin`'s accounts services implement exactly this pattern as a
single atomic conditional UPDATE — see
[Admin accounts' "Add TOTP two-factor authentication"](./admin-accounts.md#add-totp-two-factor-authentication)
for the ready-made version (enrollment, replay protection, and the built-in
login second step) instead of wiring the primitives above by hand.

## Gotchas / Security notes

- **`RememberToken`'s cookie `secure` attribute is not on by default**,
  same as the session cookie — pass `cookie: { secure: true }` explicitly
  in production, and consider a `__Host-` cookie name on HTTPS subdomains.
  It warns once when it issues a cookie without `Secure` on an `https:`
  request.
  Configure `fingerprint` or call `forgetAll(identity)` when password changes
  or "log out everywhere" actions must invalidate existing remember tokens;
  `rotationGraceSeconds` (default `10`, set `0` to disable) avoids false
  revocation when concurrent requests race on the same rotating selector.
- **Request authentication verifies every request.** Return only validated
  subjects from `authenticate`; return nullish values for invalid credentials
  and propagate service errors. Authentication does not remove the need for
  CSRF protection on browser writes; a separate CSRF session is supported.
- **`Guard#stamp` fails closed on unstamped or mismatched sessions and remember tokens.**
  When `stamp` is configured, establish sessions via `guard.login(c, identity, options?)`
  (with `remember: true` to issue a stamp-bound `RememberToken` cookie) rather
  than setting `identityKey` directly; legacy/manual sessions without `stampKey`,
  legacy remember tokens without a persisted `stampHash`, or remember adapters
  that ignore `expectedStamp` are rejected and cleared immediately.
- **Log out with `guard.logout(c, { everywhere? })` instead of clearing keys by
  hand.** It removes `identityKey` and `stampKey`, regenerates the session ID,
  rotates the CSRF secret, and calls `remember.forget`; `everywhere: true` also
  calls `remember.forgetAll` (and throws when the adapter lacks it). Forgetting
  one of these steps leaves, for example, a remember cookie that signs the user
  back in. `AdminPanel` has its own login/logout routes and does not use it.
- **In session mode, `identityKey` must be set with `session.set`, never `session.flash`.**
  `Guard` reads it with a plain `session.get`, and a flashed value is
  consumed (and disappears) on the very first read — this manifests as
  users being logged out immediately after logging in.
- **Reset and verification links use signed `DataToken` payloads.** The
  fingerprint is included in the signed content, not exposed in the payload.
  Tokens may be identical for the same identity, fingerprint, and expiry;
  issuing another link alone does not revoke earlier links. Use strong signing
  secrets and an atomic fingerprint change when single-use behavior is required.
  Pass `format: "v1"` to `DataToken` to sign with a key derived for `DataToken`
  only (`verify` accepts both formats; see [Security](./security.md)).
- **`PasswordReset.updatePassword` is a required compare-and-swap.** It must
  change the value returned by `fingerprintOf` and return true only for the
  successful conditional update. `verify()` alone never consumes a token. See
  [Reset passwords atomically](#reset-passwords-atomically) for migration details.
- **`PasswordlessLogin` is only single-use if `rotateNonce` actually rotates
  the same value `fingerprintOf` reads, and only `login` (not `verify`)
  triggers it.** Skip either half of that wiring — or complete the flow by
  calling `verify` instead of `login` — and the link silently degrades to
  plain replay-until-expiry, the same as `EmailVerification`. `rotateNonce`
  must also be a compare-and-swap, not a blind write — see its JSDoc — or two
  concurrent `login` calls for the same token can both succeed and grant two
  sessions from one single-use link. Keep
  `expiresInSeconds` short regardless, since it's the only backstop left if
  rotation is ever misconfigured.
- **`hashPassword`'s PBKDF2 iteration count defaults to the lowest common
  denominator across supported runtimes.** The concrete constraint is
  workerd, which throws `NotSupportedError` above 100,000 iterations, so
  100,000 is the default that works everywhere. If your app runs
  exclusively on Node, you can raise `{ iterations }` to the
  OWASP-recommended 600,000+; `verifyPassword` reads the iteration count
  back out of the stored hash, so mixed values in the same database still
  verify correctly.
- **`RememberToken`/`ApiToken` use a selector/validator scheme, not a bare
  random token** — this means a database leak alone cannot be replayed
  into a working session (only the SHA-256 hash of the validator is
  stored). Rolling your own token storage should follow the same pattern
  rather than storing a raw token or its lookup value together.
- **`Policy`'s default deny status is 404, not 403** — this intentionally
  hides whether the resource exists at all, matching oven's error-handling
  policy. Override `denyStatus` to `403` in a subclass only when revealing
  existence is acceptable.
- **`OAuthFlow` requires a browser-accessible session cookie across the
  redirect and callback.** Standard redirect callbacks work with
  `SameSite: "Lax"`, whereas cross-site `response_mode=form_post` callbacks
  require a `SameSite: "None"` + `Secure` session cookie (plus a matching
  `Csrf` exception if CSRF middleware runs on the callback). Back sessions
  with a server-side `SessionStorage` rather than `CookieSessionStorage`: a
  client holding an older encrypted cookie can otherwise replay pending OAuth
  `state` before `ttlSeconds` expires. Configure a distinct `sessionKey` per
  provider when users can initiate multiple concurrent logins in separate tabs,
  catch both `OAuthFlowError` and `OAuthError` in callback handlers so
  `SessionAccessor` persists single-use state deletion even when the provider
  returns `error=...`, pass the matching `{ redirectUri }` option to
  `complete()` if you override a constructor `redirectUri` inside `begin()`,
  pair dynamic `redirectUri` resolvers built from `c.req.url` with
  `TrustedHost`, and configure `jwks` (with `clockToleranceSeconds`, default
  `60`) whenever trusting OIDC ID token claims — without `jwks`,
  `OAuthFlow#complete` exchanges the code and returns `tokens` without
  validating `idToken`. Always call `session.regenerate()` + `csrf.rotate(c)`
  after establishing identity.
- **`decodeIdToken` never checks the signature.** It's only
  safe to trust the payload it returns when the ID token was obtained
  directly from the provider's token endpoint over TLS — verify with
  `hono/jwt`'s `verify`/`verifyWithJwks` first for any ID token that
  arrives by another path (see "Decoding an OAuth ID token" above).
- **`verifyTotpCode` alone does not stop replay** — it only checks whether
  `code` matches some step in the drift window, and by itself would accept
  the same code again on a second call within that window. Persisting and
  comparing the returned step (see "RFC 6238 TOTP two-factor codes" above)
  is what actually prevents replay; do this even if you don't use the
  admin-accounts services, which already do it for you.
- **A wider `driftSteps` trades security for clock-skew tolerance** —
  each extra step accepts two more codes at any given moment (one more
  30-second step on each side). The default (`1`, ±30s)
  already covers ordinary clock drift; only widen it if you have a specific
  reason to expect more.

## See also

- [Sessions](./sessions.md) — session-mode `Guard` and `RememberToken` read from
  and write to the `Session` established by `SessionAccessor`.
- [Security](./security.md) — CSRF, rate limiting, and other cross-cutting
  protections that typically sit alongside `Guard` on write routes.
- [Concepts](./concepts.md) — the `register`/`use` convention shared by
  `Guard` and every other `ContextAccessor` subclass.
- [Admin accounts](./admin-accounts.md) — the ready-made TOTP
  enrollment/verification/login-second-step wiring built on top of
  `totp.ts`'s primitives.
