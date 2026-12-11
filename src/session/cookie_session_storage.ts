/**
 * A signed-cookie `SessionStorage`. Stores session data directly in the cookie value
 * (no server-side storage needed — the idea that "the cookie itself is the trusted
 * source of information").
 *
 * Signing uses HMAC-SHA256 (Web Crypto, so it does not depend on Node's `crypto`
 * module and runs as-is on Cloudflare Workers). `secrets: string[]` supports key
 * rotation: signing always uses the first key (`secrets[0]`), while verification
 * tries every key in order. This means that right after rotating keys, sessions for
 * users whose cookie was signed with an older key are not invalidated.
 *
 * Tampered values, signature mismatches, or JSON that fails to parse are treated as an
 * **empty session** rather than throwing (per the `SessionStorage.get` contract).
 *
 * `Session.id` is always an empty string. The cookie itself is the data, so there is
 * no indirection of "look up an ID to fetch data from somewhere".
 *
 * **Important constraints (made explicit rather than left as tribal knowledge)**:
 * - Signing prevents tampering and impersonation but is **not encryption**. The
 *   session data (`session.data`) is only Base64URL-encoded and can be read as
 *   plaintext by anyone with access to the browser, a proxy, or DevTools. Do not put
 *   secrets such as passwords or tokens into a session using this backend (if secret
 *   values are needed, use `KeyValueSessionStorage` / `SQLiteDatabaseSessionStorage` /
 *   `PgDatabaseSessionStorage` and keep only the id in the cookie). The **one
 *   intentional exception** is the CSRF secret (the value `csrf.ts` stores in the
 *   session under `SESSION_SECRET_KEY`); see the module JSDoc in `csrf.ts` for why this
 *   exception is allowed.
 * - The entire payload must fit in a single cookie value, so data exceeding the
 *   browser's cookie size limit (typically around 4KB per entry) cannot be stored. If
 *   it is exceeded, the `Set-Cookie` is ignored or truncated by the browser, and the
 *   next `get` fails to restore it (falling back to an empty session). For use cases
 *   that might accumulate large amounts of session data, choose
 *   `KeyValueSessionStorage` / `SQLiteDatabaseSessionStorage` /
 *   `PgDatabaseSessionStorage` instead.
 */
import { decodeBase64Url, encodeBase64Url } from "../support/base64url.js";
import { deriveHmacKey, HMAC_ALGORITHM, importHmacKey } from "../support/hmac.js";
import { warnWeakSecrets } from "../support/secret_strength_warning.js";
import type { SessionData } from "./session.js";
import { isSessionData, Session } from "./session.js";
import type { SessionCookieOptions, SessionLifetimeOptions } from "./session_storage.js";
import { SessionStorage } from "./session_storage.js";

export type CookieSessionStorageOptions = SessionCookieOptions & {
	/**
	 * List of signing secrets. At least one is required. Signing always uses the
	 * first entry; verification tries every entry. Use high-entropy random values
	 * equivalent to 32 bytes — low-entropy values such as human-chosen passphrases
	 * are vulnerable to brute-force and must not be used.
	 */
	secrets: string[];
	/**
	 * Idle expiry in seconds, checked by the server: a cookie not re-issued
	 * within this time is treated as empty. Re-issued on every `commit`, which
	 * `SessionAccessor` runs only when the session changed. When omitted (and
	 * `absoluteTimeoutSeconds` is omitted), the signed payload has no expiry.
	 */
	ttlSeconds?: number;
} & SessionLifetimeOptions;

/**
 * Prefix of the signed format that carries issue and expiry times. Cookies
 * without it use the legacy format (`payload.signature`, no times), which
 * this class still reads.
 */
const VERSION_PREFIX = "v1.";

type VerifiedCookie = { data: SessionData; issuedAt: number | undefined; legacy: boolean };

type ExpiringPayload = { d: SessionData; iat: number; exp: number | null };

const isExpiringPayload = (value: unknown): value is ExpiringPayload =>
	typeof value === "object" &&
	value !== null &&
	"d" in value &&
	"iat" in value &&
	"exp" in value &&
	isSessionData(value.d) &&
	typeof value.iat === "number" &&
	(value.exp === null || typeof value.exp === "number");

export class CookieSessionStorage extends SessionStorage {
	private readonly secrets: string[];
	private readonly ttlMs: number | undefined;
	private readonly absoluteTimeoutMs: number | undefined;
	/** Issue time of each session restored from a `v1.` cookie, kept across commits. */
	private readonly issuedAtBySession = new WeakMap<Session, number>();

	constructor(options: CookieSessionStorageOptions) {
		const { secrets, ttlSeconds, absoluteTimeoutSeconds, ...cookieOptions } = options;
		super(cookieOptions);

		if (secrets.length === 0) {
			throw new Error("CookieSessionStorage requires at least one secret");
		}
		warnWeakSecrets(secrets, "CookieSessionStorage");
		this.secrets = secrets;
		if (ttlSeconds !== undefined && (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0)) {
			throw new Error("CookieSessionStorage: ttlSeconds must be a positive number");
		}
		this.ttlMs = ttlSeconds === undefined ? undefined : ttlSeconds * 1000;
		this.absoluteTimeoutMs = this.resolveAbsoluteTimeoutMs(absoluteTimeoutSeconds);
	}

