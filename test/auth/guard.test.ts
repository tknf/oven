/**
 * Tests `Guard` (authentication guard) (docs/testing.md L1).
 * Combines a real `InMemorySessionStorage` + `SessionAccessor` and verifies: missing
 * identifier, delegation to `onFailure` on provider failure, `use` on success, `use`
 * throwing on a route without the middleware applied, the identity-provider pattern,
 * the default `Cache-Control: no-store` behavior and disabling it, `require` operating
 * as the same instance as `register`, `remember` (remember-me token) integration, and
 * the `except` exact-match path exclusion.
 */
import type { Env } from "hono";
import { Hono } from "hono";
import { describe, expect, test, vi } from "vite-plus/test";
import { InMemoryKeyValueStore } from "../../src/kv/in_memory_key_value_store.js";
import { Csrf } from "../../src/security/csrf.js";
import { Guard } from "../../src/auth/guard.js";
import { RememberToken } from "../../src/auth/remember_token.js";
import { CookieSessionStorage } from "../../src/session/cookie_session_storage.js";
import { InMemorySessionStorage } from "../../src/session/in_memory_session_storage.js";
import { SessionAccessor } from "../../src/session/session_accessor.js";
import type { Session } from "../../src/session/session.js";

type Account = { id: string; name: string };
type AppEnv = Env & { Variables: { session: Session; account: Account } };

const toCookieHeader = (setCookieValue: string): string => {
	const [pair] = setCookieValue.split(";");
	if (!pair) throw new Error("Set-Cookie value is empty");
	return pair;
};

/** Builds a test app that sets an identity at `/login` and protects `/protected` with a Guard from then on. */
const buildApp = (options?: { cacheControl?: boolean }) => {
	const storage = new InMemorySessionStorage();
	const sessionAccessor = new SessionAccessor<AppEnv, "session">("session", storage);

	const accounts = new Map<string, Account>([["acc_1", { id: "acc_1", name: "Alice" }]]);

	const accountGuard = new Guard<AppEnv, "account">("account", {
		session: sessionAccessor.use,
		identityKey: "accountId",
		provider: (identity) => accounts.get(identity),
		onFailure: (c) => c.redirect("/login", 303),
		cacheControl: options?.cacheControl,
	});

	const app = new Hono<AppEnv>();
	app.use(sessionAccessor.register);
	app.post("/login", (c) => {
		const id = c.req.query("id") ?? "acc_1";
		sessionAccessor.use(c).set("accountId", id);
		return c.text("logged in");
	});
	app.get("/protected", accountGuard.require, (c) => c.text(accountGuard.use(c).name));

	return app;
};

/** POSTs to `/login` and returns the issued session cookie header. Defaults to `acc_1` if `id` is not specified. */
const login = async (app: Hono<AppEnv>, id?: string): Promise<string> => {
	const res = await app.request(`/login${id ? `?id=${id}` : ""}`, { method: "POST" });
	const setCookie = res.headers.get("Set-Cookie");
	if (!setCookie) throw new Error("Set-Cookie was not issued");
	return toCookieHeader(setCookie);
};

