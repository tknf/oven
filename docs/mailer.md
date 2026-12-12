# Mailer

## What / Why

`Mailer` is the abstract base for mail send backends, following the same
composition-over-configuration policy as `Storage`: it knows nothing about
a backend's request/response shape, and domain code (templates, jobs)
receives a `Mailer` instance through the constructor rather than reaching
for a global. `@tknf/oven/mailer` ships one concrete implementation,
`ConsoleMailer` — a development fallback that logs instead of sending — and
`@tknf/oven/cloudflare` ships `CloudflareEmailMailer` for the Cloudflare
Email Sending binding. Other send backends (Postmark, Resend, SES, your own
SMTP relay, etc.) are built by extending `FetchMailer`, an abstract base for
`fetch`-based backends that only requires implementing `buildRequest`.

Two supporting layers sit around `Mailer`: `MailTemplate<TProps>`, a JSX
template base that composes a subject/HTML/text body from typed `props` and
sends through an injected `Mailer`; and `DeliverMailJob`, a ready-made `Job`
(`@tknf/oven/jobs`) that puts a `Mailer#send` call on the job queue, so mail
delivery doesn't block the request that triggered it. `MailPreviewHandler`
rounds this out with a Hono sub-app you mount in development to browse
composed `MailMessage`s in the browser without actually sending them.

## Minimal example

```ts check
// src/lib/mailer.ts
import { ConsoleMailer } from "@tknf/oven/mailer";

export const mailer = new ConsoleMailer();
```

```tsx
// src/domains/accounts/welcome_mail.tsx
import { MailTemplate } from "@tknf/oven/mailer";
import { mailer } from "../../lib/mailer.js";

type WelcomeProps = { name: string };

class WelcomeTemplate extends MailTemplate<WelcomeProps> {
  protected subject({ name }: WelcomeProps): string {
    return `Welcome, ${name}!`;
  }

  protected html({ name }: WelcomeProps) {
    return <p>Hi {name}, thanks for signing up.</p>;
  }
}

export const welcomeMailer = new WelcomeTemplate(mailer, "no-reply@example.com");
```

```ts
// src/domains/accounts/routes.ts
import { Hono } from "hono";
import { welcomeMailer } from "./welcome_mail.js";

export const accountsRoutes = new Hono().post("/signup", async (c) => {
  // ...create the account...
  await welcomeMailer.send("new-user@example.com", { name: "Ada" });
  return c.redirect("/");
});
```

In development, `ConsoleMailer` prints the composed message
(from/to/subject/textBody/attachment summary) to the console instead of
sending it, so a verification link, for example, can be picked up from the
dev server logs.

## Common tasks

**Defining a `MailTemplate` subclass.** Implement `subject`/`html`
(required); `text` is optional and, when omitted, is mechanically derived
from the rendered `html` (block tags and `<br>` become newlines, then tags
are stripped) — write `text` explicitly whenever the HTML body has content
that wouldn't survive that derivation, such as a link URL that only appears
inside an `<a href>`:

```tsx
class VerifyEmailTemplate extends MailTemplate<{ verifyUrl: string }> {
  protected subject(): string {
    return "Verify your email";
  }

  protected html({ verifyUrl }: { verifyUrl: string }) {
    return (
      <p>
        Click <a href={verifyUrl}>here</a> to verify.
      </p>
    );
  }

  protected text({ verifyUrl }: { verifyUrl: string }): string {
    return `Click here to verify: ${verifyUrl}`;
  }
}
```

**Sending through `ConsoleMailer` in development.** No configuration is
needed beyond constructing it — it's a drop-in `Mailer` for any code that
depends on the abstraction, so templates and jobs don't need to change when
you later swap in a real backend.

**Implementing a real send backend with `FetchMailer`.** Subclass it and
implement `buildRequest`, which converts a `MailMessage` into a `Request`
for your provider's API. `send` (inherited) validates the message with
`assertNoMailHeaderInjection` before calling `buildRequest`, injects a
timeout via the constructor's `timeoutMs`, and throws if the response isn't
`ok`:

```ts check
import { FetchMailer } from "@tknf/oven/mailer";
import type { MailMessage } from "@tknf/oven/mailer";

export class PostmarkMailer extends FetchMailer {
  constructor(private readonly apiToken: string, fetchFn?: typeof fetch, timeoutMs?: number) {
    super(fetchFn, timeoutMs);
  }

  protected buildRequest(message: MailMessage): Request {
    return new Request("https://api.postmarkapp.com/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Postmark-Server-Token": this.apiToken },
      body: JSON.stringify({
        From: message.from,
        To: message.to,
        Subject: message.subject,
        TextBody: message.textBody,
        HtmlBody: message.htmlBody,
      }),
    });
  }
}
```

