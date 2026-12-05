/**
 * Session-bound OAuth 2.0 Authorization Code (+ PKCE) and OpenID Connect (OIDC)
 * flow orchestrator built on `OAuthClient`, `Session`, and `hono/jwt`'s
 * `verifyWithJwks`.
 *
 * `begin(c)` / `buildAuthorizationUrl(c)` generates fresh random `state`, PKCE
 * `code_verifier` (by default), and OIDC `nonce` (by default), persists them in
 * the session with an expiration deadline, and redirects to the authorization
 * endpoint with `Cache-Control: no-store`.
 *
 * `complete(c)` validates the stored session record, compares `state` in
 * constant time, consumes the session record single-use before exchanging the
 * authorization code, verifies any OIDC ID token via `verifyWithJwks` (`iss`,
 * `aud`, `azp`, `exp`, `nbf`, `iat`, required `sub`, and `nonce`) when `jwks`
 * is configured, and returns `{ tokens, idTokenClaims, nonce }`.
 *
 * Establishing an authenticated user session (`session.set(identityKey, ...)`,
 * `session.regenerate()`, and `csrf.rotate(c)`) remains the application's
 * responsibility after `complete(c)` returns.
 */
import type { Context, Env } from "hono";
import { verifyWithJwks } from "hono/jwt";
import type { Session } from "../session/session.js";
import { constantTimeEqual } from "../support/constant_time.js";
import { timeoutSignal } from "../support/fetch_timeout.js";
import type { OAuthTokens } from "./oauth.js";
import {
	codeChallengeS256,
	generateCodeVerifier,
	generateNonce,
	generateState,
	OAuthClient,
	OAuthError,
} from "./oauth.js";

type VerifyWithJwksOptions = Parameters<typeof verifyWithJwks>[1];

/** JWK public key entry accepted by `hono/jwt`'s `verifyWithJwks`. */
export type OAuthJwksKey = NonNullable<VerifyWithJwksOptions["keys"]>[number];

/** Asymmetric signature algorithm accepted by `OAuthFlow` JWKS verification. */
export type OAuthAllowedAlgorithm = VerifyWithJwksOptions["allowedAlgorithms"][number];

/** Verified OIDC ID token payload returned by `OAuthFlow#complete` when `jwks` is configured. */
export type OAuthIdTokenClaims = Awaited<ReturnType<typeof verifyWithJwks>> & {
	iss: string;
	sub: string;
	aud: string | string[];
	exp: number;
	nonce?: string;
};

/** Machine-readable error code attached to `OAuthFlowError`. */
export type OAuthFlowErrorCode =
	| "missing_state"
	| "expired_state"
	| "invalid_state"
	| "missing_code"
	| "redirect_uri_mismatch"
	| "missing_id_token"
	| "invalid_id_token"
	| "invalid_nonce";

/** Error raised by `OAuthFlow#complete` when flow state, callback, or OIDC ID token checks fail. */
export class OAuthFlowError extends Error {
	readonly code: OAuthFlowErrorCode;

	constructor(code: OAuthFlowErrorCode, message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "OAuthFlowError";
		this.code = code;
	}
}

/** OIDC ID token verification configuration for `OAuthFlow`. */
export type OAuthFlowJwksOptions = {
	/** Expected `iss` claim in the ID token. */
	issuer: string | RegExp;
	/** Expected `aud` (and `azp` when present) claim; defaults to `client.clientId`. */
	audience?: string | string[] | RegExp;
	/** Remote JWKS URL passed to `hono/jwt`'s `verifyWithJwks`. */
	jwksUri?: string;
	/** Inline JWKs passed to `hono/jwt`'s `verifyWithJwks`. */
	keys?: OAuthJwksKey[];
	/** Allowed asymmetric algorithms. Defaults to `["RS256"]`. */
	allowedAlgorithms?: readonly OAuthAllowedAlgorithm[];
	/** Optional `RequestInit` forwarded when fetching `jwksUri`. */
	requestInit?: RequestInit;
	/** Optional fetch timeout in milliseconds when fetching `jwksUri`. */
	timeoutMs?: number;
	/** Verify `nbf` claim when present. Defaults to `true`. */
	nbf?: boolean;
	/** Verify `iat` claim when present. Defaults to `true`. */
	iat?: boolean;
};

