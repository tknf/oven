# Storage, Key-Value, and Cache

## What / Why

`@tknf/oven/storage`, `@tknf/oven/kv`, and `@tknf/oven/cache` share one
design: an abstract base class that depends on no specific backend, plus a
handful of adapters you inject via the constructor. None of these bases
know anything about Cloudflare bindings (`R2Bucket`, `KVNamespace`) —
binding-specific adapters live under the separate `@tknf/oven/cloudflare`
subpath (`R2Storage`, `CloudflareKVStore`, `CloudflareCacheStore`), so the
core stays deployable to any runtime.

- **`Storage`** (`put`/`get`/`delete`) stores blobs under a string key.
  Adapters: `InMemoryStorage` (dev/test), `S3Storage` (any S3-compatible
  API — AWS S3, R2, MinIO), `GoogleCloudStorage` (GCS JSON API),
  `R2Storage` (Cloudflare binding, under `@tknf/oven/cloudflare`), and
  `FileStorage` (local filesystem for development or a single server, under
  `@tknf/oven/node`). Issuing a
  time-limited download URL is a separate capability, `Presigner`
  (`presignGet`), implemented by `S3UrlSigner` (S3-compatible APIs, HMAC-SHA256
  via aws4fetch) and `GcsUrlSigner` (GCS, RSA-signed V4 URLs via a service
  account key) — separate because not every `Storage` backend can presign with
  the credentials it already has (an `R2Bucket` binding, for instance, cannot
  presign on its own).
  Client-driven multipart uploads are another optional capability,
  `MultipartUploader`, implemented by `R2Storage` and `InMemoryStorage`.
- **`KeyValueStore`** (`get`/`set` with an optional TTL/`delete`) stores a
  single string value under a string key. Adapters: `InMemoryKeyValueStore`
  (dev/test), `UpstashRedisStore`, `{Pg,SQLite,MySql}DatabaseKeyValueStore`
  (your existing RDB as the store), `CloudflareKVStore` and
  `CloudflareCacheStore` (a per-data-center cache only, both under
  `@tknf/oven/cloudflare`), and `FileKeyValueStore` (local filesystem for
  development or a single server, under `@tknf/oven/node`). `FeatureFlags` is
  a thin, opinionated layer on
  top for global boolean flags.
- **`Cache`** wraps a `KeyValueStore` with JSON (de)serialization and a
  `remember` helper (compute-and-store-if-missing, with optional
  stale-while-revalidate).

`KeyValueStore` (and `Cache`/`FeatureFlags` on top of it) is built on an
eventual-consistency contract: a `get` immediately after a `set` may return a
stale value on some backends (e.g. Cloudflare KV), and TTL is a cleanup hint,
not a precise expiry guarantee.
Don't build logic on top of these abstractions that requires strong
consistency or exact expiry timing.

```mermaid
flowchart LR
    App["Your app code"] --> Storage["Storage (put/get/delete)"]
    App --> KV["KeyValueStore (get/set/delete)"]
    KV --> Cache["Cache (JSON + remember)"]
    KV --> FeatureFlags["FeatureFlags (boolean flags)"]
    Storage --> InMemoryStorage
    Storage --> S3Storage
    Storage --> GoogleCloudStorage
    Storage -.cloudflare subpath.-> R2Storage
    KV --> InMemoryKeyValueStore
    KV --> UpstashRedisStore
    KV --> DatabaseKeyValueStore["{Pg,SQLite,MySql}DatabaseKeyValueStore"]
    KV -.cloudflare subpath.-> CloudflareKVStore
```

## Minimal example

```ts check
// src/lib/storage.ts
import { InMemoryStorage } from "@tknf/oven/storage";
import type { Storage } from "@tknf/oven/storage";

export const storage: Storage = new InMemoryStorage();
```

```ts
// src/domains/uploads/routes.ts
import { storageResponse } from "@tknf/oven/storage";
import { Hono } from "hono";
import { storage } from "../../lib/storage.js";

export const uploadsRoutes = new Hono()
  .put("/:key", async (c) => {
    const body = await c.req.arrayBuffer();
    await storage.put(c.req.param("key"), body, c.req.header("content-type") ?? "application/octet-stream");
    return c.body(null, 204);
  })
  .get("/:key", async (c) => {
    return storageResponse(c, storage, c.req.param("key"));
  });
```

Mount it from `src/main.ts` with `app.route("/uploads", uploadsRoutes)`.

Swapping the backend for production is a one-line change at the
composition root — no caller code above changes:

