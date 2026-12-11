/**
 * HMAC-SHA256 signed URLs. Used to generate and verify time-limited, one-time links such as
 * email verification and password reset links.
 *
 * `secrets: string[]` supports key rotation: signing always uses the first entry
 * (`secrets[0]`), while verification tries every entry in order (the same convention used by
 * `CookieSessionStorage` and `Encrypter`).
 *
 * **The origin is excluded from what gets signed**: the signed target is only
 * `url.pathname + "?" + url.searchParams.toString()` — it does not include `origin` (scheme +
 * host + port). Behind a reverse proxy, the internal hostname the server receives (e.g.
 * `http://localhost:8787`) often differs from the public hostname shown to users (e.g.
 * `https://example.com`); including origin in the signature would make the origin mismatch
 * between issuance and verification, making verification impossible. Query normalization is
 * kept consistent on both the signing and verification sides by routing through
 * `URLSearchParams#toString()` (comparing raw `search` strings directly could fail to match
 * due to percent-encoding variance, etc.).
 */
import { decodeBase64Url, encodeBase64Url } from "../support/base64url.js";
import { constantTimeEqual } from "../support/constant_time.js";
import { deriveHmacKey, HMAC_ALGORITHM, importHmacKey } from "../support/hmac.js";
import { warnWeakSecrets } from "../support/secret_strength_warning.js";

export type UrlSignerOptions = {
	/**
	 * List of signing keys. At least one is required. Signing uses the first entry;
	 * verification tries every entry. Use high-entropy random values equivalent to 32 bytes.
	 * Do not use low-entropy values such as human-chosen passphrases, which are vulnerable to
	 * brute-force attacks.
	 */
	secrets: string[];
	/**
	 * Signature format for new URLs. `"v1"` signs with a key derived from the secret for
	 * `UrlSigner` only (HKDF-SHA256) and writes `signature=v1.<signature>`, so a signature
	 * made by another oven class with the same secret never verifies here. `"legacy"` (the
	 * current default) uses the secret directly. `verify` accepts both formats either way, so
	 * switch to `"v1"` once every instance runs a version that can verify it. A future major
	 * release will default to `"v1"`.
	 */
	format?: SignatureFormat;
};

/** Signature format written by `UrlSigner#sign` and `DataToken#generate`. */
export type SignatureFormat = "legacy" | "v1";

export type UrlSignOptions = {
	/** When provided, attaches `expires` (epoch seconds); verification returns `false` once expired. */
	expiresInSeconds?: number;
};

const SIGNATURE_PARAM = "signature";
const VERSION_PREFIX = "v1.";
const EXPIRES_PARAM = "expires";

/** The canonicalized string that gets signed. See the module JSDoc for why origin is excluded. */
const canonicalTarget = (url: URL): string => `${url.pathname}?${url.searchParams.toString()}`;

export class UrlSigner {
	private readonly secrets: string[];
	private readonly format: SignatureFormat;

	constructor(options: UrlSignerOptions) {
		if (options.secrets.length === 0) {
			throw new Error("UrlSigner requires at least one secret in secrets");
		}
		warnWeakSecrets(options.secrets, "UrlSigner");
		this.secrets = options.secrets;
		this.format = options.format ?? "legacy";
	}

	/** Returns the HMAC signature bytes for `canonical` using `secret` in `format`. */
	private async computeSignature(
		canonical: string,
		secret: string,
		format: SignatureFormat,
	): Promise<Uint8Array> {
		const key =
			format === "v1" ? await deriveHmacKey(secret, "url-signer") : await importHmacKey(secret);
		const signature = await crypto.subtle.sign(
			HMAC_ALGORITHM.name,
			key,
			new TextEncoder().encode(canonical),
		);
		return new Uint8Array(signature);
	}

	/**
	 * Returns the full URL string with a `signature` parameter (and optionally `expires`)
	 * attached to `url`. If `url` already has a `signature` parameter, throws rather than
	 * silently ignoring the collision with the application's own parameter. Signing always
	 * uses the first key, `secrets[0]`. An arrow-function class field so it can be passed by
	 * reference.
	 */
	readonly sign = async (url: string | URL, options?: UrlSignOptions): Promise<string> => {
		const target = new URL(url);
		if (target.searchParams.has(SIGNATURE_PARAM)) {
			throw new Error(`URL already contains a ${SIGNATURE_PARAM} parameter`);
		}

		if (options?.expiresInSeconds !== undefined) {
			const expires = Math.floor(Date.now() / 1000) + options.expiresInSeconds;
			target.searchParams.set(EXPIRES_PARAM, String(expires));
		}

		// The constructor rejects `secrets.length === 0`, so the first element always exists.
		const signature = await this.computeSignature(
			canonicalTarget(target),
			this.secrets[0],
			this.format,
		);
		const prefix = this.format === "v1" ? VERSION_PREFIX : "";
		target.searchParams.set(SIGNATURE_PARAM, `${prefix}${encodeBase64Url(signature)}`);
		return target.toString();
	};

	/**
	 * Verifies a signed URL. If a `Request` is passed, uses `input.url`. A missing or
	 * malformed `signature`, mismatch against every key, or an expired `expires` all result in
	 * `false` (fail-closed). An arrow-function class field so it can be passed by reference.
	 */
	readonly verify = async (input: string | URL | Request): Promise<boolean> => {
		const urlString = input instanceof Request ? input.url : input.toString();

		let target: URL;
		try {
			target = new URL(urlString);
		} catch {
			return false;
		}

		const signatureParam = target.searchParams.get(SIGNATURE_PARAM);
		if (!signatureParam) return false;
		target.searchParams.delete(SIGNATURE_PARAM);
		const format: SignatureFormat = signatureParam.startsWith(VERSION_PREFIX) ? "v1" : "legacy";
		const signatureBase64 =
			format === "v1" ? signatureParam.slice(VERSION_PREFIX.length) : signatureParam;

		let signature: Uint8Array<ArrayBuffer>;
		try {
			signature = decodeBase64Url(signatureBase64);
		} catch {
			return false;
		}

		const canonical = canonicalTarget(target);
		let matched = false;
		for (const secret of this.secrets) {
			const expected = await this.computeSignature(canonical, secret, format);
			if (constantTimeEqual(signature, expected)) {
				matched = true;
				break;
			}
		}
		if (!matched) return false;

		const expiresRaw = target.searchParams.get(EXPIRES_PARAM);
		if (expiresRaw === null) return true;

		const expires = Number(expiresRaw);
		if (!Number.isInteger(expires)) return false;

		return Math.floor(Date.now() / 1000) <= expires;
	};
}