/** Constructor options for `OAuthFlow`. */
export type OAuthFlowOptions<E extends Env = Env> = {
	/** Configured OAuth 2.0 client. */
	client: OAuthClient;
	/** Session accessor (typically `SessionAccessor#use`). */
	session: (c: Context<E>) => Session;
	/** Default callback URI string or per-request resolver. */
	redirectUri?: string | ((c: Context<E>) => string);
	/** Default scopes requested during authorization. */
	scopes?: string[];
	/** Session storage key holding the pending OAuth state. Defaults to `"oven_oauth_flow"`. */
	sessionKey?: string;
	/** Pending authorization state lifetime in seconds. Defaults to `600`. */
	ttlSeconds?: number;
	/** Generate and enforce PKCE S256 challenges. Defaults to `true`. */
	pkce?: boolean;
	/** Generate and bind an OIDC `nonce` parameter. Defaults to `true`. */
	nonce?: boolean;
	/** Enables OIDC ID token verification on `complete` via `verifyWithJwks`. */
	jwks?: OAuthFlowJwksOptions;
};

/** Per-call overrides for `OAuthFlow#begin` and `OAuthFlow#buildAuthorizationUrl`. */
export type OAuthFlowBeginOptions = {
	redirectUri?: string;
	scopes?: string[];
	extraParams?: Record<string, string>;
};

/** Per-call options for `OAuthFlow#complete`. */
export type OAuthFlowCompleteOptions = {
	/** Optional expected callback URI checked against the stored pending authorization request. */
	redirectUri?: string;
};

/** Result returned by `OAuthFlow#complete`. */
export type OAuthFlowResult = {
	tokens: OAuthTokens;
	/** Verified ID token claims when `jwks` is configured on `OAuthFlow`. */
	idTokenClaims?: OAuthIdTokenClaims;
	/** The `nonce` stored for this flow (when `nonce` generation was enabled). */
	nonce?: string;
};

type PendingOAuthState = {
	state: string;
	redirectUri: string;
	expiresAt: number;
	codeVerifier?: string;
	nonce?: string;
};

const DEFAULT_SESSION_KEY = "oven_oauth_flow";
const DEFAULT_TTL_SECONDS = 600;
const DEFAULT_ALLOWED_ALGORITHMS: readonly OAuthAllowedAlgorithm[] = ["RS256"];
const FORM_POST_CONTENT_TYPE_RE =
	/^\s*(application\/x-www-form-urlencoded|multipart\/form-data)\b/i;

const RESERVED_AUTH_PARAMS = new Set([
	"response_type",
	"client_id",
	"redirect_uri",
	"state",
	"code_challenge",
	"code_challenge_method",
	"nonce",
]);

const textEncoder = new TextEncoder();

const constantTimeStringEqual = (left: string, right: string): boolean => {
	const leftBytes = textEncoder.encode(left);
	const rightBytes = textEncoder.encode(right);
	if (leftBytes.length !== rightBytes.length) return false;
	return constantTimeEqual(leftBytes, rightBytes);
};

const parsePendingOAuthState = (raw: unknown): PendingOAuthState | null => {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
	if (!("state" in raw) || typeof raw.state !== "string" || raw.state.length === 0) return null;
	if (
		!("redirectUri" in raw) ||
		typeof raw.redirectUri !== "string" ||
		raw.redirectUri.length === 0
	) {
		return null;
	}
	if (
		!("expiresAt" in raw) ||
		typeof raw.expiresAt !== "number" ||
		!Number.isFinite(raw.expiresAt)
	) {
		return null;
	}

	let codeVerifier: string | undefined;
	if ("codeVerifier" in raw && raw.codeVerifier !== undefined) {
		if (typeof raw.codeVerifier !== "string" || raw.codeVerifier.length === 0) return null;
		codeVerifier = raw.codeVerifier;
	}

	let nonce: string | undefined;
	if ("nonce" in raw && raw.nonce !== undefined) {
		if (typeof raw.nonce !== "string" || raw.nonce.length === 0) return null;
		nonce = raw.nonce;
	}

	return {
		state: raw.state,
		redirectUri: raw.redirectUri,
		expiresAt: raw.expiresAt,
		codeVerifier,
		nonce,
	};
};

