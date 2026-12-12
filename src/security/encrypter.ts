/**
 * Reversible encryption using AES-256-GCM (Web Crypto). Intended only for "encrypt now, recover
 * the original value later" use cases (e.g. storing third-party API keys) — **never use this
 * for storing passwords** (passwords should be irreversible, which is what the PBKDF2 hashing
 * in `password.ts` handles).
 *
 * Key derivation runs `secret` (a string) through `SHA-256` and imports the resulting 32 bytes
 * as an AES-256-GCM key via `crypto.subtle.importKey`. Since this is a single `SHA-256` pass
 * with no stretching, `secrets` is expected to already carry sufficient entropy (see the JSDoc
 * on `EncrypterOptions.secrets` for details). `secrets: string[]` supports key rotation:
 * encryption always uses the first entry (`secrets[0]`), while decryption tries every key in
 * order (the same convention used by `CookieSessionStorage` and `csrf.ts`).
 *
 * With a `purpose` (recommended), the output format is `v1.<IV(Base64URL)>.<ciphertext(Base64URL)>`:
 * the key is derived from the secret with HKDF-SHA256 and the purpose is bound as AES-GCM
 * additional authenticated data. Without one, the legacy format is
 * `<IV(Base64URL)>.<ciphertext(Base64URL)>` with the SHA-256 key below. The IV is a random 12-byte
 * value generated per call via `crypto.getRandomValues`, and the GCM authentication tag is
 * embedded at the end of the ciphertext (per the Web Crypto `AES-GCM` spec). Since the IV is
 * only 96 bits of randomness, NIST SP800-38D guidance recommends avoiding roughly 2^32 or more
 * encryptions under the same key (not reachable in normal usage).
 *
 * **`decrypt` fails soft**: malformed input, tampering, or key mismatch all result in `null`
 * being returned rather than an exception. This mirrors how Hono's `getSignedCookie` returns
 * `false` rather than throwing on tampering detection, so that callers passed broken input can
 * handle decryption failure naturally via a branch.
 */
import { decodeBase64Url, encodeBase64Url } from "../support/base64url.js";
import { warnWeakSecrets } from "../support/secret_strength_warning.js";
import { reportSecurityWarning } from "./security_warning.js";

export type EncrypterOptions = {
	/**
	 * List of secrets used for key derivation. At least one is required. Encryption uses the
	 * first entry; decryption tries every entry. Because key derivation is a single SHA-256
	 * pass with no stretching, use high-entropy random values equivalent to 32 bytes. Do not
	 * use low-entropy values such as human-chosen passphrases, which are vulnerable to
	 * brute-force attacks.
	 */
	secrets: string[];
};

const AES_ALGORITHM = "AES-GCM";
const IV_BYTES = 12;
const VERSION_PREFIX = "v1";
/** HKDF `info` for keys of the `v1` format, so they never equal another oven key derived from the same secret. */
const HKDF_INFO = new TextEncoder().encode("oven:encrypter:v1");

/** Options for `Encrypter#encrypt` and `Encrypter#decrypt`. */
export type EncryptOptions = {
	/**
	 * What the value is for (for example `"user.api-key"`). It is bound to the
	 * ciphertext as AES-GCM additional authenticated data, so a value encrypted
	 * for one purpose does not decrypt under another. Passing it selects the
	 * `v1.` format with an HKDF-derived key. Omitting it is deprecated (a
	 * one-time `console.warn` on `encrypt`); a future major release will require it.
	 */
	purpose?: string;
};

const deriveLegacyAesKey = async (secret: string): Promise<CryptoKey> => {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
	return crypto.subtle.importKey("raw", digest, AES_ALGORITHM, false, ["encrypt", "decrypt"]);
};

const deriveV1AesKey = async (secret: string): Promise<CryptoKey> => {
	const base = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		"HKDF",
		false,
		["deriveKey"],
	);
	return crypto.subtle.deriveKey(
		{ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: HKDF_INFO },
		base,
		{ name: AES_ALGORITHM, length: 256 },
		false,
		["encrypt", "decrypt"],
	);
};

const purposeData = (purpose: string): Uint8Array<ArrayBuffer> => {
	if (purpose === "") throw new Error("Encrypter: purpose must be a non-empty string");
	return new TextEncoder().encode(purpose);
};

let missingPurposeWarned = false;

const warnMissingPurpose = (): void => {
	if (
		reportSecurityWarning(
			"encrypter-purpose-missing",
			'Encrypter: encrypt() was called without a purpose, so the ciphertext is not bound to what it is for and uses the legacy format. Pass { purpose } (for example "user.api-key") to encrypt() and decrypt(). A future major release will require it.',
			missingPurposeWarned,
		)
	) {
		missingPurposeWarned = true;
	}
};