```ts
// src/lib/storage.ts (production)
import { S3Storage } from "@tknf/oven/storage";

export const storage = new S3Storage({
  endpoint: "https://s3.us-east-1.amazonaws.com",
  bucket: "uploads",
  accessKeyId: env.S3_ACCESS_KEY_ID,
  secretAccessKey: env.S3_SECRET_ACCESS_KEY,
  maxBytes: 10 * 1024 * 1024,
  timeoutMs: 10_000,
});
```

The same code points at R2 instead just by swapping the endpoint (e.g.
`https://<account_id>.r2.cloudflarestorage.com`) and credentials.

## Common tasks

**Issuing a presigned download URL** (`Presigner`, implemented by
`S3UrlSigner` for S3-compatible APIs such as AWS S3, R2, and MinIO):

```ts
import { S3UrlSigner } from "@tknf/oven/storage";

const signer = new S3UrlSigner({
  endpoint: "https://s3.us-east-1.amazonaws.com",
  bucket: "uploads",
  accessKeyId: env.S3_ACCESS_KEY_ID,
  secretAccessKey: env.S3_SECRET_ACCESS_KEY,
});

const url = await signer.presignGet("reports/2026-07.pdf", 300); // expires in 5 minutes
```

For GCS, `GcsUrlSigner` issues V4 (`GOOG4-RSA-SHA256`) signed URLs, signed
with a service account's RSA private key via Web Crypto (no third-party JWT
library). `clientEmail`/`privateKeyPem` are the `client_email`/`private_key`
fields of a downloaded service account JSON key:

```ts
import { GcsUrlSigner } from "@tknf/oven/storage";

const signer = new GcsUrlSigner({
  bucket: "uploads",
  clientEmail: env.GCS_CLIENT_EMAIL, // service account JSON key's "client_email"
  privateKeyPem: env.GCS_PRIVATE_KEY, // service account JSON key's "private_key"
});

const url = await signer.presignGet("reports/2026-07.pdf", 300); // expires in 5 minutes (1..604800s)
```

**Uploading large objects in one `put` call** — the remote adapters below switch to a
multi-request upload API once a `put` body crosses a threshold (100 MiB for
known-size bodies, or 5 MiB for unknown-length streams on `R2Storage`), and the
protocol and streaming story differ per backend, so pick the adapter with your
upload shape in mind:

- **`S3Storage`** buffers a `ReadableStream` fully into memory first (SigV4
  signing needs the whole body up front — see the class doc). Set `maxBytes`
  to reject and cancel an oversized stream as soon as its running byte count
  crosses the cap, before signing or sending. The cap bounds accepted bytes,
  not total memory: producer chunks and buffering/signing copies still consume
  space. With no cap, streams remain unbounded. Once the
  buffered size is known, switches a `Blob`/`ArrayBuffer` above 100 MiB to
  S3's Multipart Upload API (`CreateMultipartUpload`/`UploadPart`/
  `CompleteMultipartUpload`, aborting via `AbortMultipartUpload` on failure).
  Completion XML escapes opaque ETags. Cleanup is best-effort: HTTP failures
  other than 404 and transport failures emit a `console.warn` without keys,
  upload IDs, or response bodies; the original upload error still propagates.
  Monitor these warnings and configure incomplete-upload lifecycle cleanup on
  the bucket. The UploadId reader expects the canonical `<UploadId>value</UploadId>`
  response form; arbitrary XML extensions such as attributes or namespace prefixes
  on that element are not supported.
- **`GoogleCloudStorage`** switches a `Blob`/`ArrayBuffer` above 100 MiB to
  GCS's resumable upload protocol (initiate, then PUT fixed-size chunks to
  the returned session URI, canceling the session on failure — mirroring
  `S3Storage`'s `AbortMultipartUpload` on failure). A `ReadableStream` always
  stays on the simple `uploadType=media` upload, passed through to `fetch`
  unbuffered with `duplex: "half"` for Node compatibility, regardless of size
  — this is the one adapter where a stream never triggers the large-object
  path. Configure `maxBytes` to bound upload byte size (failing streams
  on the fly without full buffering) and `timeoutMs` for HTTP timeouts.