const stringParam = (value: unknown): string | undefined =>
	typeof value === "string" ? value : undefined;

const readCallbackParams = async (
	c: Context,
): Promise<{
	code?: string;
	state?: string;
	error?: string;
	errorDescription?: string;
}> => {
	if (
		c.req.method.toUpperCase() === "POST" &&
		FORM_POST_CONTENT_TYPE_RE.test(c.req.header("content-type") ?? "")
	) {
		const body = await c.req.parseBody();
		return {
			code: stringParam(body.code),
			state: stringParam(body.state),
			error: stringParam(body.error),
			errorDescription: stringParam(body.error_description),
		};
	}

	return {
		code: c.req.query("code"),
		state: c.req.query("state"),
		error: c.req.query("error"),
		errorDescription: c.req.query("error_description"),
	};
};

const matchesExpectedAudience = (value: string, expected: string | string[] | RegExp): boolean => {
	if (expected instanceof RegExp) return expected.test(value);
	if (typeof expected === "string") return value === expected;
	return expected.includes(value);
};

/** High-level session-bound OAuth 2.0 / OIDC login flow helper. */
export class OAuthFlow<E extends Env = Env> {
	private readonly client: OAuthClient;
	private readonly useSession: (c: Context<E>) => Session;
	private readonly redirectUri?: string | ((c: Context<E>) => string);
	private readonly scopes?: string[];
	private readonly sessionKey: string;
	private readonly ttlSeconds: number;
	private readonly pkce: boolean;
	private readonly useNonce: boolean;
	private readonly jwks?: OAuthFlowJwksOptions;
	private readonly allowedAlgorithms: readonly OAuthAllowedAlgorithm[];

	constructor(options: OAuthFlowOptions<E>) {
		this.client = options.client;
		this.useSession = options.session;
		this.redirectUri = options.redirectUri;
		this.scopes = options.scopes;
		this.sessionKey = options.sessionKey ?? DEFAULT_SESSION_KEY;
		this.ttlSeconds = options.ttlSeconds ?? DEFAULT_TTL_SECONDS;
		this.pkce = options.pkce ?? true;
		this.useNonce = options.nonce ?? true;
		this.jwks = options.jwks;

		if (this.sessionKey.length === 0) {
			throw new RangeError("OAuthFlow sessionKey must not be empty");
		}
		if (!Number.isSafeInteger(this.ttlSeconds) || this.ttlSeconds <= 0) {
			throw new RangeError("OAuthFlow ttlSeconds must be a positive safe integer");
		}

		if (this.jwks) {
			if (!this.useNonce) {
				throw new Error("OAuthFlow cannot disable nonce when jwks OIDC verification is configured");
			}
			if (typeof this.jwks.issuer === "string" && this.jwks.issuer.length === 0) {
				throw new RangeError("OAuthFlow jwks.issuer must not be empty");
			}
			const hasJwksUri = typeof this.jwks.jwksUri === "string" && this.jwks.jwksUri.length > 0;
			const hasKeys = Array.isArray(this.jwks.keys) && this.jwks.keys.length > 0;
			if (!hasJwksUri && !hasKeys) {
				throw new Error("OAuthFlow jwks requires jwksUri or at least one key in keys");
			}
			const allowedAlgorithms = this.jwks.allowedAlgorithms ?? DEFAULT_ALLOWED_ALGORITHMS;
			if (allowedAlgorithms.length === 0) {
				throw new RangeError("OAuthFlow jwks.allowedAlgorithms must not be empty");
			}
			if (
				this.jwks.timeoutMs !== undefined &&
				(!Number.isFinite(this.jwks.timeoutMs) || this.jwks.timeoutMs <= 0)
			) {
				throw new RangeError("OAuthFlow jwks.timeoutMs must be a positive finite number");
			}
			this.allowedAlgorithms = allowedAlgorithms;
		} else {
			this.allowedAlgorithms = DEFAULT_ALLOWED_ALGORITHMS;
		}
	}

