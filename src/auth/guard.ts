/**
 * Authentication guard. Resolves a subject either from a session identifier
 * via `provider`, or directly from each request via `authenticate`. Only a
 * non-nullish result is registered in the context before the next handler runs.
 * Nullish results go to `onFailure`; callback errors propagate unchanged.
 * The request mode never accesses a session and performs no JWT verification
 * itself: the application callback must return only a verified subject.
 *
 * `session` is accepted the same way as `Csrf` (`(c) => Session`; intended to
 * be passed `SessionAccessor`'s `use` as-is). If the session is not wired up
 * (i.e. `register` was never applied), `useSession(c)` itself throws with the
 * key name embedded (the same decision as `security/csrf.ts`: Guard does not
 * add extra handling for this, so a wiring omission — a configuration mistake
 * — is not silently swallowed inside Guard).
 *
 * `provider` is a function that resolves the subject from an identifier (a
 * string obtained via `session.get(identityKey)`). It can look the identifier
 * up in a DB (e.g. `(id) => accounts.retrieve(id)`), or it can be an identity
 * function that returns the identifier itself as the subject (`(id) => id`,
 * for cases where the session value alone is used for the decision, without a
 * DB lookup) — both are expressible with the same class.
 *
 * **Design decision 1: path exclusion is exact-match `except`, not patterns**.
 * The primary way to exclude a path is still Hono's own routing (per-path
 * middleware application via `app.on`, sub-app mount ranges, omitting
 * `require` on individual routes) — that stays the first choice. But relying
 * on routing alone means the guarantee lives entirely in registration order
 * (e.g. mounting a public login handler before `app.use("/admin/*",
 * guard.require)`), and a future reordering mistake becomes a silent
 * authentication bypass with no error to catch it. `except` (a list of exact
 * request paths, mirroring `Csrf`'s `exceptions`) lets that guarantee be
 * expressed directly in the Guard's own configuration instead of depending on
 * registration order. It intentionally stays exact-match only — no glob or
 * prefix matching — so Guard never grows a second responsibility of pattern-
 * based routing on top of its authentication decision.
 *
 * **Design decision 2: `Cache-Control: no-store` after passing authentication
 * is ON by default (can be disabled via `cacheControl`)**. This prevents an
 * authenticated screen from being shown again via the browser's back button
 * after logout, through the bfcache or an HTTP cache. Since "don't leave
 * authenticated responses in an intermediate cache" is equally harmless and
 * useful for JSON APIs, it was made an ON-by-default for Guard in general
 * (giving page-oriented and API-oriented uses different defaults would only
 * add the burden of remembering which is which). Opt out explicitly with
 * `cacheControl: false` where it's not needed.
 *
 * **Design decision 3: remember-me integration gives Guard exactly one
 * responsibility — "re-establishing the session"**. `remember` (expected to be
 * `RememberToken#consume`) is an additional resolution path tried only when
 * the session has no identifier. On success, it sets
 * `session.set(identityKey, identity)` to reproduce the same state as normal
 * session authentication, schedules an ID reissue via `session.regenerate()`
 * for session-fixation protection, and then merges back into the existing
 * `provider` resolution path. Generating, verifying, and rotating the token
 * itself remains `RememberToken`'s responsibility and is not brought into
 * Guard (Guard focuses solely on "deciding authentication state" and does not
 * depend on any specific remember-token implementation — hence it is accepted
 * as a structural type).
 */
import type { Context, Env, MiddlewareHandler, Next } from "hono";
import { ContextAccessor } from "../routing/context_accessor.js";
import { rotateCsrfSecretIfPresent } from "../security/csrf_secret.js";
import type { Session } from "../session/session.js";
import {
	constantTimeStringEqual,
	defaultStampKey,
	deriveCredentialStamp,
} from "./credential_stamp.js";

/** Options accepted by {@link Guard.login}. */
export type GuardLoginOptions<TSubject = unknown> = {
	/** Already-resolved subject for computing `stamp(subject, c)` without re-calling `provider`. */
	subject?: TSubject;
	/** When `true`, also issues a remember-me cookie bound to the same credential stamp via `remember.issue`. */
	remember?: boolean;
};

/** Options accepted by {@link Guard.logout}. */
export type GuardLogoutOptions = {
	/**
	 * When `true`, also revokes every remember-me token issued to the signed-in
	 * identity on any device via `remember.forgetAll`.
	 */
	everywhere?: boolean;
};

type GuardRemember<E extends Env> = {
	consume: (
		c: Context<E>,
		options?: {
			expectedStamp?: (
				identity: string,
			) => string | null | undefined | Promise<string | null | undefined>;
		},
	) => Promise<string | null>;
	issue?: (c: Context<E>, identity: string, options?: { stamp?: string }) => Promise<void>;
	forget?: (c: Context<E>) => Promise<void>;
	forgetAll?: (identity: string) => Promise<void>;
};

