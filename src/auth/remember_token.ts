/**
 * Token issuance and verification for "remember me" (keeping a login state alive).
 *
 * **Why the selector/validator scheme is used**: if the cookie value were a
 * single plain random token, the store would have to hold either "the token
 * itself" or "a hash of the token". The former lets an attacker reuse the
 * token directly the moment the store leaks; the latter cannot narrow the
 * lookup to a single candidate via `store.get` (a hash cannot be reversed into
 * its key), requiring a full scan. The selector/validator scheme splits the
 * cookie value into two parts, `${selector}.${validator}`: `selector` is kept
 * in plaintext and used as the store lookup key (`${prefix}${selector}`), while
 * only the hash (SHA-256) of `validator` is stored. This achieves both:
 * - store lookup stays an O(1) `get` by `selector`
 * - even if the store alone leaks, the cookie cannot be reused (impersonation)
 *   unless the plaintext `validator` can be recovered from the leaked hash
 *
 * The token is **rotated on every use** (on a successful `consume`, the old
 * `selector`'s store entry is deleted and a new token is reissued). This is
 * standard practice for reducing the risk of interception/replay by never
 * having the same token sent repeatedly over the network.
 *
 * A `validator` hash mismatch means an incorrect `validator` was presented for
 * a legitimate `selector`, which can also be a sign of cookie theft or brute
 * force. Rather than just returning `null`, that store entry itself is also
 * invalidated (treated the same as expiry), making a token unusable again
 * after even a single mismatch.
 */
import type { Context, Env } from "hono";
import type { CookieOptions } from "hono/utils/cookie";
import { decodeBase64Url } from "../support/base64url.js";
import { constantTimeEqual } from "../support/constant_time.js";
import { CookieAccessor } from "../support/cookie.js";
import {
	warnInsecureCookieInProduction,
	warnInsecureCookieOverHttps,
} from "../support/cookie_security_warning.js";
import type { KeyValueStore } from "../kv/key_value_store.js";
import { constantTimeStringEqual, deriveCredentialStamp } from "./credential_stamp.js";
import {
	hashValidator,
	randomToken,
	SELECTOR_BYTE_LENGTH,
	VALIDATOR_BYTE_LENGTH,
} from "./selector_validator.js";

export type RememberTokenOptions = {
	/** The `KeyValueStore` that stores the token hash. */
	store: KeyValueStore;
	/** Token validity period in seconds. Default 30 days (`2_592_000`). */
	ttlSeconds?: number;
	/** Cookie name. Default `"remember_token"`. */
	cookieName?: string;
	/** Store key prefix. Default `"remember:"`. */
	prefix?: string;
	/**
	 * Cookie attributes. Defaults to `path: "/"`, `httpOnly: true`,
	 * `sameSite: "Lax"`, `maxAge: ttlSeconds`. `secure` has no default (the same
	 * policy as `session.ts`; in production, the caller should explicitly set
	 * `true`). Values specified here override all defaults. Prefer a `__Host-`
	 * cookie name in HTTPS production when sibling subdomains are untrusted.
	 */
	cookie?: CookieOptions;
	/**
	 * Optional callback returning a credential fingerprint (for example, the
	 * user's password hash or security stamp). Digested with SHA-256 before
	 * storage and verified on `consume`, so a password change or security-stamp
	 * rotation invalidates outstanding remember tokens automatically.
	 */
	fingerprint?: (
		identity: string,
	) => string | null | undefined | Promise<string | null | undefined>;
	/**
	 * Grace window in seconds after selector rotation during which a concurrent
	 * request presenting the just-rotated selector still authenticates cleanly
	 * without deleting the newly issued cookie. Defaults to `10` seconds. Pass
	 * `0` to reject any reuse immediately after rotation.
	 */
	rotationGraceSeconds?: number;
};

/** Options accepted by {@link RememberToken.issue}. */
export type RememberTokenIssueOptions = {
	/**
	 * Optional raw credential stamp (for example, a password hash or security
	 * stamp). Hashed with SHA-256 before storage and preserved across token
	 * rotations; verified on `consume` when `expectedStamp` is supplied.
	 */
	stamp?: string;
};

/** Options accepted by {@link RememberToken.consume}. */
export type RememberTokenConsumeOptions = {
	/**
	 * Optional callback returning the identity's current credential stamp.
	 * Verified in constant time against the hashed stamp persisted at `issue`
	 * time BEFORE rotating the token; missing stored stamps, nullish/empty
	 * values, or mismatches immediately revoke the token (and grace entry) and
	 * clear the cookie without rotating.
	 */
	expectedStamp?: (
		identity: string,
	) => string | null | undefined | Promise<string | null | undefined>;
};