type ParsedCiphertext = {
	version: "legacy" | "v1";
	iv: Uint8Array<ArrayBuffer>;
	ciphertext: Uint8Array<ArrayBuffer>;
};

const parseCiphertext = (value: string): ParsedCiphertext | null => {
	const parts = value.split(".");
	const isV1 = parts.length === 3 && parts[0] === VERSION_PREFIX;
	if (!isV1 && parts.length !== 2) return null;
	const [ivBase64, ciphertextBase64] = isV1 ? parts.slice(1) : parts;
	if (ivBase64 === undefined || ciphertextBase64 === undefined) return null;
	try {
		return {
			version: isV1 ? "v1" : "legacy",
			iv: decodeBase64Url(ivBase64),
			ciphertext: decodeBase64Url(ciphertextBase64),
		};
	} catch {
		return null;
	}
};

export class Encrypter {
	private readonly secrets: string[];

	/**
	 * Instance-level memoization of derived keys, keyed by format and secret. Since a
	 * constructor cannot `await` async work, key derivation is deferred to first access and
	 * its `Promise` itself is cached.
	 */
	private readonly keyCache = new Map<string, Promise<CryptoKey>>();

	constructor(options: EncrypterOptions) {
		if (options.secrets.length === 0) {
			throw new Error("Encrypter requires at least one secret in secrets");
		}
		warnWeakSecrets(options.secrets, "Encrypter");
		this.secrets = options.secrets;
	}

	/** Returns the `CryptoKey` for `secret` in `version`'s format, memoizing the result. */
	private importKeyCached(
		version: ParsedCiphertext["version"],
		secret: string,
	): Promise<CryptoKey> {
		const cacheKey = `${version}:${secret}`;
		const cached = this.keyCache.get(cacheKey);
		if (cached) return cached;

		const promise = version === "v1" ? deriveV1AesKey(secret) : deriveLegacyAesKey(secret);
		this.keyCache.set(cacheKey, promise);
		return promise;
	}

	/**
	 * Encrypts `plaintext` with the first key, `secrets[0]`. With `options.purpose`, the
	 * output is `v1.<IV>.<ciphertext>` bound to that purpose; without it, the legacy
	 * `<IV>.<ciphertext>` format. An arrow-function class field so it can be passed by
	 * reference.
	 */
	readonly encrypt = async (plaintext: string, options: EncryptOptions = {}): Promise<string> => {
		const { purpose } = options;
		if (purpose === undefined) warnMissingPurpose();
		const version = purpose === undefined ? "legacy" : "v1";
		const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
		// The constructor rejects `secrets.length === 0`, so the first element always exists.
		const key = await this.importKeyCached(version, this.secrets[0]);
		const ciphertext = await crypto.subtle.encrypt(
			purpose === undefined
				? { name: AES_ALGORITHM, iv }
				: { name: AES_ALGORITHM, iv, additionalData: purposeData(purpose) },
			key,
			new TextEncoder().encode(plaintext),
		);
		const body = `${encodeBase64Url(iv)}.${encodeBase64Url(new Uint8Array(ciphertext))}`;
		return version === "v1" ? `${VERSION_PREFIX}.${body}` : body;
	};

	/**
	 * Decrypts `value`. Tries each entry in `secrets` in order and returns the plaintext from
	 * the first one that succeeds. A `v1.` value decrypts only with the `purpose` it was
	 * encrypted for. A legacy value (no prefix) carries no purpose and still decrypts with or
	 * without `options.purpose`, so data written before adopting `purpose` stays readable;
	 * re-encrypt it with `purpose` to bind it. Returns `null` on malformed input or if
	 * decryption fails with every key (tampering, key mismatch, or purpose mismatch). An
	 * arrow-function class field so it can be passed by reference.
	 */
	readonly decrypt = async (
		value: string,
		options: EncryptOptions = {},
	): Promise<string | null> => {
		const parsed = parseCiphertext(value);
		if (parsed === null) return null;
		const { purpose } = options;
		if (parsed.version === "v1" && purpose === undefined) return null;

		const params: AesGcmParams =
			parsed.version === "v1" && purpose !== undefined
				? { name: AES_ALGORITHM, iv: parsed.iv, additionalData: purposeData(purpose) }
				: { name: AES_ALGORITHM, iv: parsed.iv };

		for (const secret of this.secrets) {
			const key = await this.importKeyCached(parsed.version, secret);
			try {
				const plaintext = await crypto.subtle.decrypt(params, key, parsed.ciphertext);
				return new TextDecoder().decode(plaintext);
			} catch {
				// An authentication tag mismatch (tampering, wrong key, or wrong purpose) throws. Try the next key.
			}
		}

		return null;
	};
}