**Implementing a provider: complete Resend example.** The `PostmarkMailer`
stub above shows the shape of `buildRequest`; here is a complete,
copy-pasteable `FetchMailer` subclass for [Resend](https://resend.com/docs/api-reference/emails/send-email)
that maps every `MailMessage` field, including `cc`/`bcc` and
Base64-encoded `attachments`:

```ts check
// src/lib/resend_mailer.ts
import { FetchMailer, normalizeMailAddresses } from "@tknf/oven/mailer";
import type { MailAttachment, MailMessage } from "@tknf/oven/mailer";

/** A single attachment in Resend's request shape (`content` must be Base64-encoded). */
type ResendAttachment = {
  filename: string;
  content: string;
  content_type: string;
};

/** Encodes `bytes` as a standard Base64 string (Resend requires Base64, not Base64URL). */
const encodeBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

/** `"base64"`-encoded content is passed through as-is; `"utf8"` content is encoded first. */
const toBase64Content = (attachment: MailAttachment): string =>
  attachment.encoding === "base64"
    ? attachment.content
    : encodeBase64(new TextEncoder().encode(attachment.content));

const buildAttachments = (
  attachments: MailAttachment[] | undefined,
): ResendAttachment[] | undefined => {
  if (!attachments || attachments.length === 0) return undefined;
  return attachments.map((attachment) => ({
    filename: attachment.filename,
    content: toBase64Content(attachment),
    content_type: attachment.contentType,
  }));
};

export class ResendMailer extends FetchMailer {
  constructor(
    private readonly apiKey: string,
    fetchFn?: typeof fetch,
    timeoutMs?: number,
  ) {
    super(fetchFn, timeoutMs);
  }

  protected buildRequest(message: MailMessage): Request {
    const cc = normalizeMailAddresses(message.cc);
    const bcc = normalizeMailAddresses(message.bcc);

    return new Request("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        from: message.from,
        to: normalizeMailAddresses(message.to),
        ...(cc.length > 0 ? { cc } : {}),
        ...(bcc.length > 0 ? { bcc } : {}),
        subject: message.subject,
        text: message.textBody,
        ...(message.htmlBody !== undefined ? { html: message.htmlBody } : {}),
        ...(message.attachments !== undefined
          ? { attachments: buildAttachments(message.attachments) }
          : {}),
      }),
    });
  }
}
```

Wire the API key from an environment variable through a `ScopedValueAccessor`
(see [Concepts](./concepts.md) and
[Routing § Injecting a shared value with `ContextAccessor`](./routing.md#injecting-a-shared-value-with-contextaccessor)),
so the rest of the app depends on `Mailer` and never sees `ResendMailer` or
the raw key:

```ts
// src/lib/mailer.ts
import { ScopedValueAccessor } from "@tknf/oven/routing";
import type { Mailer } from "@tknf/oven/mailer";
import { ResendMailer } from "./resend_mailer.js";

type AppBindings = { RESEND_API_KEY: string };
type AppEnv = { Bindings: AppBindings; Variables: { mailer?: Mailer } };

const accessor = new ScopedValueAccessor<AppEnv, "mailer">("mailer", {
  create: (c) => new ResendMailer(c.env.RESEND_API_KEY, undefined, 10_000),
  scope: "app", // the API key doesn't change per request; build the mailer once
});

export const registerMailer = accessor.register;
export const useMailer = accessor.use;
```

```ts
// src/main.ts
const app = new Hono<AppEnv>().use(registerMailer);
```

Code running in a request then takes the mailer from `useMailer(c)`, for
example `new WelcomeTemplate(useMailer(c), "no-reply@example.com").send(...)`,
without knowing the backend is Resend. A `DeliverMailJob` runs outside a
request, so construct the `Mailer` it receives where the job consumer can read
the API key. Other providers (SES, your own SMTP-over-HTTP
relay, ...) follow the same shape: only `buildRequest`'s endpoint and field
mapping change — `send`, the timeout, and header-injection validation are
all inherited from `FetchMailer` unchanged.

**Sending through a Cloudflare Email Sending binding with
`CloudflareEmailMailer`.** `@tknf/oven/cloudflare` ships a ready-made
`Mailer` that wraps a `SendEmail` binding (configured as `send_email` in
`wrangler.jsonc`; see [Deployment § Email Sending](./deployment.md#email-sending)
for the binding config). Unlike `FetchMailer` subclasses, it needs no
`buildRequest` override — construct it directly with the binding:

```ts
import { CloudflareEmailMailer } from "@tknf/oven/cloudflare";

export const mailer = new CloudflareEmailMailer(env.SEND_EMAIL);
```

It validates the message with `assertNoMailHeaderInjection` itself (like
`FetchMailer`, just implemented directly since it doesn't extend
`FetchMailer`), then hands the message to the binding's
`EmailMessageBuilder` overload — the binding composes the outgoing MIME
message, so this adapter never constructs raw MIME. Each
`MailAttachment.content` is converted to raw bytes (`Uint8Array`) —
Base64-decoded when `encoding: "base64"`, or UTF-8 encoded otherwise — because
the binding Base64-encodes attachment content itself when composing MIME
(passing a Base64 `string` would double-encode it).

**Mounting `MailPreviewHandler` for development.** It takes a table of
preview name → factory returning a `MailMessage`, and exposes a listing
page plus one detail page per preview (`?part=text` shows the plain-text
version). The handler has no built-in environment detection, so pass
`authorize`: a request it rejects gets `404 Not Found`. Preferably also skip
the mount in production:

```ts
if (import.meta.env.DEV) {
  app.route(
    "/dev/mails",
    new MailPreviewHandler({
      authorize: () => import.meta.env.DEV,
      previews: {
        welcome: () => ({
          from: "no-reply@example.com",
          to: "test@example.com",
          subject: "Welcome",
          textBody: "Hi there!",
        }),
      },
    }),
  );
}
```

**Sending through the job queue with `DeliverMailJob`.** Register one
instance per `Mailer` with your `JobRegistry`, then `enqueue` a
`MailMessage` wherever a request would otherwise block on `Mailer#send`:

```ts
import { JobRegistry } from "@tknf/oven/jobs";
import { DeliverMailJob } from "@tknf/oven/mailer";
import { mailer } from "./lib/mailer.js";

export const registry = new JobRegistry();
export const deliverMailJob = new DeliverMailJob(mailer);
registry.register(deliverMailJob);
```

```ts
export const accountsRoutes = new Hono().post("/signup", async (c) => {
  await queue.enqueue(deliverMailJob, {
    from: "no-reply@example.com",
    to: "new-user@example.com",
    subject: "Welcome!",
    textBody: "Thanks for signing up.",
  });
  return c.redirect("/");
});
```

`MailMessage` is JSON-serializable by design (attachment `content` is
always a `string`, base64-encoded for binary data), so it can be carried
as-is on any `JobQueue` backend, including ones that persist the payload.

## Gotchas / Security notes

- **`ConsoleMailer` never sends real mail** — it only logs. Don't leave it
  wired up in production; swap in a `FetchMailer` subclass (or your own
  `Mailer` implementation) before deploying.
- **Header injection is validated, but only up to a point.** `FetchMailer#send`
  and `assertNoMailHeaderInjection` reject CR/LF in `from`/`subject`, every
  address in `to`/`cc`/`bcc`, and attachment `filename`/`contentType` — but
  `textBody`/`htmlBody` are body content and are intentionally excluded from
  this check. If you extend `Mailer` directly instead of `FetchMailer`,
  you're responsible for running the same validation yourself before
  sending — `CloudflareEmailMailer` is the one adapter oven ships that does
  this (it calls `assertNoMailHeaderInjection` itself, since it extends
  `Mailer` directly rather than `FetchMailer`).
- **`MailTemplate`'s HTML is auto-escaped through Hono's JSX, but only
  values passed as JSX children/attributes** — anything you construct as a
  raw string outside of JSX (e.g. string-concatenating into `html()`
  yourself) bypasses that escaping.
- **`MailPreviewHandler` has no production guard built in.** It only builds
  and returns a `MailMessage` (it never calls `deliver`/`Mailer#send`), but
  mounting it anywhere reachable in production still exposes internal email
  copy and recipient addresses used in your preview factories. Pass
  `authorize` (an environment check or a staff check) and gate the
  `app.route(...)` call too. Without `authorize`, the handler logs a one-time
  `console.warn`; omitting it is deprecated, and a future major release will
  require it.
- **`DeliverMailJob` failures propagate like any other job failure**: a
  throw from `Mailer#send` propagates immediately from `InlineJobQueue`,
  while a `CloudflareJobQueue` + `QueueConsumer` deployment relies on the
  consumer's own retry behavior. If you register more than one `Mailer`,
  give each `DeliverMailJob` a distinct `options.name` — `JobRegistry`
  throws on a duplicate name, so registering a second job under the default
  `"oven:deliver_mail"` name fails at startup.

## See also

- [Concepts](./concepts.md) — the composition-over-configuration pattern
  (`Mailer` injected via constructor) shared with `Storage` and other
  backend-agnostic abstractions.
- [Jobs](./jobs.md) — `Job`, `JobRegistry`, and `JobQueue`, which
  `DeliverMailJob` builds on.
- [Deployment § Email Sending](./deployment.md#email-sending) — wiring the
  `SendEmail` binding that `CloudflareEmailMailer` wraps.