/** The value stored in the store. Holds only hashes; plaintext `validator`, fingerprints, and stamps are never stored. */
type StoredToken = {
	identity: string;
	validatorHash: string;
	/**
	 * The exact expiry time (Unix milliseconds). A TTL is also passed to
	 * `store.set`, but per `key_value_store.ts`'s contract, the exact expiry
	 * check is performed against this absolute time.
	 */
	expiresAt: number;
	/** Revocation epoch at issuance, compared against `${prefix}epoch:<identityHash>` on `consume`. */
	epoch?: string;
	/** SHA-256 digest of the configured `fingerprint(identity)` at issuance. */
	fingerprintHash?: string;
	/** SHA-256 digest of the `stamp` supplied at issuance (`Guard#login` / `issue(..., { stamp })`). */
	stampHash?: string;
	/** Grace expiry timestamp (Unix milliseconds) for recently rotated entries. */
	graceUntil?: number;
};

const DEFAULT_TTL_SECONDS = 30 * 24 * 60 * 60;
const DEFAULT_COOKIE_NAME = "remember_token";
const DEFAULT_PREFIX = "remember:";
const DEFAULT_ROTATION_GRACE_SECONDS = 10;
const EPOCH_BYTE_LENGTH = 16;

/** Validates the raw value read back from the store as a `StoredToken` and returns it. Returns `null` if malformed. */
const parseStoredToken = (raw: string | null): StoredToken | null => {
	if (!raw) return null;

	try {
		const parsed: unknown = JSON.parse(raw);
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			"identity" in parsed &&
			"validatorHash" in parsed &&
			"expiresAt" in parsed &&
			typeof parsed.identity === "string" &&
			typeof parsed.validatorHash === "string" &&
			typeof parsed.expiresAt === "number"
		) {
			const record = parsed as Record<string, unknown>;
			const epoch = typeof record.epoch === "string" ? record.epoch : undefined;
			const fingerprintHash =
				typeof record.fingerprintHash === "string" ? record.fingerprintHash : undefined;
			const stampHash = typeof record.stampHash === "string" ? record.stampHash : undefined;
			const graceUntil = typeof record.graceUntil === "number" ? record.graceUntil : undefined;
			if ("epoch" in record && record.epoch !== undefined && epoch === undefined) return null;
			if (
				"fingerprintHash" in record &&
				record.fingerprintHash !== undefined &&
				fingerprintHash === undefined
			) {
				return null;
			}
			if ("stampHash" in record && record.stampHash !== undefined && stampHash === undefined) {
				return null;
			}
			if ("graceUntil" in record && record.graceUntil !== undefined && graceUntil === undefined) {
				return null;
			}
			return {
				identity: parsed.identity,
				validatorHash: parsed.validatorHash,
				expiresAt: parsed.expiresAt,
				...(epoch !== undefined ? { epoch } : {}),
				...(fingerprintHash !== undefined ? { fingerprintHash } : {}),
				...(stampHash !== undefined ? { stampHash } : {}),
				...(graceUntil !== undefined ? { graceUntil } : {}),
			};
		}
		return null;
	} catch {
		return null;
	}
};

/** Strict Base64URL character class enforced on cookie `selector` values to prevent key-namespace injection. */
const BASE64URL_SELECTOR_RE = /^[A-Za-z0-9_-]+$/;

/**
 * Splits a cookie value `${selector}.${validator}`. Returns `null` if the separator
 * is missing, `selector` contains characters outside Base64URL, or `validator` is empty.
 */
const splitCookieValue = (value: string): { selector: string; validator: string } | null => {
	const separatorIndex = value.indexOf(".");
	if (separatorIndex <= 0) return null;

	const selector = value.slice(0, separatorIndex);
	const validator = value.slice(separatorIndex + 1);
	if (!BASE64URL_SELECTOR_RE.test(selector) || validator.length === 0) {
		return null;
	}

	return { selector, validator };
};

/**
 * Issues, verifies, and revokes remember-me (login-state-persistence) tokens.
 * `issue`/`consume`/`forget`/`forgetAll` are all declared as arrow-function class fields
 * because they may be passed by reference from handlers/`Guard`.
 */