	/**
	 * Generates and stores fresh `state` (and PKCE verifier / OIDC `nonce` when
	 * enabled) in the session and returns the provider authorization URL.
	 */
	readonly buildAuthorizationUrl = async (
		c: Context<E>,
		options: OAuthFlowBeginOptions = {},
	): Promise<string> => {
		const resolvedRedirectUri =
			options.redirectUri ??
			(typeof this.redirectUri === "function" ? this.redirectUri(c) : this.redirectUri);
		if (!resolvedRedirectUri) {
			throw new Error("OAuthFlow#begin requires redirectUri in constructor or call options");
		}

		const state = generateState();
		const codeVerifier = this.pkce ? generateCodeVerifier() : undefined;
		const codeChallenge = codeVerifier ? await codeChallengeS256(codeVerifier) : undefined;
		const nonce = this.useNonce ? generateNonce() : undefined;

		const pending: PendingOAuthState = {
			state,
			redirectUri: resolvedRedirectUri,
			expiresAt: Date.now() + this.ttlSeconds * 1000,
			...(codeVerifier !== undefined ? { codeVerifier } : {}),
			...(nonce !== undefined ? { nonce } : {}),
		};
		this.useSession(c).set(this.sessionKey, pending);

		const extraParams: Record<string, string> = {};
		if (options.extraParams) {
			for (const [key, value] of Object.entries(options.extraParams)) {
				if (!RESERVED_AUTH_PARAMS.has(key)) {
					extraParams[key] = value;
				}
			}
		}
		if (nonce !== undefined) {
			extraParams.nonce = nonce;
		}

		return this.client.authorizationUrl({
			redirectUri: resolvedRedirectUri,
			state,
			scopes: options.scopes ?? this.scopes,
			codeChallenge,
			extraParams: Object.keys(extraParams).length > 0 ? extraParams : undefined,
		});
	};

	/**
	 * Initiates an OAuth 2.0 / OIDC authorization redirect (`302` with
	 * `Cache-Control: no-store`) after persisting pending state in the session.
	 */
	readonly begin = async (
		c: Context<E>,
		options: OAuthFlowBeginOptions = {},
	): Promise<Response> => {
		const url = await this.buildAuthorizationUrl(c, options);
		c.header("Cache-Control", "no-store");
		return c.redirect(url, 302);
	};