describe("Guard", () => {
	test("responds with onFailure's response when the session has no identifier", async () => {
		const app = buildApp();

		const res = await app.request("/protected");

		expect(res.status).toBe(303);
		expect(res.headers.get("Location")).toBe("/login");
	});

	test("responds with onFailure's response when provider returns undefined (unknown identifier)", async () => {
		const app = buildApp();
		const cookieHeader = await login(app, "acc_unknown");

		const res = await app.request("/protected", { headers: { Cookie: cookieHeader } });

		expect(res.status).toBe(303);
	});

	test("the resolved subject can be retrieved via use on successful authentication", async () => {
		const app = buildApp();
		const cookieHeader = await login(app);

		const res = await app.request("/protected", { headers: { Cookie: cookieHeader } });

		expect(res.status).toBe(200);
		expect(await res.text()).toBe("Alice");
	});

	test("calling use on a route where require is not applied throws with a message that includes the key name", async () => {
		const storage = new InMemorySessionStorage();
		const sessionAccessor = new SessionAccessor<AppEnv, "session">("session", storage);
		const accountGuard = new Guard<AppEnv, "account">("account", {
			session: sessionAccessor.use,
			identityKey: "accountId",
			provider: (identity) => ({ id: identity, name: identity }),
			onFailure: (c) => c.redirect("/login", 303),
		});

		const app = new Hono<AppEnv>();
		app.use(sessionAccessor.register);
		app.onError((err, c) => c.text(err.message, 500));
		app.get("/unprotected", (c) => c.text(accountGuard.use(c).name));

		const res = await app.request("/unprotected");

		expect(res.status).toBe(500);
		expect(await res.text()).toContain("account");
	});

	test("passing an identity function as provider treats the identifier itself as the subject (a Guard that skips the DB)", async () => {
		const storage = new InMemorySessionStorage();
		const sessionAccessor = new SessionAccessor<
			Env & { Variables: { session: Session; accountId: string } },
			"session"
		>("session", storage);
		const accountIdGuard = new Guard<
			Env & { Variables: { session: Session; accountId: string } },
			"accountId"
		>("accountId", {
			session: sessionAccessor.use,
			identityKey: "accountId",
			provider: (identity) => identity,
			onFailure: (c) => c.redirect("/login", 303),
		});

		const app = new Hono<Env & { Variables: { session: Session; accountId: string } }>();
		app.use(sessionAccessor.register);
		app.post("/login", (c) => {
			sessionAccessor.use(c).set("accountId", "acc_1");
			return c.text("logged in");
		});
		app.get("/protected", accountIdGuard.require, (c) => c.text(accountIdGuard.use(c)));

		const loginRes = await app.request("/login", { method: "POST" });
		const setCookie = loginRes.headers.get("Set-Cookie");
		if (!setCookie) throw new Error("Set-Cookie was not issued");
		const cookieHeader = toCookieHeader(setCookie);

		const res = await app.request("/protected", { headers: { Cookie: cookieHeader } });

		expect(await res.text()).toBe("acc_1");
	});

	test("Cache-Control: no-store is attached by default on successful authentication", async () => {
		const app = buildApp();
		const cookieHeader = await login(app);

		const res = await app.request("/protected", { headers: { Cookie: cookieHeader } });

		expect(res.headers.get("Cache-Control")).toBe("no-store");
	});

	test("passing cacheControl: false does not attach Cache-Control", async () => {
		const app = buildApp({ cacheControl: false });
		const cookieHeader = await login(app);

		const res = await app.request("/protected", { headers: { Cookie: cookieHeader } });

		expect(res.headers.get("Cache-Control")).toBeNull();
	});

	test("onFailure can return an arbitrary response shape, such as a 401 JSON body (equivalent to the former requireListener)", async () => {
		const storage = new InMemorySessionStorage();
		const sessionAccessor = new SessionAccessor<AppEnv, "session">("session", storage);
		const accountGuard = new Guard<AppEnv, "account">("account", {
			session: sessionAccessor.use,
			identityKey: "accountId",
			provider: () => undefined,
			onFailure: (c) => c.json({ error: "unauthorized" }, 401),
		});

		const app = new Hono<AppEnv>();
		app.use(sessionAccessor.register);
		app.get("/api/protected", accountGuard.require, (c) => c.text("ok"));

		const res = await app.request("/api/protected");

		expect(res.status).toBe(401);
		expect(await res.json()).toEqual({ error: "unauthorized" });
	});

	test("require operates as the same instance as register", async () => {
		const storage = new InMemorySessionStorage();
		const sessionAccessor = new SessionAccessor<AppEnv, "session">("session", storage);
		const accountGuard = new Guard<AppEnv, "account">("account", {
			session: sessionAccessor.use,
			identityKey: "accountId",
			provider: (identity) => ({ id: identity, name: identity }),
			onFailure: (c) => c.redirect("/login", 303),
		});

		expect(accountGuard.require).toBe(accountGuard.register);

		const app = new Hono<AppEnv>();
		app.use(sessionAccessor.register);
		app.post("/login", (c) => {
			sessionAccessor.use(c).set("accountId", "acc_1");
			return c.text("logged in");
		});
		app.get("/protected", accountGuard.register, (c) => c.text(accountGuard.use(c).name));

		const loginRes = await app.request("/login", { method: "POST" });
		const setCookie = loginRes.headers.get("Set-Cookie");
		if (!setCookie) throw new Error("Set-Cookie was not issued");

		const res = await app.request("/protected", {
			headers: { Cookie: toCookieHeader(setCookie) },
		});

		expect(await res.text()).toBe("acc_1");
	});

	test("remember: passes through on a successful consume even without session authentication, and sets identityKey into the session", async () => {
		const storage = new InMemorySessionStorage();
		const sessionAccessor = new SessionAccessor<AppEnv, "session">("session", storage);
		const store = new InMemoryKeyValueStore();
		const rememberToken = new RememberToken<AppEnv>({ store });
		const accounts = new Map<string, Account>([["acc_1", { id: "acc_1", name: "Alice" }]]);

		const accountGuard = new Guard<AppEnv, "account">("account", {
			session: sessionAccessor.use,
			identityKey: "accountId",
			provider: (identity) => accounts.get(identity),
			onFailure: (c) => c.redirect("/login", 303),
			remember: rememberToken,
		});

		const app = new Hono<AppEnv>();
		app.use(sessionAccessor.register);
		app.get("/issue-remember", async (c) => {
			await rememberToken.issue(c, "acc_1");
			return c.text("issued");
		});
		app.get("/protected", accountGuard.require, (c) => {
			const session = sessionAccessor.use(c);
			return c.text(`${accountGuard.use(c).name}:${String(session.get("accountId"))}`);
		});

		const issueRes = await app.request("/issue-remember");
		const setCookie = issueRes.headers.get("Set-Cookie");
		if (!setCookie) throw new Error("Set-Cookie was not issued");
		const cookieHeader = toCookieHeader(setCookie);

		const res = await app.request("/protected", { headers: { Cookie: cookieHeader } });

		expect(res.status).toBe(200);
		expect(await res.text()).toBe("Alice:acc_1");
	});

	test("remember: falls back to onFailure as before when consume fails", async () => {
		const storage = new InMemorySessionStorage();
		const sessionAccessor = new SessionAccessor<AppEnv, "session">("session", storage);
		const store = new InMemoryKeyValueStore();
		const rememberToken = new RememberToken<AppEnv>({ store });

		const accountGuard = new Guard<AppEnv, "account">("account", {
			session: sessionAccessor.use,
			identityKey: "accountId",
			provider: (identity) => ({ id: identity, name: identity }),
			onFailure: (c) => c.redirect("/login", 303),
			remember: rememberToken,
		});

		const app = new Hono<AppEnv>();
		app.use(sessionAccessor.register);
		app.get("/protected", accountGuard.require, (c) => c.text(accountGuard.use(c).name));

		const res = await app.request("/protected");

		expect(res.status).toBe(303);
		expect(res.headers.get("Location")).toBe("/login");
	});

	test("remember: authenticating via a consumed remember token rotates the session ID (session fixation defense)", async () => {
		const storage = new InMemorySessionStorage();
		const sessionAccessor = new SessionAccessor<AppEnv, "session">("session", storage);
		const store = new InMemoryKeyValueStore();
		const rememberToken = new RememberToken<AppEnv>({ store });
		const accounts = new Map<string, Account>([["acc_1", { id: "acc_1", name: "Alice" }]]);

		const accountGuard = new Guard<AppEnv, "account">("account", {
			session: sessionAccessor.use,
			identityKey: "accountId",
			provider: (identity) => accounts.get(identity),
			onFailure: (c) => c.redirect("/login", 303),
			remember: rememberToken,
		});

		const app = new Hono<AppEnv>();
		app.use(sessionAccessor.register);
		// Simulates the pre-authentication session a session-fixation attacker would
		// know: a visit that dirties (and thus commits) the session before login.
		app.post("/touch", (c) => {
			sessionAccessor.use(c).set("touched", "1");
			return c.text("touched");
		});
		app.get("/issue-remember", async (c) => {
			await rememberToken.issue(c, "acc_1");
			return c.text("issued");
		});
		app.get("/protected", accountGuard.require, (c) => c.text(accountGuard.use(c).name));

		const touchRes = await app.request("/touch", { method: "POST" });
		const preAuthSetCookie = touchRes.headers.get("Set-Cookie");
		if (!preAuthSetCookie) throw new Error("Set-Cookie was not issued");
		const preAuthSessionCookie = toCookieHeader(preAuthSetCookie);

		const issueRes = await app.request("/issue-remember");
		const rememberSetCookie = issueRes.headers.get("Set-Cookie");
		if (!rememberSetCookie) throw new Error("Set-Cookie was not issued");
		const rememberCookie = toCookieHeader(rememberSetCookie);

		const res = await app.request("/protected", {
			headers: { Cookie: `${preAuthSessionCookie}; ${rememberCookie}` },
		});
		const postAuthSetCookie = res.headers.get("Set-Cookie");
		if (!postAuthSetCookie) throw new Error("Set-Cookie was not issued on authentication");
		const postAuthSessionCookie = toCookieHeader(postAuthSetCookie);

		expect(res.status).toBe(200);
		expect(postAuthSessionCookie).not.toBe(preAuthSessionCookie);
	});

	test("remember: rotates existing CSRF secret on login while leaving sessions without CSRF clean", async () => {
		const storage = new InMemorySessionStorage();
		const sessionAccessor = new SessionAccessor<AppEnv, "session">("session", storage);
		const store = new InMemoryKeyValueStore();
		const rememberToken = new RememberToken<AppEnv>({ store });
		const csrf = new Csrf<AppEnv>({ session: sessionAccessor.use });
		const accounts = new Map<string, Account>([["acc_1", { id: "acc_1", name: "Alice" }]]);

		const accountGuard = new Guard<AppEnv, "account">("account", {
			session: sessionAccessor.use,
			identityKey: "accountId",
			provider: (identity) => accounts.get(identity),
			onFailure: (c) => c.redirect("/login", 303),
			remember: rememberToken,
		});

		const app = new Hono<AppEnv>();
		app.use(sessionAccessor.register);
		app.use(csrf.verify);
		app.get("/csrf-token", (c) => c.text(csrf.csrfToken(c)));
		app.get("/issue-remember", async (c) => {
			await rememberToken.issue(c, "acc_1");
			return c.text("issued");
		});
		app.get("/protected", accountGuard.require, (c) => c.text(csrf.csrfToken(c)));
		app.post("/action", accountGuard.require, (c) => c.text("ok"));

		const preRes = await app.request("/csrf-token");
		const preCookie = toCookieHeader(preRes.headers.get("Set-Cookie") ?? "");
		const preToken = await preRes.text();

		const rememberRes = await app.request("/issue-remember");
		const rememberCookie = toCookieHeader(rememberRes.headers.get("Set-Cookie") ?? "");

		const protectedRes = await app.request("/protected", {
			headers: { Cookie: `${preCookie}; ${rememberCookie}` },
		});
		expect(protectedRes.status).toBe(200);
		const postToken = await protectedRes.text();
		const postSessionCookie =
			protectedRes.headers
				.getSetCookie()
				.map(toCookieHeader)
				.find((pair) => pair.startsWith("session=")) ?? preCookie;

		const oldTokenRes = await app.request("/action", {
			method: "POST",
			headers: { Cookie: postSessionCookie, "X-CSRF-Token": preToken },
		});
		expect(oldTokenRes.status).toBe(403);

		const newTokenRes = await app.request("/action", {
			method: "POST",
			headers: { Cookie: postSessionCookie, "X-CSRF-Token": postToken },
		});
		expect(newTokenRes.status).toBe(200);
	});

	test("behavior is unchanged from before when remember is not specified", async () => {
		const app = buildApp();

		const res = await app.request("/protected");

		expect(res.status).toBe(303);
		expect(res.headers.get("Location")).toBe("/login");
	});

	test("an existing session identity bypasses remember and is resolved on every request", async () => {
		const storage = new InMemorySessionStorage();
		const sessionAccessor = new SessionAccessor<AppEnv, "session">("session", storage);
		let providerCalls = 0;
		let rememberCalls = 0;
		const guard = new Guard<AppEnv, "account">("account", {
			session: sessionAccessor.use,
			identityKey: "accountId",
			provider: (identity) => {
				providerCalls++;
				return { id: identity, name: "Alice" };
			},
			remember: {
				consume: async () => {
					rememberCalls++;
					return "other";
				},
			},
			onFailure: (c) => c.text("unauthorized", 401),
		});
		const app = new Hono<AppEnv>();
		app.use(sessionAccessor.register);
		app.post("/login", (c) => {
			sessionAccessor.use(c).set("accountId", "acc_1");
			return c.text("ok");
		});
		app.get("/protected", guard.require, (c) => c.text(guard.use(c).id));
		const cookie = await login(app);
		for (let index = 0; index < 2; index++) {
			const response = await app.request("/protected", { headers: { Cookie: cookie } });
			expect(response.status).toBe(200);
			expect(await response.text()).toBe("acc_1");
		}
		expect(providerCalls).toBe(2);
		expect(rememberCalls).toBe(0);
	});

	describe("except", () => {
		/** Builds a test app that protects `/admin/*` with a single Guard except `/admin/login`. */
		const buildAppWithExcept = () => {
			const storage = new InMemorySessionStorage();
			const sessionAccessor = new SessionAccessor<AppEnv, "session">("session", storage);
			const accounts = new Map<string, Account>([["acc_1", { id: "acc_1", name: "Alice" }]]);

			const accountGuard = new Guard<AppEnv, "account">("account", {
				session: sessionAccessor.use,
				identityKey: "accountId",
				provider: (identity) => accounts.get(identity),
				onFailure: (c) => c.redirect("/admin/login", 303),
				except: ["/admin/login"],
			});

			const app = new Hono<AppEnv>();
			app.use(sessionAccessor.register);
			app.post("/login", (c) => {
				const id = c.req.query("id") ?? "acc_1";
				sessionAccessor.use(c).set("accountId", id);
				return c.text("logged in");
			});
			app.use("/admin/*", accountGuard.require);
			app.get("/admin/login", (c) => c.text("login page"));
			app.get("/admin/login/sub", (c) => c.text("sub page"));
			app.get("/admin", (c) => c.text("admin root"));
			app.get("/admin/dashboard", (c) => c.text(accountGuard.use(c).name));

			return { app, accountGuard };
		};

		test("a path that exactly matches except passes through without authentication", async () => {
			const { app } = buildAppWithExcept();

			const res = await app.request("/admin/login");

			expect(res.status).toBe(200);
			expect(await res.text()).toBe("login page");
		});

		test("an excepted path does not attach Cache-Control: no-store", async () => {
			const { app } = buildAppWithExcept();

			const res = await app.request("/admin/login");

			expect(res.headers.get("Cache-Control")).toBeNull();
		});

		test("a path not listed in except remains protected", async () => {
			const { app } = buildAppWithExcept();

			const res = await app.request("/admin/dashboard");

			expect(res.status).toBe(303);
			expect(res.headers.get("Location")).toBe("/admin/login");
		});

		test("except only matches exactly: a sub-path or a prefix of the excepted path stays protected", async () => {
			const { app } = buildAppWithExcept();

			const subRes = await app.request("/admin/login/sub");
			const rootRes = await app.request("/admin");

			expect(subRes.status).toBe(303);
			expect(rootRes.status).toBe(303);
		});

		test("an authenticated user hitting an excepted path also passes through without subject resolution", async () => {
			const { app } = buildAppWithExcept();
			const cookieHeader = await login(app);

			const res = await app.request("/admin/login", { headers: { Cookie: cookieHeader } });

			expect(res.status).toBe(200);
			expect(await res.text()).toBe("login page");
		});
	});

	describe("credential stamp revocation and login", () => {
		type StampedAccount = { id: string; name: string; stamp: string };
		type StampedEnv = Env & { Variables: { session: Session; account: StampedAccount } };

		const buildStampedApp = (options?: {
			asyncStamp?: boolean;
			stampKey?: string;
			rotationGraceSeconds?: number;
			rememberOverride?: {
				consume: () => Promise<string | null>;
				issue?: () => Promise<void>;
				forget?: () => Promise<void>;
			};
		}) => {
			const storage = new InMemorySessionStorage();
			const sessionAccessor = new SessionAccessor<StampedEnv, "session">("session", storage);
			const store = new InMemoryKeyValueStore();
			const rememberToken = new RememberToken<StampedEnv>({
				store,
				rotationGraceSeconds: options?.rotationGraceSeconds,
			});
			const csrf = new Csrf<StampedEnv>({ session: sessionAccessor.use });
			const accounts = new Map<string, StampedAccount>([
				["acc_1", { id: "acc_1", name: "Alice", stamp: "secret-stamp-v1" }],
			]);
			let providerCalls = 0;

			const guard = new Guard<StampedEnv, "account">("account", {
				session: sessionAccessor.use,
				identityKey: "accountId",
				stampKey: options?.stampKey,
				provider: (identity) => {
					providerCalls += 1;
					return accounts.get(identity);
				},
				stamp: (account) => (options?.asyncStamp ? Promise.resolve(account.stamp) : account.stamp),
				remember: options?.rememberOverride ?? rememberToken,
				onFailure: (c) => c.redirect("/login", 303),
			});

			const app = new Hono<StampedEnv>();
			app.use(sessionAccessor.register);
			app.use(csrf.verify);
			app.get("/csrf-token", (c) => c.text(csrf.csrfToken(c)));
			app.post("/login", async (c) => {
				const remember = c.req.query("remember") === "1";
				await guard.login(c, "acc_1", {
					subject: accounts.get("acc_1"),
					remember,
				});
				return c.text(csrf.csrfToken(c));
			});
			app.post("/change-password", async (c) => {
				const account = accounts.get("acc_1");
				if (account) account.stamp = "secret-stamp-v2";
				if (c.req.query("stay") === "1") {
					await guard.login(c, "acc_1", { remember: true });
				}
				return c.text("updated");
			});
			app.post("/manual-session", (c) => {
				sessionAccessor.use(c).set("accountId", "acc_1");
				return c.text("manual");
			});
			app.get("/protected", guard.require, (c) => c.text(guard.use(c).name));
			app.post("/protected-action", guard.require, (c) => c.text("ok"));

			return {
				app,
				storage,
				store,
				rememberToken,
				guard,
				accounts,
				getProviderCalls: () => providerCalls,
				resetProviderCalls: () => {
					providerCalls = 0;
				},
			};
		};

		const extractCookies = (res: Response): Record<string, string> => {
			const result: Record<string, string> = {};
			for (const header of res.headers.getSetCookie()) {
				const pair = toCookieHeader(header);
				const eqIndex = pair.indexOf("=");
				if (eqIndex !== -1) {
					result[pair.slice(0, eqIndex)] = pair.slice(eqIndex + 1);
				}
			}
			return result;
		};

		test.each([false, true])(
			"Guard#login stores hashed stamp (never plaintext), rotates session and CSRF, and passes requests (async=%s)",
			async (asyncStamp) => {
				const { app, store, guard } = buildStampedApp({ asyncStamp });

				const preCsrfRes = await app.request("/csrf-token");
				const preCsrfToken = await preCsrfRes.text();
				const preCookies = extractCookies(preCsrfRes);

				const loginRes = await app.request("/login?remember=1", {
					method: "POST",
					headers: {
						Cookie: `session=${preCookies.session}`,
						"X-CSRF-Token": preCsrfToken,
					},
				});
				expect(loginRes.status).toBe(200);
				const postCsrfToken = await loginRes.text();
				expect(postCsrfToken).not.toBe(preCsrfToken);

				const cookies = extractCookies(loginRes);
				expect(cookies.session).toBeTruthy();
				expect(cookies.session).not.toBe(preCookies.session);
				expect(cookies.remember_token).toBeTruthy();

				const [selector] = (cookies.remember_token ?? "").split(".");
				const storedRemember = await store.get(`remember:${selector}`);
				expect(storedRemember).not.toBeNull();
				expect(storedRemember).toContain('"stampHash":');
				expect(storedRemember).not.toContain("secret-stamp-v1");

				expect(guard.stampKey).toBe("__oven_stamp__:accountId");

				const protectedRes = await app.request("/protected", {
					headers: { Cookie: `session=${cookies.session}` },
				});
				expect(protectedRes.status).toBe(200);
				expect(await protectedRes.text()).toBe("Alice");
			},
		);

		test("changing credentials immediately invalidates active session, rotates session/CSRF, and clears remember cookie", async () => {
			const { app, storage, accounts } = buildStampedApp();

			const csrfRes = await app.request("/csrf-token");
			const preCsrf = await csrfRes.text();
			const preCookie = extractCookies(csrfRes);

			const loginRes = await app.request("/login?remember=1", {
				method: "POST",
				headers: { Cookie: `session=${preCookie.session}`, "X-CSRF-Token": preCsrf },
			});
			const postCsrf = await loginRes.text();
			const cookies = extractCookies(loginRes);

			const sessionBefore = await storage.get(`session=${cookies.session}`);
			expect(sessionBefore.get("accountId")).toBe("acc_1");
			expect(typeof sessionBefore.get("__oven_stamp__:accountId")).toBe("string");
			expect(sessionBefore.get("__oven_stamp__:accountId")).not.toBe("secret-stamp-v1");

			const account = accounts.get("acc_1");
			if (account) account.stamp = "secret-stamp-v2";

			const staleRes = await app.request("/protected", {
				headers: {
					Cookie: `session=${cookies.session}; remember_token=${cookies.remember_token}`,
				},
			});
			expect(staleRes.status).toBe(303);
			expect(staleRes.headers.get("Location")).toBe("/login");

			const setCookies = staleRes.headers.getSetCookie();
			expect(
				setCookies.some((c) => c.startsWith("remember_token=") && c.includes("Max-Age=0")),
			).toBe(true);
			const nextCookies = extractCookies(staleRes);
			expect(nextCookies.session).toBeTruthy();
			expect(nextCookies.session).not.toBe(cookies.session);

			const sessionAfter = await storage.get(`session=${nextCookies.session}`);
			expect(sessionAfter.get("accountId")).toBeUndefined();
			expect(sessionAfter.get("__oven_stamp__:accountId")).toBeUndefined();

			// Old CSRF token bound to the revoked session cannot replay.
			const csrfReplay = await app.request("/protected-action", {
				method: "POST",
				headers: { Cookie: `session=${nextCookies.session}`, "X-CSRF-Token": postCsrf },
			});
			expect(csrfReplay.status).toBe(403);
		});

		test("fail-closed: manually constructed session without a credential stamp is rejected and cleared", async () => {
			const { app } = buildStampedApp();
			const csrfRes = await app.request("/csrf-token");
			const csrfToken = await csrfRes.text();
			const csrfCookies = extractCookies(csrfRes);

			const manualRes = await app.request("/manual-session", {
				method: "POST",
				headers: { Cookie: `session=${csrfCookies.session}`, "X-CSRF-Token": csrfToken },
			});
			const sessionCookies = extractCookies(manualRes);

			const protectedRes = await app.request("/protected", {
				headers: { Cookie: `session=${sessionCookies.session}` },
			});
			expect(protectedRes.status).toBe(303);
		});

		test("remember token re-establishes stamped session once via provider, rotates stampHash, and revokes on credential change including grace window", async () => {
			vi.useFakeTimers();
			try {
				vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
				const { app, store, accounts, getProviderCalls, resetProviderCalls } = buildStampedApp({
					rotationGraceSeconds: 10,
				});

				const csrfRes = await app.request("/csrf-token");
				const csrfToken = await csrfRes.text();
				const csrfCookies = extractCookies(csrfRes);

				const loginRes = await app.request("/login?remember=1", {
					method: "POST",
					headers: { Cookie: `session=${csrfCookies.session}`, "X-CSRF-Token": csrfToken },
				});
				const loginCookies = extractCookies(loginRes);
				const firstRememberCookie = loginCookies.remember_token ?? "";

				// Drop session cookie and re-authenticate via remember cookie.
				resetProviderCalls();
				const restoredRes = await app.request("/protected", {
					headers: { Cookie: `remember_token=${firstRememberCookie}` },
				});
				expect(restoredRes.status).toBe(200);
				expect(await restoredRes.text()).toBe("Alice");
				expect(getProviderCalls()).toBe(1);

				const restoredCookies = extractCookies(restoredRes);
				expect(restoredCookies.session).toBeTruthy();
				expect(restoredCookies.remember_token).toBeTruthy();
				expect(restoredCookies.remember_token).not.toBe(firstRememberCookie);

				const [rotatedSelector] = (restoredCookies.remember_token ?? "").split(".");
				expect(await store.get(`remember:${rotatedSelector}`)).toContain('"stampHash":');

				// Restored session now authenticates on subsequent requests without remember.
				const subsequentRes = await app.request("/protected", {
					headers: { Cookie: `session=${restoredCookies.session}` },
				});
				expect(subsequentRes.status).toBe(200);

				// Rotate credentials: BOTH the newly rotated token and the grace-window selector fail.
				const account = accounts.get("acc_1");
				if (account) account.stamp = "secret-stamp-v2";

				const revokedRotated = await app.request("/protected", {
					headers: { Cookie: `remember_token=${restoredCookies.remember_token}` },
				});
				expect(revokedRotated.status).toBe(303);
				expect(
					revokedRotated.headers
						.getSetCookie()
						.some((c) => c.startsWith("remember_token=") && c.includes("Max-Age=0")),
				).toBe(true);
				expect(await store.get(`remember:${rotatedSelector}`)).toBeNull();

				const [graceSelector] = firstRememberCookie.split(".");
				const revokedGrace = await app.request("/protected", {
					headers: { Cookie: `remember_token=${firstRememberCookie}` },
				});
				expect(revokedGrace.status).toBe(303);
				expect(await store.get(`remember:rotated:${graceSelector}`)).toBeNull();
			} finally {
				vi.useRealTimers();
			}
		});

		test("fail-closed for legacy unstamped RememberToken and custom remember adapter ignoring expectedStamp", async () => {
			const { app, rememberToken } = buildStampedApp();
			let legacyCookie = "";
			const issueApp = new Hono<StampedEnv>();
			issueApp.get("/issue-legacy", async (c) => {
				await rememberToken.issue(c, "acc_1");
				return c.text("ok");
			});
			const legacyRes = await issueApp.request("/issue-legacy");
			legacyCookie = extractCookies(legacyRes).remember_token ?? "";

			const res = await app.request("/protected", {
				headers: { Cookie: `remember_token=${legacyCookie}` },
			});
			expect(res.status).toBe(303);

			const forgetSpy = vi.fn(async () => {});
			const customBypass = buildStampedApp({
				rememberOverride: {
					consume: async () => "acc_1",
					forget: forgetSpy,
				},
			});
			const bypassRes = await customBypass.app.request("/protected");
			expect(bypassRes.status).toBe(303);
			expect(forgetSpy).toHaveBeenCalledOnce();
		});

		test("re-calling guard.login on current device keeps it logged in while revoking other devices", async () => {
			const { app } = buildStampedApp();

			const csrfA = await app.request("/csrf-token");
			const tokenA = await csrfA.text();
			const cA = extractCookies(csrfA);
			const loginA = await app.request("/login?remember=1", {
				method: "POST",
				headers: { Cookie: `session=${cA.session}`, "X-CSRF-Token": tokenA },
			});
			const nextTokenA = await loginA.text();
			const cookiesA = extractCookies(loginA);

			const csrfB = await app.request("/csrf-token");
			const tokenB = await csrfB.text();
			const cB = extractCookies(csrfB);
			const loginB = await app.request("/login?remember=1", {
				method: "POST",
				headers: { Cookie: `session=${cB.session}`, "X-CSRF-Token": tokenB },
			});
			const cookiesB = extractCookies(loginB);

			// Device A changes password and re-logs in.
			const changeRes = await app.request("/change-password?stay=1", {
				method: "POST",
				headers: { Cookie: `session=${cookiesA.session}`, "X-CSRF-Token": nextTokenA },
			});
			expect(changeRes.status).toBe(200);
			const newCookiesA = extractCookies(changeRes);

			expect(
				(await app.request("/protected", { headers: { Cookie: `session=${newCookiesA.session}` } }))
					.status,
			).toBe(200);
			expect(
				(await app.request("/protected", { headers: { Cookie: `session=${cookiesB.session}` } }))
					.status,
			).toBe(303);
			expect(
				(
					await app.request("/protected", {
						headers: { Cookie: `remember_token=${cookiesB.remember_token}` },
					})
				).status,
			).toBe(303);
		});

		test("supports custom stampKey and rejects invalid stamp / stampKey / login configurations", async () => {
			const custom = buildStampedApp({ stampKey: "customStamp" });
			expect(custom.guard.stampKey).toBe("customStamp");

			const csrfRes = await custom.app.request("/csrf-token");
			const csrfToken = await csrfRes.text();
			const csrfCookie = extractCookies(csrfRes);
			const loginRes = await custom.app.request("/login", {
				method: "POST",
				headers: { Cookie: `session=${csrfCookie.session}`, "X-CSRF-Token": csrfToken },
			});
			const loginCookie = extractCookies(loginRes);
			const stored = await custom.storage.get(`session=${loginCookie.session}`);
			expect(typeof stored.get("customStamp")).toBe("string");
			expect(stored.get("__oven_stamp__:accountId")).toBeUndefined();

			const session = () => {
				throw new Error("unused");
			};
			const provider = (id: string) => ({ id, name: id });
			const onFailure = (c: { text: (body: string, status: 401) => Response }) => c.text("no", 401);

			expect(() =>
				Reflect.construct(Guard, [
					"account",
					{ session, identityKey: "accountId", provider, onFailure, stamp: "bad" },
				]),
			).toThrow("Guard: stamp must be a function");
			for (const badKey of ["", "accountId", 123]) {
				expect(() =>
					Reflect.construct(Guard, [
						"account",
						{ session, identityKey: "accountId", provider, onFailure, stampKey: badKey },
					]),
				).toThrow("Guard: stampKey");
			}

			const emptyLoginApp = new Hono<StampedEnv>();
			const sessionAcc = new SessionAccessor<StampedEnv, "session">(
				"session",
				new InMemorySessionStorage(),
			);
			const noRememberGuard = new Guard<StampedEnv, "account">("account", {
				session: sessionAcc.use,
				identityKey: "accountId",
				provider: (id) => (id === "missing" ? null : { id, name: id, stamp: "" }),
				stamp: (a) => a.stamp,
				onFailure: (c) => c.text("denied", 401),
			});
			emptyLoginApp.use(sessionAcc.register);
			emptyLoginApp.onError((err, c) => c.text(err.message, 500));
			emptyLoginApp.post("/missing", async (c) => {
				await noRememberGuard.login(c, "missing");
				return c.text("ok");
			});
			emptyLoginApp.post("/empty-stamp", async (c) => {
				await noRememberGuard.login(c, "acc_1");
				return c.text("ok");
			});
			emptyLoginApp.post("/no-remember", async (c) => {
				await noRememberGuard.login(c, "acc_1", {
					subject: { id: "acc_1", name: "A", stamp: "valid" },
					remember: true,
				});
				return c.text("ok");
			});

			expect(await (await emptyLoginApp.request("/missing", { method: "POST" })).text()).toContain(
				"unable to resolve subject",
			);
			expect(
				await (await emptyLoginApp.request("/empty-stamp", { method: "POST" })).text(),
			).toContain("non-empty string");
			const noRememberRes = await emptyLoginApp.request("/no-remember", { method: "POST" });
			expect(await noRememberRes.text()).toContain("remember: true requires a remember adapter");
			expect(noRememberRes.headers.getSetCookie()).toEqual([]);
		});

		test("failed Guard#login leaves session unauthenticated, account switch clears previous remember cookie, and CookieSessionStorage + grace tokens enforce stamps", async () => {
			const storage = new InMemorySessionStorage();
			const sessionAccessor = new SessionAccessor<StampedEnv, "session">("session", storage);
			const store = new InMemoryKeyValueStore();
			const rememberToken = new RememberToken<StampedEnv>({ store, rotationGraceSeconds: 10 });
			const accounts = new Map<string, StampedAccount>([
				["alice", { id: "alice", name: "Alice", stamp: "alice-v1" }],
				["bob", { id: "bob", name: "Bob", stamp: "bob-v1" }],
			]);
			let failRememberIssue = false;
			let stampOverride: ((a: StampedAccount) => string) | undefined;

			const guard = new Guard<StampedEnv, "account">("account", {
				session: sessionAccessor.use,
				identityKey: "accountId",
				provider: (id) => accounts.get(id) ?? null,
				stamp: (a) => (stampOverride ? stampOverride(a) : a.stamp),
				remember: {
					issue: async (c, id, opts) => {
						if (failRememberIssue) throw new Error("kv unavailable");
						await rememberToken.issue(c, id, opts);
					},
					consume: rememberToken.consume,
					forget: rememberToken.forget,
				},
				onFailure: (c) => c.redirect("/login", 303),
			});

			const app = new Hono<StampedEnv>();
			app.use(sessionAccessor.register);
			app.onError((err, c) => c.text(err.message, 500));
			app.post("/login/:id", async (c) => {
				await guard.login(c, c.req.param("id"), { remember: c.req.query("remember") === "1" });
				return c.text("ok");
			});
			app.get("/protected", guard.require, (c) => c.text(guard.use(c).name));

			// Failing remember.issue must not authenticate session or emit Set-Cookie.
			failRememberIssue = true;
			const failedLogin = await app.request("/login/alice?remember=1", { method: "POST" });
			expect(failedLogin.status).toBe(500);
			expect(failedLogin.headers.getSetCookie()).toEqual([]);
			failRememberIssue = false;

			// Alice logs in with remember=1, then Bob logs in on the same browser without remember=1.
			const aliceLogin = await app.request("/login/alice?remember=1", { method: "POST" });
			const aliceCookies = extractCookies(aliceLogin);
			const [aliceSel] = (aliceCookies.remember_token ?? "").split(".");
			expect(await store.get(`remember:${aliceSel}`)).not.toBeNull();

			const bobLogin = await app.request("/login/bob", {
				method: "POST",
				headers: {
					Cookie: `session=${aliceCookies.session}; remember_token=${aliceCookies.remember_token}`,
				},
			});
			expect(bobLogin.status).toBe(200);
			const bobCookies = extractCookies(bobLogin);
			expect(await store.get(`remember:${aliceSel}`)).toBeNull();
			expect(
				bobLogin.headers
					.getSetCookie()
					.some((h) => h.startsWith("remember_token=") && h.includes("Max-Age=0")),
			).toBe(true);

			// Grace-window remember token restores a stamped session on another device when stamp matches.
			const extraLogin = await app.request("/login/alice?remember=1", { method: "POST" });
			const extraRemember = extractCookies(extraLogin).remember_token ?? "";
			expect(
				(
					await app.request("/protected", {
						headers: { Cookie: `remember_token=${extraRemember}` },
					})
				).status,
			).toBe(200);
			const graceRestore = await app.request("/protected", {
				headers: { Cookie: `remember_token=${extraRemember}` },
			});
			expect(graceRestore.status).toBe(200);
			expect(await graceRestore.text()).toBe("Alice");
			const graceSession = extractCookies(graceRestore).session ?? "";
			expect(graceSession).not.toBe("");

			// provider returning null or empty stamp during require clears session + remember cookie.
			accounts.delete("bob");
			expect(
				(
					await app.request("/protected", {
						headers: { Cookie: `session=${bobCookies.session}` },
					})
				).status,
			).toBe(303);

			stampOverride = () => "";
			expect(
				(
					await app.request("/protected", {
						headers: { Cookie: `session=${graceSession}` },
					})
				).status,
			).toBe(303);
			stampOverride = undefined;

			// Guard#login without stamp + CookieSessionStorage with stamp work properly.
			const cookieStorage = new CookieSessionStorage({
				secrets: ["0123456789abcdef0123456789abcdef"],
			});
			const cookieSessions = new SessionAccessor<StampedEnv, "session">("session", cookieStorage);
			let aliceCookieStamp = "c-v1";
			const unstampedGuard = new Guard<StampedEnv, "account">("account", {
				session: cookieSessions.use,
				identityKey: "accountId",
				provider: (id) => (id === "alice" ? { id, name: "Alice", stamp: aliceCookieStamp } : null),
				onFailure: (c) => c.text("denied", 401),
			});
			const cookieStampedGuard = new Guard<StampedEnv, "account">("account", {
				session: cookieSessions.use,
				identityKey: "accountId",
				provider: (id) => (id === "alice" ? { id, name: "Alice", stamp: aliceCookieStamp } : null),
				stamp: (a) => a.stamp,
				onFailure: (c) => c.text("denied", 401),
			});
			const cookieApp = new Hono<StampedEnv>();
			cookieApp.use(cookieSessions.register);
			cookieApp.post("/login-plain", async (c) => {
				await unstampedGuard.login(c, "alice");
				return c.text("ok");
			});
			cookieApp.get("/plain", unstampedGuard.require, (c) => c.text(unstampedGuard.use(c).name));
			cookieApp.post("/login-stamped", async (c) => {
				await cookieStampedGuard.login(c, "alice");
				return c.text("ok");
			});
			cookieApp.get("/stamped", cookieStampedGuard.require, (c) =>
				c.text(cookieStampedGuard.use(c).name),
			);

			const plainCookie = extractCookies(
				await cookieApp.request("/login-plain", { method: "POST" }),
			).session;
			expect(
				(await cookieApp.request("/plain", { headers: { Cookie: `session=${plainCookie}` } }))
					.status,
			).toBe(200);

			const stampedCookie = extractCookies(
				await cookieApp.request("/login-stamped", { method: "POST" }),
			).session;
			expect(
				(await cookieApp.request("/stamped", { headers: { Cookie: `session=${stampedCookie}` } }))
					.status,
			).toBe(200);
			aliceCookieStamp = "c-v2";
			expect(
				(await cookieApp.request("/stamped", { headers: { Cookie: `session=${stampedCookie}` } }))
					.status,
			).toBe(401);
		});
	});

	describe("logout", () => {
		/** Merges the `Set-Cookie` headers of `res` into a cookie jar (deleting `Max-Age=0` entries). */
		const updateJar = (jar: Map<string, string>, res: Response): void => {
			for (const header of res.headers.getSetCookie()) {
				const pair = toCookieHeader(header);
				const eqIndex = pair.indexOf("=");
				const name = pair.slice(0, eqIndex);
				if (header.includes("Max-Age=0")) jar.delete(name);
				else jar.set(name, pair.slice(eqIndex + 1));
			}
		};
		const cookieHeader = (jar: Map<string, string>): string =>
			Array.from(jar, ([name, value]) => `${name}=${value}`).join("; ");

		const buildLogoutApp = (options?: { withoutForgetAll?: boolean }) => {
			const storage = new InMemorySessionStorage();
			const sessionAccessor = new SessionAccessor<AppEnv, "session">("session", storage);
			const rememberToken = new RememberToken<AppEnv>({ store: new InMemoryKeyValueStore() });
			const accounts = new Map<string, Account>([["acc_1", { id: "acc_1", name: "Alice" }]]);
			const guard = new Guard<AppEnv, "account">("account", {
				session: sessionAccessor.use,
				identityKey: "accountId",
				provider: (identity) => accounts.get(identity),
				remember: options?.withoutForgetAll
					? { consume: rememberToken.consume, issue: rememberToken.issue }
					: rememberToken,
				onFailure: (c) => c.text("denied", 401),
			});

			const app = new Hono<AppEnv>();
			app.use(sessionAccessor.register);
			app.post("/login", async (c) => {
				await guard.login(c, "acc_1", { remember: true });
				return c.text("in");
			});
			app.post("/logout", async (c) => {
				await guard.logout(c, { everywhere: c.req.query("everywhere") === "1" });
				sessionAccessor.use(c).flash("notice", "bye");
				return c.text("out");
			});
			app.get("/protected", guard.require, (c) => c.text(guard.use(c).name));
			app.get("/notice", (c) => c.text(String(sessionAccessor.use(c).get("notice"))));
			return app;
		};

		const signIn = async (app: Hono<AppEnv>): Promise<Map<string, string>> => {
			const jar = new Map<string, string>();
			updateJar(jar, await app.request("/login", { method: "POST" }));
			return jar;
		};

		test("removes the identity, the old session, and this device's remember cookie", async () => {
			const app = buildLogoutApp();
			const jar = await signIn(app);
			const loggedInCookies = cookieHeader(jar);

			const res = await app.request("/logout", {
				method: "POST",
				headers: { Cookie: loggedInCookies },
			});
			updateJar(jar, res);

			expect(jar.has("remember_token")).toBe(false);
			expect(
				(await app.request("/protected", { headers: { Cookie: cookieHeader(jar) } })).status,
			).toBe(401);
			expect(
				(await app.request("/protected", { headers: { Cookie: loggedInCookies } })).status,
			).toBe(401);
			expect(
				await (await app.request("/notice", { headers: { Cookie: cookieHeader(jar) } })).text(),
			).toBe("bye");
		});

		test("everywhere: true revokes remember tokens on other devices", async () => {
			const app = buildLogoutApp();
			const deviceA = await signIn(app);
			const deviceB = await signIn(app);
			const rememberOnlyB = `remember_token=${deviceB.get("remember_token") ?? ""}`;

			await app.request("/logout?everywhere=1", {
				method: "POST",
				headers: { Cookie: cookieHeader(deviceA) },
			});

			expect((await app.request("/protected", { headers: { Cookie: rememberOnlyB } })).status).toBe(
				401,
			);
		});

		test("without everywhere, other devices keep their remember tokens", async () => {
			const app = buildLogoutApp();
			const deviceA = await signIn(app);
			const deviceB = await signIn(app);
			const rememberOnlyB = `remember_token=${deviceB.get("remember_token") ?? ""}`;

			await app.request("/logout", { method: "POST", headers: { Cookie: cookieHeader(deviceA) } });

			expect((await app.request("/protected", { headers: { Cookie: rememberOnlyB } })).status).toBe(
				200,
			);
		});

		test("everywhere: true requires a remember adapter with forgetAll", async () => {
			const app = buildLogoutApp({ withoutForgetAll: true });
			const jar = await signIn(app);

			const res = await app.request("/logout?everywhere=1", {
				method: "POST",
				headers: { Cookie: cookieHeader(jar) },
			});

			expect(res.status).toBe(500);
		});

		test("is unavailable in request authentication mode", async () => {
			const guard = new Guard<AppEnv, "account">("account", {
				authenticate: () => null,
				onFailure: (c) => c.text("denied", 401),
			});
			const app = new Hono<AppEnv>().post("/logout", async (c) => {
				await guard.logout(c);
				return c.text("out");
			});

			expect((await app.request("/logout", { method: "POST" })).status).toBe(500);
		});
	});
});