	/** Whether this storage writes the `v1.` format with issue and expiry times. */
	private get expires(): boolean {
		return this.ttlMs !== undefined || this.absoluteTimeoutMs !== undefined;
	}

	/**
	 * Restores the session. A `v1.` cookie whose expiry has passed is treated as
	 * empty. When expiry is configured, a legacy cookie (no times) is accepted
	 * once for migration: the session is marked for re-issue, so the response
	 * replaces it with a `v1.` cookie whose lifetime starts now.
	 */
	async get(cookieHeader: string | null): Promise<Session> {
		const raw = this.readSessionCookie(cookieHeader);
		if (!raw) return new Session("");

		const verified = await this.verify(raw);
		if (verified === null) return new Session("");
		const session = new Session("", verified.data);
		if (verified.issuedAt !== undefined) {
			this.issuedAtBySession.set(session, verified.issuedAt);
		}
		if (verified.legacy && this.expires) session.regenerate();
		return session;
	}

	/**
	 * Ignores `session.needsRegeneration`: there is no server-side notion of an ID
	 * (the cookie itself is the payload), so there is nothing to rotate. `regenerate()`
	 * still marks the session dirty, so calling it naturally results in a freshly
	 * signed payload being reissued.
	 */
	async commit(session: Session): Promise<string> {
		if (session.isDestroyed) return this.buildDestroyCookie();
		if (!this.expires) return this.buildCommitCookie(await this.sign(session.data));

		const now = Date.now();
		const issuedAt = session.needsRegeneration ? now : (this.issuedAtBySession.get(session) ?? now);
		const expiries = [
			this.ttlMs === undefined ? undefined : now + this.ttlMs,
			this.absoluteTimeoutMs === undefined ? undefined : issuedAt + this.absoluteTimeoutMs,
		].filter((value) => value !== undefined);
		const payload: ExpiringPayload = {
			d: session.data,
			iat: issuedAt,
			exp: expiries.length === 0 ? null : Math.min(...expiries),
		};
		return this.buildCommitCookie(await this.sign(payload, VERSION_PREFIX));
	}

	/**
	 * There is no server-side notion of an id for this backend (the cookie itself is
	 * the payload), so destroying it is just marking `session` destroyed and returning
	 * an empty value plus a `Max-Age=0` cookie. Marking `session` destroyed (see
	 * `Session.markDestroyed`) still matters here: it keeps `SessionAccessor` from
	 * re-committing the same instance after `destroy` if it was also mutated earlier in
	 * the same request.
	 */
	async destroy(session: Session): Promise<string> {
		session.markDestroyed();
		return this.buildDestroyCookie();
	}

	/**
	 * Builds the cookie value as `<prefix>payload.<base64url signature>`, always
	 * signing with the first key. The prefix is part of the signed bytes, so a
	 * `v1.` payload cannot be replayed as a legacy one or the other way round. A
	 * `v1.` cookie is signed with a key derived from the secret for sessions only
	 * (HKDF-SHA256), so another oven class's signature never verifies here; a
	 * legacy cookie uses the secret directly.
	 */
	private async sign(value: unknown, prefix = ""): Promise<string> {
		const payload = encodeBase64Url(new TextEncoder().encode(JSON.stringify(value)));
		const signed = `${prefix}${payload}`;
		// The constructor rejects `secrets.length === 0`, so the first element always exists.
		const key =
			prefix === VERSION_PREFIX
				? await deriveHmacKey(this.secrets[0], "session")
				: await importHmacKey(this.secrets[0]);
		const signature = await crypto.subtle.sign(
			HMAC_ALGORITHM.name,
			key,
			new TextEncoder().encode(signed),
		);
		return `${signed}.${encodeBase64Url(new Uint8Array(signature))}`;
	}

	/**
	 * Verifies a cookie value and extracts the session data. Tries each entry in
	 * `secrets` in order. Returns `null` on malformed input, no matching key,
	 * corrupted JSON, or an expired `v1.` payload.
	 */
	private async verify(value: string): Promise<VerifiedCookie | null> {
		const separatorIndex = value.lastIndexOf(".");
		if (separatorIndex === -1) return null;

		const signed = value.slice(0, separatorIndex);
		const legacy = !signed.startsWith(VERSION_PREFIX);
		const payload = legacy ? signed : signed.slice(VERSION_PREFIX.length);
		if (payload.includes(".")) return null;
		const signatureBase64 = value.slice(separatorIndex + 1);
		const payloadBytes = new TextEncoder().encode(signed);

		let signature: Uint8Array<ArrayBuffer>;
		try {
			signature = decodeBase64Url(signatureBase64);
		} catch {
			return null;
		}

		for (const secret of this.secrets) {
			const key = legacy ? await importHmacKey(secret) : await deriveHmacKey(secret, "session");
			const valid = await crypto.subtle.verify(HMAC_ALGORITHM.name, key, signature, payloadBytes);
			if (!valid) continue;

			let parsed: unknown;
			try {
				parsed = JSON.parse(new TextDecoder().decode(decodeBase64Url(payload)));
			} catch {
				return null;
			}
			if (legacy) {
				return isSessionData(parsed) ? { data: parsed, issuedAt: undefined, legacy } : null;
			}
			if (!isExpiringPayload(parsed)) return null;
			if (parsed.exp !== null && parsed.exp <= Date.now()) return null;
			return { data: parsed.d, issuedAt: parsed.iat, legacy };
		}

		return null;
	}
}