type GuardSessionOptions<E extends Env, K extends keyof E["Variables"] & string> = {
	/** Session accessor. Intended to be passed `SessionAccessor`'s `use` as-is. */
	session: (c: Context<E>) => Session;
	/**
	 * The key used to read the identifier from the session. If the value is not
	 * a `string`, the request is treated as unauthenticated.
	 *
	 * **Contract (important)**: this key's value must always be set via
	 * `session.set`. Setting it via `session.flash` will cause it to be consumed
	 * on the first protected request due to `Session#get`'s consume-once
	 * behavior (see `session.ts`), leaving subsequent requests unauthenticated
	 * (this shows up as a bug where the user is logged out immediately after
	 * logging in).
	 */
	identityKey: string;
	/**
	 * Resolves the subject from an identifier. Returning `null`/`undefined`
	 * falls through to `onFailure` as an authentication failure. Pass an
	 * identity function if the identifier itself should be treated as the
	 * subject.
	 */
	provider: (
		identity: string,
		c: Context<E>,
	) => E["Variables"][K] | null | undefined | Promise<E["Variables"][K] | null | undefined>;
	/**
	 * The remember-me token consumption entry point. `consume` is tried only
	 * when the session has no identifier; if an identity is obtained,
	 * `session.set(identityKey, identity)` and `session.regenerate()` (session
	 * fixation protection) are performed before proceeding to the provider
	 * resolution. Intended to be passed `RememberToken#consume` as-is (accepted
	 * as a structural type, so there is no direct dependency).
	 */
	remember?: GuardRemember<E>;
	/**
	 * Derives a credential stamp (for example, a password hash, TOTP marker, or
	 * per-user security version string) from the resolved subject. When set,
	 * `Guard#login` persists its SHA-256 hash in the session (under `stampKey`)
	 * and `Guard#require` re-verifies it on every request, revoking stale
	 * sessions and remember tokens immediately on mismatch.
	 */
	stamp?: (subject: E["Variables"][K], c: Context<E>) => string | Promise<string>;
	/** Session key holding the hashed credential stamp. Defaults to `__oven_stamp__:<identityKey>`. */
	stampKey?: string;
	authenticate?: never;
};

type GuardRequestOptions<E extends Env, K extends keyof E["Variables"] & string> = {
	/**
	 * Verifies this request and returns its subject without using a session.
	 * Called for every non-excepted request; results are never cached by Guard.
	 * Return null/undefined for invalid credentials. Errors propagate unchanged.
	 * JWT signatures, issuer, audience, expiry, and claims are the caller's responsibility.
	 */
	authenticate: (
		c: Context<E>,
	) => E["Variables"][K] | null | undefined | Promise<E["Variables"][K] | null | undefined>;
	session?: never;
	identityKey?: never;
	provider?: never;
	remember?: never;
	stamp?: never;
	stampKey?: never;
};

/** Exactly one authentication mode: session/provider or request authentication. */
export type GuardOptions<E extends Env, K extends keyof E["Variables"] & string> = {
	/** Builds the response for an unauthenticated request (302/303 redirect, 401 JSON, etc. — the differences among the current 3 kinds all fold in here). */
	onFailure: (c: Context<E>) => Response | Promise<Response>;
	/** Whether to attach `Cache-Control: no-store` after passing authentication. Default `true`. */
	cacheControl?: boolean;
	/**
	 * Request paths (`c.req.path`) that are exempted from this Guard entirely.
	 * A path is exempted only on an **exact match** — no glob/prefix matching.
	 * Keep the list minimal.
	 *
	 * On an exempted request, `handle` does nothing but `await next()`: it does
	 * not read the session or call `provider`/`authenticate`, does not `c.set` the
	 * subject, and does not attach `Cache-Control`. Because the subject is
	 * never set, calling this Guard's `use(c)` inside a handler mounted on an
	 * excepted path will throw (per `ContextAccessor#use`'s contract) — only
	 * use `except` for genuinely public routes that don't call `use`.
	 *
	 * Intended use: opening a small number of public paths (e.g. a login page)
	 * inside an otherwise-protected range without relying solely on
	 * registration order (mounting the public handler before `require`), where
	 * a future reordering mistake would silently bypass authentication.
	 */
	except?: string[];
} & (GuardSessionOptions<E, K> | GuardRequestOptions<E, K>);

export class Guard<E extends Env, K extends keyof E["Variables"] & string> extends ContextAccessor<
	E,
	K