	/**
	 * Validates the callback `state` in constant time, consumes the session's
	 * pending authorization state single-use, exchanges the code (with PKCE
	 * `code_verifier`), and verifies the OIDC ID token if `jwks` is configured.
	 */
	readonly complete = async (
		c: Context<E>,
		options: OAuthFlowCompleteOptions = {},
	): Promise<OAuthFlowResult> => {
		const session = this.useSession(c);
		const rawPending = session.get(this.sessionKey);
		const pending = parsePendingOAuthState(rawPending);

		if (!pending) {
			if (rawPending !== undefined) {
				session.unset(this.sessionKey);
			}
			throw new OAuthFlowError("missing_state", "No pending OAuth authorization state in session");
		}

		if (pending.expiresAt <= Date.now()) {
			session.unset(this.sessionKey);
			throw new OAuthFlowError("expired_state", "OAuth authorization state has expired");
		}

		const { code, state, error, errorDescription } = await readCallbackParams(c);

		if (!state || !constantTimeStringEqual(state, pending.state)) {
			throw new OAuthFlowError("invalid_state", "OAuth state mismatch");
		}

		// Consume pending state immediately once `state` matches to prevent replay.
		session.unset(this.sessionKey);

		if (error) {
			throw new OAuthError(error, errorDescription);
		}

		if (options.redirectUri !== undefined && options.redirectUri !== pending.redirectUri) {
			throw new OAuthFlowError(
				"redirect_uri_mismatch",
				"Callback redirectUri does not match authorization request",
			);
		}

		if (!code) {
			throw new OAuthFlowError("missing_code", "OAuth callback is missing authorization code");
		}

		const tokens = await this.client.exchangeCode({
			code,
			redirectUri: pending.redirectUri,
			codeVerifier: pending.codeVerifier,
		});

		if (!this.jwks) {
			return {
				tokens,
				...(pending.nonce !== undefined ? { nonce: pending.nonce } : {}),
			};
		}

		const idToken = tokens.idToken;
		if (!idToken) {
			throw new OAuthFlowError("missing_id_token", "OAuth token response is missing id_token");
		}

		const jwks = this.jwks;
		const expectedAudience = jwks.audience ?? this.client.clientId;
		const requestInit =
			jwks.timeoutMs !== undefined && !jwks.requestInit?.signal
				? { ...jwks.requestInit, signal: timeoutSignal(jwks.timeoutMs) }
				: jwks.requestInit;

		let payload: Awaited<ReturnType<typeof verifyWithJwks>>;
		try {
			payload = await verifyWithJwks(
				idToken,
				{
					keys: jwks.keys,
					jwks_uri: jwks.jwksUri,
					allowedAlgorithms: this.allowedAlgorithms,
					verification: {
						iss: jwks.issuer,
						aud: expectedAudience,
						exp: true,
						nbf: jwks.nbf ?? true,
						iat: jwks.iat ?? true,
					},
				},
				requestInit,
			);
		} catch (verifyError) {
			if (verifyError instanceof Error && verifyError.name.startsWith("Jwt")) {
				throw new OAuthFlowError("invalid_id_token", "OIDC ID token verification failed", {
					cause: verifyError,
				});
			}
			throw verifyError;
		}

		const exp = payload.exp;
		const iss = payload.iss;
		const sub = payload.sub;
		const aud = payload.aud;

		if (typeof exp !== "number" || !Number.isFinite(exp)) {
			throw new OAuthFlowError("invalid_id_token", "OIDC ID token is missing a valid exp claim");
		}
		if (typeof iss !== "string" || iss.length === 0) {
			throw new OAuthFlowError("invalid_id_token", "OIDC ID token is missing a valid iss claim");
		}
		if (typeof sub !== "string" || sub.length === 0) {
			throw new OAuthFlowError("invalid_id_token", "OIDC ID token is missing a valid sub claim");
		}
		const validAud =
			typeof aud === "string" ||
			(Array.isArray(aud) && aud.length > 0 && aud.every((item) => typeof item === "string"));
		if (!validAud) {
			throw new OAuthFlowError("invalid_id_token", "OIDC ID token is missing a valid aud claim");
		}

		if (Array.isArray(aud) && aud.length > 1) {
			if (typeof payload.azp !== "string" || payload.azp.length === 0) {
				throw new OAuthFlowError(
					"invalid_id_token",
					"OIDC ID token with multiple audiences requires azp claim",
				);
			}
		}
		if (payload.azp !== undefined) {
			if (
				typeof payload.azp !== "string" ||
				!matchesExpectedAudience(payload.azp, expectedAudience)
			) {
				throw new OAuthFlowError(
					"invalid_id_token",
					"OIDC ID token azp claim does not match expected client audience",
				);
			}
		}

		if (pending.nonce !== undefined) {
			if (
				typeof payload.nonce !== "string" ||
				!constantTimeStringEqual(payload.nonce, pending.nonce)
			) {
				throw new OAuthFlowError("invalid_nonce", "OIDC ID token nonce mismatch");
			}
		}

		const idTokenClaims: OAuthIdTokenClaims = {
			...payload,
			iss,
			sub,
			aud,
			exp,
			...(typeof payload.nonce === "string" ? { nonce: payload.nonce } : {}),
		};

		return {
			tokens,
			idTokenClaims,
			...(pending.nonce !== undefined ? { nonce: pending.nonce } : {}),
		};
	};
}
