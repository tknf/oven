/**
 * Internal helper managing `Csrf`'s session-bound secret key so `Guard` and
 * `AdminPanel` can rotate an existing CSRF secret on privilege transitions
 * (such as remember-me consumption or login) without coupling to a circular
 * import or duplicating the key name.
 */
import { encodeBase64Url } from "../support/base64url.js";
import type { Session } from "../session/session.js";

/** Session key under which the raw 32-byte CSRF secret is stored as Base64URL. */
export const CSRF_SESSION_SECRET_KEY = "csrfSecret";
const CSRF_SECRET_LENGTH_BYTES = 32;

/** Generates a fresh 256-bit cryptographically random CSRF secret. */
export const generateCsrfSecret = (): Uint8Array =>
	crypto.getRandomValues(new Uint8Array(CSRF_SECRET_LENGTH_BYTES));

/** Generates and stores a new CSRF secret in `session`, returning the raw bytes. */
export const rotateCsrfSecret = (session: Session): Uint8Array => {
	const secret = generateCsrfSecret();
	session.set(CSRF_SESSION_SECRET_KEY, encodeBase64Url(secret));
	return secret;
};

/**
 * Rotates the session's CSRF secret only if `session` already holds one,
 * avoiding needlessly dirtying sessions that do not use CSRF protection.
 */
export const rotateCsrfSecretIfPresent = (session: Session): void => {
	if (session.has(CSRF_SESSION_SECRET_KEY)) {
		rotateCsrfSecret(session);
	}
};