export class RememberToken<E extends Env> {
	private readonly store: KeyValueStore;
	private readonly ttlSeconds: number;
	private readonly prefix: string;
	private readonly cookie: CookieAccessor;
	/** Whether the cookie is set with `Secure` (for `warnInsecureCookieOverHttps`). */
	private readonly secureCookie: boolean;
	private readonly fingerprint?: RememberTokenOptions["fingerprint"];
	private readonly rotationGraceSeconds: number;

	constructor(options: RememberTokenOptions) {
		this.store = options.store;
		this.ttlSeconds = options.ttlSeconds ?? DEFAULT_TTL_SECONDS;
		this.prefix = options.prefix ?? DEFAULT_PREFIX;
		this.fingerprint = options.fingerprint;

		const graceSeconds = options.rotationGraceSeconds ?? DEFAULT_ROTATION_GRACE_SECONDS;
		if (!Number.isFinite(graceSeconds) || graceSeconds < 0) {
			throw new RangeError(
				"RememberToken: rotationGraceSeconds must be a non-negative finite number",
			);
		}
		this.rotationGraceSeconds = graceSeconds;

		const cookieOptions: CookieOptions = {
			path: "/",
			httpOnly: true,
			sameSite: "Lax",
			maxAge: this.ttlSeconds,
			...options.cookie,
		};
		warnInsecureCookieInProduction(cookieOptions.secure, "RememberToken");
		this.secureCookie = cookieOptions.secure === true;
		this.cookie = new CookieAccessor({
			name: options.cookieName ?? DEFAULT_COOKIE_NAME,
			options: cookieOptions,
		});
	}

	private readonly epochKey = async (identity: string): Promise<string> =>
		`${this.prefix}epoch:${await hashValidator(identity)}`;

	private readonly issueWithStampHash = async (
		c: Context<E>,
		identity: string,
		stampHash?: string,
	): Promise<void> => {
		const selector = randomToken(SELECTOR_BYTE_LENGTH);
		const validator = randomToken(VALIDATOR_BYTE_LENGTH);
		const validatorHash = await hashValidator(validator);
		const expiresAt = Date.now() + this.ttlSeconds * 1000;

		const currentEpoch = await this.store.get(await this.epochKey(identity));
		let fingerprintHash: string | undefined;
		if (this.fingerprint) {
			const fp = await this.fingerprint(identity);
			if (fp === null || fp === undefined) {
				throw new Error("RememberToken#issue: fingerprint returned null or undefined");
			}
			fingerprintHash = await hashValidator(fp);
		}

		const stored: StoredToken = {
			identity,
			validatorHash,
			expiresAt,
			...(currentEpoch !== null ? { epoch: currentEpoch } : {}),
			...(fingerprintHash !== undefined ? { fingerprintHash } : {}),
			...(stampHash !== undefined ? { stampHash } : {}),
		};
		await this.store.set(`${this.prefix}${selector}`, JSON.stringify(stored), this.ttlSeconds);
		this.cookie.set(c, `${selector}.${validator}`);
		warnInsecureCookieOverHttps(this.secureCookie, c.req.url, "RememberToken");
	};

	/** Issues a new token for `identity`, saving it to the store and writing it to the cookie. */
	readonly issue = async (
		c: Context<E>,
		identity: string,
		options?: RememberTokenIssueOptions,
	): Promise<void> => {
		let stampHash: string | undefined;
		if (options?.stamp !== undefined) {
			if (typeof options.stamp !== "string" || options.stamp.length === 0) {
				throw new Error("RememberToken#issue: stamp must be a non-empty string");
			}
			stampHash = await deriveCredentialStamp(options.stamp);
		}
		const previousCookie = this.cookie.get(c);
		const previousParts = previousCookie ? splitCookieValue(previousCookie) : null;
		await this.issueWithStampHash(c, identity, stampHash);
		if (previousParts) {
			await this.store.delete(`${this.prefix}${previousParts.selector}`);
			if (this.rotationGraceSeconds > 0) {
				await this.store.delete(`${this.prefix}rotated:${previousParts.selector}`);
			}
		}
	};

