/**
 * Verifies `OAuthFlow` (`@tknf/oven/auth`): session-bound `state`, PKCE `code_verifier`,
 * and OIDC `nonce` generation/consumption, query and form_post callbacks, single-use
 * state replay prevention, error codes, and OIDC ID token signature/claim validation
 * via `hono/jwt`'s `verifyWithJwks`.
 */
import { Hono } from "hono";
import { sign } from "hono/jwt";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { OAuthClient, OAuthError } from "../../src/auth/oauth.js";
import { OAuthFlow, OAuthFlowError } from "../../src/auth/oauth_flow.js";
import type {
	OAuthFlowJwksOptions,
	OAuthFlowResult,
	OAuthJwksKey,
} from "../../src/auth/oauth_flow.js";
import { InMemorySessionStorage } from "../../src/session/in_memory_session_storage.js";
import type { Session } from "../../src/session/session.js";
import { SessionAccessor } from "../../src/session/session_accessor.js";

type TestEnv = { Variables: { session: Session } };

type JwkKeyPair = {
	publicJwk: OAuthJwksKey;
	privateJwk: OAuthJwksKey;
};

const createRsaKeyPair = async (kid: string): Promise<JwkKeyPair> => {
	const pair = await crypto.subtle.generateKey(
		{
			name: "RSASSA-PKCS1-v1_5",
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: "SHA-256",
		},
		true,
		["sign", "verify"],
	);
	const rawPublic = await crypto.subtle.exportKey("jwk", pair.publicKey);
	const rawPrivate = await crypto.subtle.exportKey("jwk", pair.privateKey);
	return {
		publicJwk: { ...rawPublic, kid, alg: "RS256", use: "sig" },
		privateJwk: { ...rawPrivate, kid, alg: "RS256", use: "sig" },
	};
};

const createEcKeyPair = async (kid: string): Promise<JwkKeyPair> => {
	const pair = await crypto.subtle.generateKey(
		{
			name: "ECDSA",
			namedCurve: "P-256",
		},
		true,
		["sign", "verify"],
	);
	const rawPublic = await crypto.subtle.exportKey("jwk", pair.publicKey);
	const rawPrivate = await crypto.subtle.exportKey("jwk", pair.privateKey);
	return {
		publicJwk: { ...rawPublic, kid, alg: "ES256", use: "sig" },
		privateJwk: { ...rawPrivate, kid, alg: "ES256", use: "sig" },
	};
};

const extractCookiePair = (response: Response): string => {
	const raw = response.headers.get("set-cookie");
	if (!raw) throw new Error("Expected Set-Cookie header");
	return raw.split(";")[0] ?? "";
};

const buildClient = (fetchImpl: typeof fetch): OAuthClient =>
	new OAuthClient({
		authorizationEndpoint: "https://provider.example.com/authorize",
		tokenEndpoint: "https://provider.example.com/token",
		clientId: "client-1",
		clientSecret: "secret-1",
		fetch: fetchImpl,
	});