- **`R2Storage`** (under `@tknf/oven/cloudflare`) handles each body type by how
  much size information is available:
  - **`Blob`/`File`/`ArrayBuffer`:** pass `File`/`Blob` directly rather than
    calling `.stream()`. Known-size bodies go straight to `bucket.put` up to
    100 MiB and slice into 100 MiB Multipart Upload parts above 100 MiB without
    stream buffering.
  - **Known-length `ReadableStream`** (`Request`/`Response` body with
    `Content-Length`, or the readable half of a `FixedLengthStream`): passed
    straight to `bucket.put` without JavaScript buffering (up to R2's ~5 GiB
    single-put limit; use `MultipartUploader` for larger known-length streams).
  - **Unknown-length `ReadableStream`:** falls back to O(n) chunking in 5 MiB
    parts (holding at most one full part in memory at a time), using a single
    `bucket.put` up to 5 MiB and R2's Multipart Upload API above 5 MiB (up to
    ~48.8 GiB across R2's 10,000-part limit).

None of this changes the call site — `storage.put(key, data, contentType)`
looks the same either way.

### Client-driven multipart uploads

Use the separate `MultipartUploader` interface when creation, each part,
completion, and cancellation happen in separate HTTP requests. This is the
shared capability chosen for this use case; `Storage` remains
`put`/`get`/`delete`, and `R2Storage.put()` keeps its automatic multipart behavior.
The capability and its plain-data types are exported from `@tknf/oven/storage`:

| Method | Result |
| --- | --- |
| `createMultipartUpload(key, contentType)` | `MultipartUpload`: `{ key, uploadId }` |
| `uploadPart(upload, partNumber, body)` | `UploadedPart`: `{ partNumber, etag }` |
| `completeMultipartUpload(upload, parts)` | `MultipartUploadResult`: `{ size }`, the final stored object size in bytes |
| `abortMultipartUpload(upload)` | `void` after discarding pending parts |

```ts
import { R2Storage } from "@tknf/oven/cloudflare";
import type { MultipartUpload, MultipartUploader, UploadedPart } from "@tknf/oven/storage";

const uploader: MultipartUploader = new R2Storage(env.UPLOADS);

// Creation request: return this plain object to the client.
const upload: MultipartUpload = await uploader.createMultipartUpload(
  "uploads/video.mp4", "video/mp4",
);

// Each part request: reuse the reference, including with a new R2Storage instance.
// `body` is that request's Blob, ArrayBuffer, or non-null ReadableStream.
const part: UploadedPart = await uploader.uploadPart(upload, 1, body);

// Completion request: the client sends the collected, current part metadata.
const result = await uploader.completeMultipartUpload(upload, [part]);
// result.size is the backend-confirmed byte count, for comparison with the
// declared size or an application limit. The object is already stored here.

// For cancellation, call this instead of completion:
// await uploader.abortMultipartUpload(upload);
```

The client retains `{ key, uploadId }` and every `{ partNumber, etag }` across
requests. Upload parts with positive integer numbers and complete with a
nonempty list in ascending order without duplicates. Re-uploading a part
number replaces it; retain the latest returned ETag as an opaque value.
Only the selected parts become the object at completion, overwriting any
existing object at that key. Creation and abort leave an existing object intact.
Completion returns `MultipartUploadResult` with `size`, the finalized object's
byte count from the backend, never a client-declared size. R2 maps this value
from the object returned by `complete()`; `InMemoryStorage` uses the byte length
of the assembled selected parts. Replaced or omitted parts do not contribute.
Applications can compare the result with a declared size or total-size limit,
but this check happens after the object is published. Applications own handling
of mismatches and any cleanup; this result does not enforce a pre-upload limit.
The existing `Storage.put()` and `abortMultipartUpload()` still resolve to void.