	/**
	 * Verifies the cookie's token and, on success, returns `identity`. On
	 * success, the token is rotated (issuing a fresh token preserving any
	 * bound `stampHash`, keeping a short `rotationGraceSeconds` window for
	 * concurrent requests when enabled, and deleting the old `selector` entry).
	 *
	 * On failure (no cookie, malformed format, missing store entry, `validator`
	 * hash mismatch, revocation via `forgetAll`, `fingerprint` mismatch,
	 * `expectedStamp` mismatch, or expiry), returns `null`, invalidates the
	 * store entry (and grace entry), and deletes the cookie.
	 */
	readonly consume = async (
		c: Context<E>,
		options?: RememberTokenConsumeOptions,
	): Promise<string | null> => {
		const cookieValue = this.cookie.get(c);
		if (!cookieValue) return null;

		const parts = splitCookieValue(cookieValue);
		if (!parts) {
			this.cookie.delete(c);
			return null;
		}

		const key = `${this.prefix}${parts.selector}`;
		const graceKey = `${this.prefix}rotated:${parts.selector}`;
		let stored = parseStoredToken(await this.store.get(key));
		let isGrace = false;

		if (!stored && this.rotationGraceSeconds > 0) {
			stored = parseStoredToken(await this.store.get(graceKey));
			if (stored) isGrace = true;
		}

		if (!stored) {
			this.cookie.delete(c);
			return null;
		}

		const now = Date.now();
		const validatorHash = await hashValidator(parts.validator);
		let hashMatches: boolean;
		try {
			hashMatches = constantTimeEqual(
				decodeBase64Url(validatorHash),
				decodeBase64Url(stored.validatorHash),
			);
		} catch {
			hashMatches = false;
		}
		const notExpired = stored.expiresAt > now;
		const graceValid = !isGrace || (stored.graceUntil !== undefined && stored.graceUntil > now);

		const currentEpoch = await this.store.get(await this.epochKey(stored.identity));
		const epochValid =
			currentEpoch === null ||
			(stored.epoch !== undefined && constantTimeStringEqual(stored.epoch, currentEpoch));

		if (!hashMatches || !notExpired || !graceValid || !epochValid) {
			await this.store.delete(key);
			if (this.rotationGraceSeconds > 0) {
				await this.store.delete(graceKey);
			}
			this.cookie.delete(c);
			return null;
		}

		let fingerprintValid = true;
		if (this.fingerprint) {
			if (stored.fingerprintHash === undefined) {
				fingerprintValid = false;
			} else {
				const currentFingerprint = await this.fingerprint(stored.identity);
				if (currentFingerprint === null || currentFingerprint === undefined) {
					fingerprintValid = false;
				} else {
					const expectedFingerprintHash = await hashValidator(currentFingerprint);
					fingerprintValid = constantTimeStringEqual(
						stored.fingerprintHash,
						expectedFingerprintHash,
					);
				}
			}
		}

		let stampValid = true;
		if (options?.expectedStamp) {
			if (stored.stampHash === undefined) {
				stampValid = false;
			} else {
				const currentStamp = await options.expectedStamp(stored.identity);
				if (typeof currentStamp !== "string" || currentStamp.length === 0) {
					stampValid = false;
				} else {
					const expectedStampHash = await deriveCredentialStamp(currentStamp);
					stampValid = constantTimeStringEqual(stored.stampHash, expectedStampHash);
				}
			}
		}

		if (!fingerprintValid || !stampValid) {
			await this.store.delete(key);
			if (this.rotationGraceSeconds > 0) {
				await this.store.delete(graceKey);
			}
			this.cookie.delete(c);
			return null;
		}

		if (isGrace) {
			return stored.identity;
		}

		await this.issueWithStampHash(c, stored.identity, stored.stampHash);
		if (this.rotationGraceSeconds > 0) {
			const graceTtl = Math.max(1, Math.ceil(this.rotationGraceSeconds));
			const graceRecord: StoredToken = {
				...stored,
				graceUntil: now + this.rotationGraceSeconds * 1000,
			};
			await this.store.set(graceKey, JSON.stringify(graceRecord), graceTtl);
		}
		await this.store.delete(key);
		return stored.identity;
	};

	/** For logout on the current browser. Deletes both the store entry (including any grace entry) and the cookie. */
	readonly forget = async (c: Context<E>): Promise<void> => {
		const cookieValue = this.cookie.get(c);
		const parts = cookieValue ? splitCookieValue(cookieValue) : null;
		if (parts) {
			await this.store.delete(`${this.prefix}${parts.selector}`);
			if (this.rotationGraceSeconds > 0) {
				await this.store.delete(`${this.prefix}rotated:${parts.selector}`);
			}
		}

		this.cookie.delete(c);
	};

	/**
	 * Revokes every previously issued remember token for `identity` by advancing
	 * that identity's stored revocation epoch. Any token issued afterward receives
	 * the new epoch and stays valid.
	 */
	readonly forgetAll = async (identity: string): Promise<void> => {
		const nextEpoch = randomToken(EPOCH_BYTE_LENGTH);
		await this.store.set(await this.epochKey(identity), nextEpoch, this.ttlSeconds + 60);
	};
}