describe("OAuthFlow", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	test("validates constructor options eagerly", () => {
		const storage = new InMemorySessionStorage();
		const sessionAccessor = new SessionAccessor<TestEnv, "session">("session", storage);
		const client = buildClient(vi.fn<typeof fetch>());

		expect(
			() => new OAuthFlow<TestEnv>({ client, session: sessionAccessor.use, sessionKey: "" }),
		).toThrow(RangeError);
		expect(
			() => new OAuthFlow<TestEnv>({ client, session: sessionAccessor.use, ttlSeconds: 0 }),
		).toThrow(RangeError);
		expect(
			() => new OAuthFlow<TestEnv>({ client, session: sessionAccessor.use, ttlSeconds: 1.5 }),
		).toThrow(RangeError);
		expect(
			() =>
				new OAuthFlow<TestEnv>({
					client,
					session: sessionAccessor.use,
					nonce: false,
					jwks: { issuer: "https://issuer.example.com", keys: [{ kty: "RSA" }] },
				}),
		).toThrow(/nonce/);
		expect(
			() =>
				new OAuthFlow<TestEnv>({
					client,
					session: sessionAccessor.use,
					jwks: { issuer: "", keys: [{ kty: "RSA" }] },
				}),
		).toThrow(RangeError);
		expect(
			() =>
				new OAuthFlow<TestEnv>({
					client,
					session: sessionAccessor.use,
					jwks: { issuer: "https://issuer.example.com" },
				}),
		).toThrow(/jwksUri or at least one key/);
		expect(
			() =>
				new OAuthFlow<TestEnv>({
					client,
					session: sessionAccessor.use,
					jwks: {
						issuer: "https://issuer.example.com",
						keys: [{ kty: "RSA" }],
						allowedAlgorithms: [],
					},
				}),
		).toThrow(RangeError);
		expect(
			() =>
				new OAuthFlow<TestEnv>({
					client,
					session: sessionAccessor.use,
					jwks: {
						issuer: "https://issuer.example.com",
						jwksUri: "https://issuer.example.com/jwks",
						timeoutMs: 0,
					},
				}),
		).toThrow(RangeError);
	});

	test("runs begin and complete end-to-end with PKCE, nonce, non-overridable reserved params, and single-use consumption", async () => {
		const storage = new InMemorySessionStorage();
		const sessionAccessor = new SessionAccessor<TestEnv, "session">("session", storage);
		const tokenFetch = vi.fn<typeof fetch>(
			async () =>
				new Response(
					JSON.stringify({ access_token: "access-1", token_type: "Bearer", expires_in: 3600 }),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
		);
		const flow = new OAuthFlow<TestEnv>({
			client: buildClient(tokenFetch),
			session: sessionAccessor.use,
			redirectUri: "https://app.example.com/auth/callback",
			scopes: ["openid", "email"],
		});

		const app = new Hono<TestEnv>()
			.use(sessionAccessor.register)
			.get("/auth/start", (c) =>
				flow.begin(c, {
					extraParams: {
						prompt: "select_account",
						state: "attacker-state",
						nonce: "attacker-nonce",
						code_challenge: "attacker-challenge",
					},
				}),
			)
			.get("/auth/callback", async (c) => {
				try {
					const result = await flow.complete(c);
					return c.json({
						accessToken: result.tokens.accessToken,
						nonce: result.nonce,
					});
				} catch (error) {
					if (error instanceof OAuthFlowError) {
						return c.json({ code: error.code }, 400);
					}
					throw error;
				}
			});

		const beginResponse = await app.request("http://localhost/auth/start");
		expect(beginResponse.status).toBe(302);
		expect(beginResponse.headers.get("cache-control")).toBe("no-store");

		const location = beginResponse.headers.get("location");
		if (!location) throw new Error("Expected Location header");
		const authUrl = new URL(location);
		const state = authUrl.searchParams.get("state");
		const nonce = authUrl.searchParams.get("nonce");
		expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(authUrl.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
		expect(authUrl.searchParams.get("scope")).toBe("openid email");
		expect(authUrl.searchParams.get("prompt")).toBe("select_account");
		expect(state).not.toBe("attacker-state");
		expect(nonce).not.toBe("attacker-nonce");

		const cookie = extractCookiePair(beginResponse);
		const callbackUrl = `http://localhost/auth/callback?code=auth-code-1&state=${encodeURIComponent(state ?? "")}`;
		const completeResponse = await app.request(callbackUrl, {
			headers: { cookie },
		});
		expect(completeResponse.status).toBe(200);
		expect(await completeResponse.json()).toEqual({ accessToken: "access-1", nonce });

		expect(tokenFetch).toHaveBeenCalledTimes(1);
		const body = new URLSearchParams(
			typeof tokenFetch.mock.calls[0]?.[1]?.body === "string"
				? tokenFetch.mock.calls[0][1].body
				: "",
		);
		expect(body.get("code")).toBe("auth-code-1");
		expect(body.get("redirect_uri")).toBe("https://app.example.com/auth/callback");
		expect(body.get("code_verifier")).toMatch(/^[A-Za-z0-9_-]{43}$/);

		// Replaying the same callback request must fail because state was consumed single-use.
		const replayCookie = extractCookiePair(completeResponse) || cookie;
		const replayResponse = await app.request(callbackUrl, {
			headers: { cookie: replayCookie },
		});
		expect(replayResponse.status).toBe(400);
		expect(await replayResponse.json()).toEqual({ code: "missing_state" });
	});

	test("supports buildAuthorizationUrl, dynamic redirectUri, POST form_post callbacks, and pkce/nonce false", async () => {
		const storage = new InMemorySessionStorage();
		const sessionAccessor = new SessionAccessor<TestEnv, "session">("session", storage);
		const tokenFetch = vi.fn<typeof fetch>(
			async () =>
				new Response(JSON.stringify({ access_token: "access-post", token_type: "Bearer" }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
		);
		const flow = new OAuthFlow<TestEnv>({
			client: buildClient(tokenFetch),
			session: sessionAccessor.use,
			redirectUri: (c) => `${new URL(c.req.url).origin}/callback`,
			pkce: false,
			nonce: false,
		});

		const app = new Hono<TestEnv>()
			.use(sessionAccessor.register)
			.get("/url", async (c) => c.text(await flow.buildAuthorizationUrl(c)))
			.post("/callback", async (c) => c.json(await flow.complete(c)));

		const urlRes = await app.request("https://app.example.com/url");
		const authUrl = new URL(await urlRes.text());
		expect(authUrl.searchParams.get("redirect_uri")).toBe("https://app.example.com/callback");
		expect(authUrl.searchParams.has("code_challenge")).toBe(false);
		expect(authUrl.searchParams.has("nonce")).toBe(false);

		const state = authUrl.searchParams.get("state") ?? "";
		const cookie = extractCookiePair(urlRes);
		const postRes = await app.request("https://app.example.com/callback", {
			method: "POST",
			headers: { cookie },
			body: new URLSearchParams({ code: "code-post", state }),
		});
		expect(postRes.status).toBe(200);
		expect(await postRes.json()).toMatchObject({ tokens: { accessToken: "access-post" } });

		const body = new URLSearchParams(
			typeof tokenFetch.mock.calls[0]?.[1]?.body === "string"
				? tokenFetch.mock.calls[0][1].body
				: "",
		);
		expect(body.has("code_verifier")).toBe(false);
	});

	test("enforces error matrix for missing, corrupt, expired, mismatched, and provider-error callbacks", async () => {
		const storage = new InMemorySessionStorage();
		const sessionAccessor = new SessionAccessor<TestEnv, "session">("session", storage);
		const tokenFetch = vi.fn<typeof fetch>();
		const flow = new OAuthFlow<TestEnv>({
			client: buildClient(tokenFetch),
			session: sessionAccessor.use,
			redirectUri: "https://app.example.com/callback",
			ttlSeconds: 60,
		});

		const app = new Hono<TestEnv>()
			.use(sessionAccessor.register)
			.get("/begin", (c) => flow.begin(c))
			.get("/corrupt", (c) => {
				sessionAccessor.use(c).set("oven_oauth_flow", "bad-string");
				return c.text("seeded");
			})
			.get("/callback", async (c) => {
				try {
					const expectedRedirect = c.req.query("expectedRedirect");
					return c.json(
						await flow.complete(
							c,
							expectedRedirect ? { redirectUri: expectedRedirect } : undefined,
						),
					);
				} catch (error) {
					if (error instanceof OAuthFlowError) {
						return c.json({ type: "flow", code: error.code }, 400);
					}
					if (error instanceof OAuthError) {
						return c.json(
							{ type: "oauth", error: error.error, description: error.errorDescription },
							400,
						);
					}
					throw error;
				}
			});

		// Missing state in session
		const missingRes = await app.request("http://localhost/callback?code=c&state=s");
		expect(await missingRes.json()).toEqual({ type: "flow", code: "missing_state" });

		// Corrupt state in session
		const corruptSeed = await app.request("http://localhost/corrupt");
		const corruptRes = await app.request("http://localhost/callback?code=c&state=s", {
			headers: { cookie: extractCookiePair(corruptSeed) },
		});
		expect(await corruptRes.json()).toEqual({ type: "flow", code: "missing_state" });

		// Mismatched state preserves valid pending state and does NOT exchange code
		const begin1 = await app.request("http://localhost/begin");
		const state1 = new URL(begin1.headers.get("location") ?? "").searchParams.get("state") ?? "";
		const cookie1 = extractCookiePair(begin1);
		const mismatchRes = await app.request("http://localhost/callback?code=c&state=wrong-state", {
			headers: { cookie: cookie1 },
		});
		expect(await mismatchRes.json()).toEqual({ type: "flow", code: "invalid_state" });
		expect(tokenFetch).not.toHaveBeenCalled();

		// Missing code after valid state consumes state and rejects
		const missingCodeRes = await app.request(
			`http://localhost/callback?state=${encodeURIComponent(state1)}`,
			{ headers: { cookie: cookie1 } },
		);
		expect(await missingCodeRes.json()).toEqual({ type: "flow", code: "missing_code" });

		// Redirect URI mismatch consumes state and rejects
		const begin2 = await app.request("http://localhost/begin");
		const state2 = new URL(begin2.headers.get("location") ?? "").searchParams.get("state") ?? "";
		const cookie2 = extractCookiePair(begin2);
		const redirectMismatchRes = await app.request(
			`http://localhost/callback?code=c&state=${encodeURIComponent(state2)}&expectedRedirect=${encodeURIComponent("https://evil.example.com/cb")}`,
			{ headers: { cookie: cookie2 } },
		);
		expect(await redirectMismatchRes.json()).toEqual({
			type: "flow",
			code: "redirect_uri_mismatch",
		});

		// Provider error callback with matching state throws OAuthError and consumes state
		const begin3 = await app.request("http://localhost/begin");
		const state3 = new URL(begin3.headers.get("location") ?? "").searchParams.get("state") ?? "";
		const cookie3 = extractCookiePair(begin3);
		const errorRes = await app.request(
			`http://localhost/callback?error=access_denied&error_description=User%20cancelled&state=${encodeURIComponent(state3)}`,
			{ headers: { cookie: cookie3 } },
		);
		expect(await errorRes.json()).toEqual({
			type: "oauth",
			error: "access_denied",
			description: "User cancelled",
		});

		// Expired state
		const begin4 = await app.request("http://localhost/begin");
		const state4 = new URL(begin4.headers.get("location") ?? "").searchParams.get("state") ?? "";
		const cookie4 = extractCookiePair(begin4);
		vi.advanceTimersByTime(60_000);
		const expiredRes = await app.request(
			`http://localhost/callback?code=c&state=${encodeURIComponent(state4)}`,
			{ headers: { cookie: cookie4 } },
		);
		expect(await expiredRes.json()).toEqual({ type: "flow", code: "expired_state" });
		expect(tokenFetch).not.toHaveBeenCalled();

		// Missing redirectUri throws when begin is called without redirectUri
		const flowNoRedirect = new OAuthFlow<TestEnv>({
			client: buildClient(tokenFetch),
			session: sessionAccessor.use,
		});
		const noRedirectApp = new Hono<TestEnv>()
			.use(sessionAccessor.register)
			.onError((err, c) => c.text(err.message, 500))
			.get("/begin", (c) => flowNoRedirect.begin(c));
		const noRedirectRes = await noRedirectApp.request("http://localhost/begin");
		expect(noRedirectRes.status).toBe(500);
	});

	test("verifies OIDC ID tokens with verifyWithJwks (static keys and remote jwksUri) and enforces claims", async () => {
		const rsa = await createRsaKeyPair("rsa-1");
		const otherRsa = await createRsaKeyPair("rsa-1");
		const ec = await createEcKeyPair("ec-1");
		const nowSec = Math.floor(Date.now() / 1000);

		const runCallback = async (options: {
			idToken?: string;
			jwksOptions: OAuthFlowJwksOptions;
			buildToken?: (nonce: string) => Promise<string>;
		}) => {
			const storage = new InMemorySessionStorage();
			const sessionAccessor = new SessionAccessor<TestEnv, "session">("session", storage);
			let capturedNonce = "";

			const tokenFetch = vi.fn<typeof fetch>(async () => {
				const token = options.buildToken
					? await options.buildToken(capturedNonce)
					: options.idToken;
				return new Response(
					JSON.stringify({
						access_token: "access-1",
						token_type: "Bearer",
						...(token !== undefined ? { id_token: token } : {}),
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			});

			const flow = new OAuthFlow<TestEnv>({
				client: buildClient(tokenFetch),
				session: sessionAccessor.use,
				redirectUri: "https://app.example.com/callback",
				jwks: options.jwksOptions,
			});

			let callbackOutcome: OAuthFlowResult | undefined;
			let callbackError: unknown;
			const app = new Hono<TestEnv>()
				.use(sessionAccessor.register)
				.onError((err, c) => {
					callbackError = err;
					return c.text("err", 500);
				})
				.get("/begin", (c) => flow.begin(c))
				.get("/callback", async (c) => {
					callbackOutcome = await flow.complete(c);
					return c.text("ok");
				});

			const beginRes = await app.request("http://localhost/begin");
			const authUrl = new URL(beginRes.headers.get("location") ?? "");
			capturedNonce = authUrl.searchParams.get("nonce") ?? "";
			const state = authUrl.searchParams.get("state") ?? "";
			const cookie = extractCookiePair(beginRes);

			const callbackRes = await app.request(
				`http://localhost/callback?code=c&state=${encodeURIComponent(state)}`,
				{ headers: { cookie } },
			);
			if (callbackError !== undefined) throw callbackError;
			return {
				outcome: { status: callbackRes.status, body: callbackOutcome },
				nonce: capturedNonce,
			};
		};

		// 1. Valid OIDC token with static JWKS keys
		const validRes = await runCallback({
			jwksOptions: {
				issuer: "https://issuer.example.com",
				keys: [rsa.publicJwk],
			},
			buildToken: (nonce) =>
				sign(
					{
						iss: "https://issuer.example.com",
						sub: "user-123",
						aud: "client-1",
						exp: nowSec + 300,
						iat: nowSec,
						nonce,
						email: "alice@example.com",
					},
					rsa.privateJwk,
				),
		});
		expect(validRes.outcome.body?.idTokenClaims).toMatchObject({
			iss: "https://issuer.example.com",
			sub: "user-123",
			aud: "client-1",
			nonce: validRes.nonce,
			email: "alice@example.com",
		});

		// 2. Valid OIDC token fetched via remote jwksUri + timeoutMs AbortSignal forwarding
		const globalFetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				new Response(JSON.stringify({ keys: [rsa.publicJwk] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
		);
		const jwksUriRes = await runCallback({
			jwksOptions: {
				issuer: "https://issuer.example.com",
				jwksUri: "https://issuer.example.com/.well-known/jwks.json",
				timeoutMs: 2500,
			},
			buildToken: (nonce) =>
				sign(
					{
						iss: "https://issuer.example.com",
						sub: "user-456",
						aud: ["client-1", "extra-aud"],
						azp: "client-1",
						exp: nowSec + 300,
						nonce,
					},
					rsa.privateJwk,
				),
		});
		expect(jwksUriRes.outcome.body?.idTokenClaims?.sub).toBe("user-456");
		expect(globalFetchSpy).toHaveBeenCalledTimes(1);
		expect(globalFetchSpy.mock.calls[0]?.[1]?.signal).toBeDefined();
		globalFetchSpy.mockRestore();

		// 3. Missing id_token
		await expect(
			runCallback({
				jwksOptions: { issuer: "https://issuer.example.com", keys: [rsa.publicJwk] },
			}),
		).rejects.toMatchObject({ name: "OAuthFlowError", code: "missing_id_token" });

		// 4. Bad signature does NOT leak raw JWT
		const badSigToken = await sign(
			{
				iss: "https://issuer.example.com",
				sub: "user-1",
				aud: "client-1",
				exp: nowSec + 300,
				nonce: "n",
			},
			otherRsa.privateJwk,
		);
		const badSigOutcome = runCallback({
			jwksOptions: { issuer: "https://issuer.example.com", keys: [rsa.publicJwk] },
			idToken: badSigToken,
		});
		await expect(badSigOutcome).rejects.toMatchObject({
			name: "OAuthFlowError",
			code: "invalid_id_token",
		});
		const capturedError = await badSigOutcome.catch((error: unknown) => error);
		expect(capturedError).toBeInstanceOf(OAuthFlowError);
		if (capturedError instanceof OAuthFlowError) {
			expect(capturedError.message).not.toContain(badSigToken);
			expect(capturedError.cause).toBeInstanceOf(Error);
			if (capturedError.cause instanceof Error) {
				expect(capturedError.cause.message).not.toContain(badSigToken);
			}
		}

		// 5. Wrong issuer / audience / expired / missing exp / missing sub / azp / alg / HS256 / bad nonce
		await expect(
			runCallback({
				jwksOptions: { issuer: "https://issuer.example.com", keys: [rsa.publicJwk] },
				buildToken: (nonce) =>
					sign(
						{
							iss: "https://wrong.example.com",
							sub: "u",
							aud: "client-1",
							exp: nowSec + 60,
							nonce,
						},
						rsa.privateJwk,
					),
			}),
		).rejects.toMatchObject({ code: "invalid_id_token" });

		await expect(
			runCallback({
				jwksOptions: { issuer: "https://issuer.example.com", keys: [rsa.publicJwk] },
				buildToken: (nonce) =>
					sign(
						{
							iss: "https://issuer.example.com",
							sub: "u",
							aud: "wrong-client",
							exp: nowSec + 60,
							nonce,
						},
						rsa.privateJwk,
					),
			}),
		).rejects.toMatchObject({ code: "invalid_id_token" });

		await expect(
			runCallback({
				jwksOptions: { issuer: "https://issuer.example.com", keys: [rsa.publicJwk] },
				buildToken: (nonce) =>
					sign(
						{
							iss: "https://issuer.example.com",
							sub: "u",
							aud: "client-1",
							exp: nowSec - 61,
							nonce,
						},
						rsa.privateJwk,
					),
			}),
		).rejects.toMatchObject({ code: "invalid_id_token" });

		await expect(
			runCallback({
				jwksOptions: { issuer: "https://issuer.example.com", keys: [rsa.publicJwk] },
				buildToken: (nonce) =>
					sign(
						{ iss: "https://issuer.example.com", sub: "u", aud: "client-1", nonce },
						rsa.privateJwk,
					),
			}),
		).rejects.toMatchObject({ code: "invalid_id_token" });

		await expect(
			runCallback({
				jwksOptions: { issuer: "https://issuer.example.com", keys: [rsa.publicJwk] },
				buildToken: (nonce) =>
					sign(
						{ iss: "https://issuer.example.com", aud: "client-1", exp: nowSec + 60, nonce },
						rsa.privateJwk,
					),
			}),
		).rejects.toMatchObject({ code: "invalid_id_token" });

		await expect(
			runCallback({
				jwksOptions: { issuer: "https://issuer.example.com", keys: [rsa.publicJwk] },
				buildToken: (nonce) =>
					sign(
						{
							iss: "https://issuer.example.com",
							sub: "u",
							aud: ["client-1", "other-aud"],
							exp: nowSec + 60,
							nonce,
						},
						rsa.privateJwk,
					),
			}),
		).rejects.toMatchObject({ code: "invalid_id_token" });

		await expect(
			runCallback({
				jwksOptions: { issuer: "https://issuer.example.com", keys: [rsa.publicJwk] },
				buildToken: (nonce) =>
					sign(
						{
							iss: "https://issuer.example.com",
							sub: "u",
							aud: ["client-1", "other-aud"],
							azp: "other-aud",
							exp: nowSec + 60,
							nonce,
						},
						rsa.privateJwk,
					),
			}),
		).rejects.toMatchObject({ code: "invalid_id_token" });

		await expect(
			runCallback({
				jwksOptions: {
					issuer: "https://issuer.example.com",
					keys: [rsa.publicJwk, ec.publicJwk],
					allowedAlgorithms: ["RS256"],
				},
				buildToken: (nonce) =>
					sign(
						{
							iss: "https://issuer.example.com",
							sub: "u",
							aud: "client-1",
							exp: nowSec + 60,
							nonce,
						},
						ec.privateJwk,
					),
			}),
		).rejects.toMatchObject({ code: "invalid_id_token" });

		await expect(
			runCallback({
				jwksOptions: { issuer: "https://issuer.example.com", keys: [rsa.publicJwk] },
				buildToken: (nonce) =>
					sign(
						{
							iss: "https://issuer.example.com",
							sub: "u",
							aud: "client-1",
							exp: nowSec + 60,
							nonce,
						},
						"shared-secret",
						"HS256",
					),
			}),
		).rejects.toMatchObject({ code: "invalid_id_token" });

		await expect(
			runCallback({
				jwksOptions: { issuer: "https://issuer.example.com", keys: [rsa.publicJwk] },
				buildToken: () =>
					sign(
						{
							iss: "https://issuer.example.com",
							sub: "u",
							aud: "client-1",
							exp: nowSec + 60,
							nonce: "wrong-nonce",
						},
						rsa.privateJwk,
					),
			}),
		).rejects.toMatchObject({ code: "invalid_nonce" });

		// 6. JWKS fetch errors propagate as infrastructure errors instead of being masked as invalid_id_token
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("error", { status: 503 }));
		await expect(
			runCallback({
				jwksOptions: {
					issuer: "https://issuer.example.com",
					jwksUri: "https://issuer.example.com/.well-known/jwks.json",
				},
				buildToken: (nonce) =>
					sign(
						{
							iss: "https://issuer.example.com",
							sub: "u",
							aud: "client-1",
							exp: nowSec + 60,
							nonce,
						},
						rsa.privateJwk,
					),
			}),
		).rejects.toThrow(/failed to fetch JWKS/);

		// 7. Clock skew tolerance defaults to 60s on exp/nbf/iat and honors explicit clockToleranceSeconds: 0
		const withinDefaultSkew = await runCallback({
			jwksOptions: { issuer: "https://issuer.example.com", keys: [rsa.publicJwk] },
			buildToken: (nonce) =>
				sign(
					{
						iss: "https://issuer.example.com",
						sub: "u",
						aud: "client-1",
						exp: nowSec - 5,
						nbf: nowSec + 30,
						iat: nowSec + 30,
						nonce,
					},
					rsa.privateJwk,
				),
		});
		expect(withinDefaultSkew.outcome.status).toBe(200);

		await expect(
			runCallback({
				jwksOptions: {
					issuer: "https://issuer.example.com",
					keys: [rsa.publicJwk],
					clockToleranceSeconds: 0,
				},
				buildToken: (nonce) =>
					sign(
						{
							iss: "https://issuer.example.com",
							sub: "u",
							aud: "client-1",
							exp: nowSec - 5,
							nonce,
						},
						rsa.privateJwk,
					),
			}),
		).rejects.toMatchObject({ code: "invalid_id_token" });

		for (const skewedClaims of [{ nbf: nowSec + 61 }, { iat: nowSec + 61 }]) {
			await expect(
				runCallback({
					jwksOptions: { issuer: "https://issuer.example.com", keys: [rsa.publicJwk] },
					buildToken: (nonce) =>
						sign(
							{
								iss: "https://issuer.example.com",
								sub: "u",
								aud: "client-1",
								exp: nowSec + 300,
								...skewedClaims,
								nonce,
							},
							rsa.privateJwk,
						),
				}),
			).rejects.toMatchObject({ code: "invalid_id_token" });
		}

		// 8. Malformed non-JWT and corrupt-base64 id_tokens map to invalid_id_token without leaking raw token
		for (const malformedToken of ["not-a-jwt", "!!!.???.***", "a.b.c"]) {
			const malformedErr = await runCallback({
				jwksOptions: { issuer: "https://issuer.example.com", keys: [rsa.publicJwk] },
				idToken: malformedToken,
			}).catch((error: unknown) => error);
			expect(malformedErr).toMatchObject({ name: "OAuthFlowError", code: "invalid_id_token" });
			if (malformedErr instanceof OAuthFlowError && malformedErr.cause instanceof Error) {
				expect(malformedErr.cause.message).not.toContain(malformedToken);
			}
		}
	});

	test("hardens client/jwks constructor checks, cross-client state, redirectUri matching, tampered PKCE/nonce, reserved scope, and POST form_post callbacks", async () => {
		const storage = new InMemorySessionStorage();
		const sessionAccessor = new SessionAccessor<TestEnv, "session">("session", storage);
		const emptyIdClient = new OAuthClient({
			authorizationEndpoint: "https://provider.example.com/authorize",
			tokenEndpoint: "https://provider.example.com/token",
			clientId: "",
			clientSecret: "s",
		});
		expect(
			() => new OAuthFlow<TestEnv>({ client: emptyIdClient, session: sessionAccessor.use }),
		).toThrow(RangeError);

		const validClient = buildClient(vi.fn<typeof fetch>());
		for (const badJwks of [
			{ issuer: /issuer/g, keys: [{ kty: "RSA" }] },
			{ issuer: /issuer/y, keys: [{ kty: "RSA" }] },
			{ issuer: "https://issuer.example.com", audience: "", keys: [{ kty: "RSA" }] },
			{ issuer: "https://issuer.example.com", audience: [], keys: [{ kty: "RSA" }] },
			{ issuer: "https://issuer.example.com", audience: ["client-1", ""], keys: [{ kty: "RSA" }] },
			{ issuer: "https://issuer.example.com", audience: /client/g, keys: [{ kty: "RSA" }] },
			{ issuer: "https://issuer.example.com", clockToleranceSeconds: -1, keys: [{ kty: "RSA" }] },
			{
				issuer: "https://issuer.example.com",
				clockToleranceSeconds: Number.NaN,
				keys: [{ kty: "RSA" }],
			},
		]) {
			expect(
				() =>
					new OAuthFlow<TestEnv>({
						client: validClient,
						session: sessionAccessor.use,
						jwks: badJwks,
					}),
			).toThrow(RangeError);
		}

		// Reserved `scope` in extraParams is ignored.
		const scopeFetch = vi.fn<typeof fetch>(
			async () =>
				new Response(JSON.stringify({ access_token: "ok", token_type: "Bearer" }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
		);
		const flowA = new OAuthFlow<TestEnv>({
			client: buildClient(scopeFetch),
			session: sessionAccessor.use,
			redirectUri: "https://app.example.com/callback",
			scopes: ["openid"],
		});
		const otherClient = new OAuthClient({
			authorizationEndpoint: "https://other.example.com/authorize",
			tokenEndpoint: "https://other.example.com/token",
			clientId: "other-client",
			clientSecret: "other-secret",
			fetch: scopeFetch,
		});
		const flowB = new OAuthFlow<TestEnv>({
			client: otherClient,
			session: sessionAccessor.use,
			redirectUri: "https://app.example.com/callback",
		});

		const app = new Hono<TestEnv>()
			.use(sessionAccessor.register)
			.get("/start", (c) => flowA.begin(c, { extraParams: { scope: "admin", prompt: "consent" } }))
			.get("/start-alt", (c) =>
				flowA.begin(c, { redirectUri: "https://evil.example.com/other-callback" }),
			)
			.get("/tamper-pkce", (c) => {
				const session = sessionAccessor.use(c);
				session.set("oven_oauth_flow", {
					state: "s-pkce",
					clientId: "client-1",
					redirectUri: "https://app.example.com/callback",
					expiresAt: Date.now() + 60_000,
					nonce: "n-1",
				});
				return c.text("ok");
			})
			.get("/tamper-nonce", (c) => {
				const session = sessionAccessor.use(c);
				session.set("oven_oauth_flow", {
					state: "s-nonce",
					clientId: "client-1",
					redirectUri: "https://app.example.com/callback",
					expiresAt: Date.now() + 60_000,
					codeVerifier: "v-1",
				});
				return c.text("ok");
			})
			.all("/callback-a", async (c) => {
				try {
					return c.json(await flowA.complete(c));
				} catch (error) {
					if (error instanceof OAuthFlowError) return c.json({ code: error.code }, 400);
					throw error;
				}
			})
			.get("/callback-b", async (c) => {
				try {
					return c.json(await flowB.complete(c));
				} catch (error) {
					if (error instanceof OAuthFlowError) return c.json({ code: error.code }, 400);
					throw error;
				}
			});

		const startRes = await app.request("http://localhost/start");
		const startUrl = new URL(startRes.headers.get("location") ?? "");
		expect(startUrl.searchParams.get("scope")).toBe("openid");
		expect(startUrl.searchParams.get("prompt")).toBe("consent");
		const startState = startUrl.searchParams.get("state") ?? "";
		const startCookie = extractCookiePair(startRes);

		// Cross-client state cannot be redeemed by flowB sharing sessionKey.
		const crossClient = await app.request(
			`http://localhost/callback-b?code=c&state=${encodeURIComponent(startState)}`,
			{ headers: { cookie: startCookie } },
		);
		expect(crossClient.status).toBe(400);
		expect(await crossClient.json()).toEqual({ code: "invalid_state" });
		expect(scopeFetch).not.toHaveBeenCalled();

		// Constructor redirectUri mismatch caught even when complete(c) omits options.redirectUri.
		const altRes = await app.request("http://localhost/start-alt");
		const altState = new URL(altRes.headers.get("location") ?? "").searchParams.get("state") ?? "";
		const altResCb = await app.request(
			`http://localhost/callback-a?code=c&state=${encodeURIComponent(altState)}`,
			{ headers: { cookie: extractCookiePair(altRes) } },
		);
		expect(await altResCb.json()).toEqual({ code: "redirect_uri_mismatch" });

		// Tampered session state missing codeVerifier or nonce fails BEFORE exchangeCode.
		const pkceSeed = await app.request("http://localhost/tamper-pkce");
		const pkceCb = await app.request("http://localhost/callback-a?code=c&state=s-pkce", {
			headers: { cookie: extractCookiePair(pkceSeed) },
		});
		expect(await pkceCb.json()).toEqual({ code: "invalid_state" });

		const nonceSeed = await app.request("http://localhost/tamper-nonce");
		const nonceCb = await app.request("http://localhost/callback-a?code=c&state=s-nonce", {
			headers: { cookie: extractCookiePair(nonceSeed) },
		});
		expect(await nonceCb.json()).toEqual({ code: "invalid_nonce" });
		expect(scopeFetch).not.toHaveBeenCalled();

		// POST callback rejects non-form Content-Type (without query fallback) and oversized form_post (> 64 KiB).
		const postStart = await app.request("http://localhost/start");
		const postState =
			new URL(postStart.headers.get("location") ?? "").searchParams.get("state") ?? "";
		const postCookie = extractCookiePair(postStart);

		const jsonPost = await app.request(
			`http://localhost/callback-a?code=c&state=${encodeURIComponent(postState)}`,
			{
				method: "POST",
				headers: { cookie: postCookie, "content-type": "application/json" },
				body: JSON.stringify({ code: "c", state: postState }),
			},
		);
		expect(await jsonPost.json()).toEqual({ code: "invalid_state" });

		const hugeBody = new URLSearchParams({
			code: "c",
			state: postState,
			pad: "x".repeat(70_000),
		});
		const oversizedPost = await app.request("http://localhost/callback-a", {
			method: "POST",
			headers: { cookie: postCookie },
			body: hugeBody,
		});
		expect(await oversizedPost.json()).toEqual({ code: "invalid_state" });
		expect(scopeFetch).not.toHaveBeenCalled();
	});
});