> {
	private readonly options: GuardOptions<E, K>;
	/** Session key used to store the SHA-256 credential stamp digest when `stamp` is configured. */
	readonly stampKey: string | undefined;

	constructor(key: K, options: GuardOptions<E, K>) {
		super(key);
		if ("authenticate" in options) {
			if (
				typeof options.authenticate !== "function" ||
				["session", "identityKey", "provider", "remember", "stamp", "stampKey"].some(
					(name) => name in options,
				)
			) {
				throw new TypeError(
					"Guard: authenticate must be a function and cannot be combined with session, identityKey, provider, remember, stamp, or stampKey",
				);
			}
			this.stampKey = undefined;
		} else {
			if (
				typeof options.session !== "function" ||
				typeof options.identityKey !== "string" ||
				typeof options.provider !== "function"
			) {
				throw new TypeError(
					"Guard: provide authenticate or all of session, identityKey, and provider",
				);
			}
			if (
				"stamp" in options &&
				options.stamp !== undefined &&
				typeof options.stamp !== "function"
			) {
				throw new TypeError("Guard: stamp must be a function");
			}
			if ("stampKey" in options && options.stampKey !== undefined) {
				if (
					typeof options.stampKey !== "string" ||
					options.stampKey.length === 0 ||
					options.stampKey === options.identityKey
				) {
					throw new TypeError(
						"Guard: stampKey must be a non-empty string distinct from identityKey",
					);
				}
			}
			this.stampKey =
				options.stamp !== undefined
					? (options.stampKey ?? defaultStampKey(options.identityKey))
					: undefined;
		}
		if (typeof options.onFailure !== "function") {
			throw new TypeError("Guard: onFailure must be a function");
		}
		this.options = options;
	}

	/**
	 * Establishes an authenticated session for `identity`, regenerating the
	 * session ID, rotating any session-bound CSRF secret, storing the SHA-256
	 * credential stamp digest when `stamp` is configured, and optionally issuing
	 * a remember-me cookie bound to the same stamp (`options.remember: true`).
	 */
	readonly login = async (
		c: Context<E>,
		identity: string,
		loginOptions?: GuardLoginOptions<E["Variables"][K]>,
	): Promise<void> => {
		if (this.options.authenticate !== undefined) {
			throw new Error("Guard#login is only available in session mode");
		}

		const { session: useSession, identityKey, provider, remember, stamp } = this.options;
		if (loginOptions?.remember === true && !remember?.issue) {
			throw new Error("Guard#login: remember: true requires a remember adapter with issue()");
		}

		const session = useSession(c);
		let rawStamp: string | undefined;
		let stampHash: string | undefined;

		if (stamp !== undefined) {
			const subject =
				loginOptions?.subject !== undefined ? loginOptions.subject : await provider(identity, c);
			if (subject === null || subject === undefined) {
				throw new Error("Guard#login: unable to resolve subject for credential stamp");
			}
			rawStamp = await stamp(subject, c);
			if (typeof rawStamp !== "string" || rawStamp.length === 0) {
				throw new Error("Guard: stamp must return a non-empty string");
			}
			stampHash = await deriveCredentialStamp(rawStamp);
		}

		if (loginOptions?.remember === true && remember?.issue) {
			await remember.issue(c, identity, rawStamp !== undefined ? { stamp: rawStamp } : undefined);
		} else if (remember?.forget) {
			await remember.forget(c);
		}

		session.set(identityKey, identity);
		if (stampHash !== undefined && this.stampKey !== undefined) {
			session.set(this.stampKey, stampHash);
		} else if (this.stampKey !== undefined) {
			session.unset(this.stampKey);
		}
		session.regenerate();
		rotateCsrfSecretIfPresent(session);
	};

	/**
	 * Ends the authenticated session: removes the identity and credential stamp
	 * from the session, regenerates the session ID (a KV/DB `SessionStorage`
	 * deletes the old record on the next commit), rotates any session-bound
	 * CSRF secret, and clears this device's remember-me cookie via
	 * `remember.forget`. With `everywhere: true`, it first revokes every
	 * remember-me token of the signed-in identity via `remember.forgetAll`.
	 *
	 * Other session values (such as a flash message set for the next page)
	 * are kept. To drop the whole session, call `SessionStorage#destroy`
	 * instead of, or after, this method.
	 */
	readonly logout = async (c: Context<E>, logoutOptions?: GuardLogoutOptions): Promise<void> => {
		if (this.options.authenticate !== undefined) {
			throw new Error("Guard#logout is only available in session mode");
		}

		const { session: useSession, identityKey, remember } = this.options;
		if (logoutOptions?.everywhere === true && !remember?.forgetAll) {
			throw new Error(
				"Guard#logout: everywhere: true requires a remember adapter with forgetAll()",
			);
		}

		const session = useSession(c);
		const identity = session.get(identityKey);
		if (logoutOptions?.everywhere === true && typeof identity === "string") {
			await remember?.forgetAll?.(identity);
		}
		await remember?.forget?.(c);

		session.unset(identityKey);
		if (this.stampKey !== undefined) session.unset(this.stampKey);
		session.regenerate();
		rotateCsrfSecretIfPresent(session);
	};

	/**
	 * The same instance as the base class's `register` (the base class field is
	 * already initialized during `super()`, so it can be safely referenced at
	 * this field's initialization time).
	 */
	readonly require: MiddlewareHandler<E> = this.register;

	protected async handle(c: Context<E>, next: Next): Promise<Response | void> {
		const options = this.options;
		const { onFailure, cacheControl = true, except = [] } = options;

		if (except.includes(c.req.path)) {
			await next();
			return;
		}

		let subject: E["Variables"][K] | null | undefined;
		if (options.authenticate !== undefined) {
			subject = await options.authenticate(c);
		} else if (options.stamp !== undefined) {
			const { session: useSession, identityKey, provider, remember, stamp } = options;
			const stampKey = this.stampKey;
			const session = useSession(c);
			const identity = session.get(identityKey);

			const clearRevokedSession = async (targetSession: Session): Promise<void> => {
				targetSession.unset(identityKey);
				if (stampKey !== undefined) targetSession.unset(stampKey);
				targetSession.regenerate();
				rotateCsrfSecretIfPresent(targetSession);
				await remember?.forget?.(c);
			};

			if (typeof identity === "string") {
				subject = await provider(identity, c);
				if (subject === null || subject === undefined) {
					await clearRevokedSession(session);
					return onFailure(c);
				}

				const storedStamp = stampKey !== undefined ? session.get(stampKey) : undefined;
				const rawExpected = await stamp(subject, c);
				const stampMatches =
					typeof storedStamp === "string" &&
					typeof rawExpected === "string" &&
					rawExpected.length > 0 &&
					constantTimeStringEqual(storedStamp, await deriveCredentialStamp(rawExpected));
				if (!stampMatches) {
					await clearRevokedSession(session);
					return onFailure(c);
				}
			} else if (remember) {
				let stampCheckedByRemember = false;
				let expectedIdentity: string | undefined;
				let rememberedSubject: E["Variables"][K] | null | undefined;
				let rememberedStampHash: string | undefined;

				const rememberedIdentity = await remember.consume(c, {
					expectedStamp: async (candidateIdentity) => {
						stampCheckedByRemember = true;
						expectedIdentity = candidateIdentity;
						rememberedSubject = undefined;
						rememberedStampHash = undefined;
						const candidate = await provider(candidateIdentity, c);
						if (candidate === null || candidate === undefined) return null;
						const rawStamp = await stamp(candidate, c);
						if (typeof rawStamp !== "string" || rawStamp.length === 0) return null;
						rememberedSubject = candidate;
						rememberedStampHash = await deriveCredentialStamp(rawStamp);
						return rawStamp;
					},
				});

				if (
					typeof rememberedIdentity === "string" &&
					stampCheckedByRemember &&
					rememberedIdentity === expectedIdentity &&
					rememberedSubject !== null &&
					rememberedSubject !== undefined &&
					rememberedStampHash !== undefined
				) {
					session.set(identityKey, rememberedIdentity);
					if (stampKey !== undefined) session.set(stampKey, rememberedStampHash);
					session.regenerate();
					rotateCsrfSecretIfPresent(session);
					subject = rememberedSubject;
				} else {
					if (typeof rememberedIdentity === "string") {
						await remember.forget?.(c);
					}
					return onFailure(c);
				}
			} else {
				return onFailure(c);
			}
		} else {
			const { session: useSession, identityKey, provider, remember } = options;
			const session = useSession(c);
			let identity = session.get(identityKey);

			if (typeof identity !== "string" && remember) {
				const rememberedIdentity = await remember.consume(c);
				if (typeof rememberedIdentity === "string") {
					session.set(identityKey, rememberedIdentity);
					session.regenerate();
					rotateCsrfSecretIfPresent(session);
					identity = rememberedIdentity;
				}
			}

			if (typeof identity !== "string") {
				return onFailure(c);
			}

			subject = await provider(identity, c);
		}

		if (subject === null || subject === undefined) {
			return onFailure(c);
		}

		c.set(this.key, subject);
		await next();

		if (cacheControl) {
			c.header("Cache-Control", "no-store");
		}
	}

	protected registerHint(): string {
		return "Apply Guard's `require` middleware";
	}
}