`R2Storage` resumes the R2 upload for each operation and passes part bodies
directly to the binding. Follow R2's part-size/count constraints: normally use
equal-sized parts of at least 5 MiB (for example, 10 MiB), with a smaller final
part allowed and no more than 10,000 parts. See the
[R2 multipart guide](https://developers.cloudflare.com/r2/api/workers/workers-multipart-usage/)
and [upload limits](https://developers.cloudflare.com/r2/objects/upload-objects/#multipart-upload-details).
Errors propagate without automatic retries or aborts; the caller can retry a
failed step or explicitly abort. Do not assume a reference is still active,
or that complete/abort races or repeated completion succeed.

For unit tests, inject one `InMemoryStorage` instance as `Storage & MultipartUploader`.
It retains pending uploads on that instance, accepts small test parts, validates
upload references and completion metadata, and exposes the assembled bytes via
`get()`. Its ETags are opaque test identifiers, not content hashes. It buffers
all parts and does not simulate R2 size/count limits, expiry, or provider error
types. Use R2 binding integration tests for those backend behaviors.
`S3Storage`, `GoogleCloudStorage`, and `FileStorage` do not implement this capability.

### Serving files safely over HTTP (`storageResponse`)

Use `storageResponse(c, storage, key, options?)` from `@tknf/oven/storage`
when serving stored objects from a Hono route instead of constructing a raw
`Response` manually:

```ts
import { storageResponse } from "@tknf/oven/storage";

app.get("/files/:key", (c) =>
  storageResponse(c, storage, c.req.param("key"), {
    disposition: "inline",
    filename: "report.pdf",
    cacheControl: "private, max-age=300",
  }),
);
```

- **Security headers & disposition:** `X-Content-Type-Options: nosniff` is set
  on every response (`200`, `206`, `304`, `404`, `416`). `Content-Disposition`
  defaults to `"attachment"`; `filename` is stripped of directory segments,
  control/BiDi characters, and leading dots, with RFC 5987 `filename*` encoding
  for non-ASCII names.
- **Safe `inline` allowlisting:** `disposition: "inline"` takes effect only when
  the resolved `Content-Type` matches `options.inlineTypes`
  (`DEFAULT_SAFE_INLINE_TYPES` by default) and never applies to active-content
  types (`image/svg+xml`, `text/html`, `application/xhtml+xml`, `text/xml`,
  `application/xml`, `*+xml`, `*+html`, or JavaScript MIME types).
- **Conditional GET & byte `Range`:** uses optional `size`, `etag`, and
  `lastModifiedMs` from `StorageObject` (populated automatically by
  `InMemoryStorage`, `S3Storage`, `GoogleCloudStorage`, `R2Storage`, and
  `FileStorage`) or `options` overrides to handle `If-None-Match` /
  `If-Modified-Since` (`304 Not Modified` via `freshWhen`) and single-byte
  `Range` / `If-Range` requests (`206 Partial Content` / `416 Range Not Satisfiable`).
  Unused upstream streams on `HEAD`, `304`, and `416` are canceled automatically.

**Reading and writing a KV entry with a TTL:**

```ts check
import { InMemoryKeyValueStore } from "@tknf/oven/kv";

const store = new InMemoryKeyValueStore();

await store.set("rate-limit:user-1", "3", 60); // cleaned up after ~60s
const value = await store.get("rate-limit:user-1"); // "3", or null once expired/missing
await store.delete("rate-limit:user-1");
```

**Toggling a global feature flag with `FeatureFlags`:**

```ts
import { FeatureFlags } from "@tknf/oven/kv";

const flags = new FeatureFlags(store); // any KeyValueStore

await flags.enable("beta-dashboard");
if (await flags.enabled("beta-dashboard")) {
  // ...
}
await flags.disable("beta-dashboard"); // writes "0", distinct from "never configured"
await flags.remove("beta-dashboard"); // back to unconfigured (enabled() -> false)
```

**Caching a computed value with `Cache#remember`:**

```ts
import { Cache } from "@tknf/oven/cache";

const cache = new Cache(store); // any KeyValueStore

const report = await cache.remember("report:2026-07", 300, async () => {
  return computeExpensiveReport(); // only runs on a cache miss
});
```

Add stale-while-revalidate to serve a stale value while recomputing in the
background (requires `ttlSeconds`):

```ts
const report = await cache.remember(
  "report:2026-07",
  300,
  () => computeExpensiveReport(),
  { staleWhileRevalidateSeconds: 60, waitUntil: c.executionCtx.waitUntil.bind(c.executionCtx) },
);
```

## Gotchas / Security notes

- **Multipart references do not authorize uploads.** Authenticate each endpoint,
  validate client JSON and part metadata, and bind the key/upload ID to the
  authorized user or tenant on every step. Enforce per-request and total upload
  limits in the application; the capability does not track quotas. For
  cookie-authenticated browser uploads, send `X-CSRF-Token` and apply a separate
  request-body limit. Arrange cleanup for abandoned uploads using the backend's
  lifecycle policy or explicit aborts.
- **Sanitize user-supplied `Storage`/`KeyValueStore` keys yourself.**
  Neither abstraction rejects `..` or path separators in a key by default.
  `S3Storage`/`S3UrlSigner`/`GcsUrlSigner` reject `..` path segments
  internally (to stop bucket-prefix traversal through their signing/URL
  logic), `UpstashRedisStore` rejects `"."` and `".."` keys, `FileStorage`
  rejects keys that resolve outside its root (including symlinks) or end with
  the `.oven-meta.json` sidecar suffix, and `FileKeyValueStore` encodes keys
  before using them as file names. These are backend-specific safety nets, not
  a substitute for validating input at the application boundary — apply the same
  discipline to every `KeyValueStore` key.
- **`storageResponse` does not authorize requests or allow active inline content.**
  Authorize the caller and sanitize user-derived keys before calling
  `storageResponse(c, storage, key, options?)`. Even if `inlineTypes` includes
  wildcards such as `"image/*"` or explicitly lists `"image/svg+xml"` or
  `"text/html"`, `storageResponse` forces active-content MIME types back to
  `"attachment"`. `Range` handling streams slices without full buffering when
  `StorageObject#size` is known (all built-in adapters populate it unless an
  HTTP backend returned a compressed `Content-Encoding` payload where
  `Content-Length` reflects compressed bytes); custom `Storage` adapters (or
  compressed HTTP objects) that omit `size` fall back to buffering in memory
  for `GET` single-range requests, while unknown-size `HEAD` requests ignore
  `Range` and invalid `Range` syntax fails `416` without buffering. `416`
  responses emit only `X-Content-Type-Options: nosniff` and `Content-Range`
  (no `Cache-Control`, `Content-Disposition`, or `Content-Type` leakage).
- **`Cache` values must be JSON-serializable, and `null`/`undefined` can't
  be cached.** `put` throws if `JSON.stringify` would produce `undefined`.
  `remember`'s `compute` returning `null`/`undefined` is not stored — the
  value is handed back as-is and recomputed on the next call.
- **Don't toggle stale-while-revalidate on and off for the same cache key.**
  Enabling `options` changes the stored shape to an envelope
  (`{ value, freshUntil, staleUntil? }`); a plain JSON value read back under
  SWR mode is treated as a miss and overwritten, and once a key is in envelope
  format it stays there. Stale values are bounded by a hard `staleUntil`
  deadline (`ttlSeconds + staleWhileRevalidateSeconds`), even when
  revalidation fails repeatedly, while `Cache#get` treats corrupt JSON as a
  cache miss (`null`).
- **`CacheControl#use` downgrades shared directives when `Set-Cookie` is present.**
  Any `public` or `s-maxage` directive is rewritten to `private` and non-private
  `CDN-Cache-Control` headers are suppressed when `Set-Cookie` appears on the
  response. Register `cacheControl.use` outside cookie-setting middleware such as
  `SessionAccessor#register` so it observes `Set-Cookie` after `next()`.
- **`FeatureFlags#enabled` is fail-closed** — any stored value other than
  `"1"` (unset, `"0"`, or anything unexpected) reads as disabled. If the
  underlying store throws, that error propagates to the caller rather than
  being swallowed into "disabled".
- **`InMemoryStorage`/`InMemoryKeyValueStore` are for development and
  tests only** — nothing is persisted, and state is lost on restart.
- **The DB-backed `{Pg,SQLite,MySql}DatabaseKeyValueStore` adapters don't
  run background GC.** An expired row is only deleted incidentally, on the
  next `get` that happens to hit it — nothing sweeps rows nobody reads
  again. Schedule `{Pg,SQLite,MySql}PruneExpiredRecordsJob`
  (`@tknf/oven/jobs`) to actually clear expired rows out of the table; see
  [Jobs](./jobs.md#common-tasks).
- **Keep S3/GCS credentials out of source.** `S3Storage`/`S3UrlSigner` take
  `accessKeyId`/`secretAccessKey` as plain constructor values, and
  `GoogleCloudStorage` takes a `tokenProvider` callback — source these from
  your platform's secret store (e.g. Worker secrets), not from checked-in
  config. `GoogleCloudStorage` does no key management or JWT signing
  itself; obtaining and refreshing the token is your application's job.
  `GcsUrlSigner`'s `privateKeyPem` is equally sensitive (it can sign a
  download URL for anything in the bucket) — same rule applies.

## See also

- [Concepts](./concepts.md) — the constructor-injection convention shared
  across `Storage`/`KeyValueStore`/`Cache` and the rest of oven.
- [Sessions](./sessions.md) — `SessionStorage` follows the same
  backend-independent, constructor-injected pattern (and some session
  backends are themselves built on `KeyValueStore`).
- [Jobs](./jobs.md) — `{Pg,SQLite,MySql}PruneExpiredRecordsJob` GCs expired
  rows out of a DB-backed `KeyValueStore`/`SessionStorage` table.
- [Security](./security.md) — secret/key handling conventions shared across
  oven (`SECURITY.md` covers the storage-key sanitization requirement in
  full).
