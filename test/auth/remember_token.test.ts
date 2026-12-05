/**
 * Tests `RememberToken` (the remember-me token) (docs/testing.md L1). Uses a real
 * `InMemoryKeyValueStore` to verify selector/validator-style token issuance, rotation,
 * tamper detection, expiration, forgetting, and behavior when there is no cookie.
 */
import type { Env } from "hono";
import { Hono } from "hono";
import { describe, expect, test, vi } from "vite-plus/test";
import { InMemoryKeyValueStore } from "../../src/kv/in_memory_key_value_store.js";
import { RememberToken } from "../../src/auth/remember_token.js";

type AppEnv = Env;

const toCookieHeader = (setCookieValue: string): string => {
	const [pair] = setCookieValue.split(";");
	if (!pair) throw new Error("Set-Cookie value is empty");
	return pair;
};

/** Builds a test app that calls `RememberToken#issue` at `/issue` and can be exercised via `/consume`/`/forget`. */
const buildApp = (rememberToken: RememberToken<AppEnv>) => {
	const app = new Hono<AppEnv>();
	app.get("/issue", async (c) => {
		await rememberToken.issue(c, "user_1");
		return c.text("issued");
	});
	app.get("/consume", async (c) => {
		const identity = await rememberToken.consume(c);
		return c.text(identity ?? "");
	});
	app.get("/forget", async (c) => {
		await rememberToken.forget(c);
		return c.text("forgotten");
	});
	return app;
};

/** GETs `/issue` and returns the issued cookie header. */
const issue = async (app: Hono<AppEnv>): Promise<string> => {
	const res = await app.request("/issue");
	const setCookie = res.headers.get("Set-Cookie");
	if (!setCookie) throw new Error("Set-Cookie was not issued");
	return toCookieHeader(setCookie);
};

describe("RememberToken", () => {
	test("issue attaches a Set-Cookie, and the plain-text validator is never stored", async () => {
		const store = new InMemoryKeyValueStore();
		const rememberToken = new RememberToken<AppEnv>({ store });
		const app = buildApp(rememberToken);

		const cookieHeader = await issue(app);
		const [, cookieValue] = cookieHeader.split("=");
		const [selector, validator] = cookieValue.split(".");

		const storedRaw = await store.get(`remember:${selector}`);
		expect(storedRaw).not.toBeNull();
		expect(storedRaw).not.toContain(validator);
	});

	test("consume after issue returns the identity and rotates the selector", async () => {
		const store = new InMemoryKeyValueStore();
		const rememberToken = new RememberToken<AppEnv>({ store });
		const app = buildApp(rememberToken);

		const cookieHeader = await issue(app);
		const [, oldCookieValue] = cookieHeader.split("=");
		const [oldSelector] = oldCookieValue.split(".");

		const res = await app.request("/consume", { headers: { Cookie: cookieHeader } });
		const newSetCookie = res.headers.get("Set-Cookie");
		if (!newSetCookie) throw new Error("Set-Cookie was not issued");
		const newCookieHeader = toCookieHeader(newSetCookie);
		const [, newCookieValue] = newCookieHeader.split("=");
		const [newSelector] = newCookieValue.split(".");

		expect(await res.text()).toBe("user_1");
		expect(newSelector).not.toBe(oldSelector);
		expect(await store.get(`remember:${oldSelector}`)).toBeNull();
		expect(await store.get(`remember:${newSelector}`)).not.toBeNull();
	});

	test("tampering with the validator returns null and also deletes the store entry", async () => {
		const store = new InMemoryKeyValueStore();
		const rememberToken = new RememberToken<AppEnv>({ store });
		const app = buildApp(rememberToken);

		const cookieHeader = await issue(app);
		const [name, cookieValue] = cookieHeader.split("=");
		const [selector, validator] = cookieValue.split(".");
		const tampered = `${validator[0] === "a" ? "b" : "a"}${validator.slice(1)}`;
		const tamperedCookieHeader = `${name}=${selector}.${tampered}`;

		const res = await app.request("/consume", { headers: { Cookie: tamperedCookieHeader } });

		expect(await res.text()).toBe("");
		expect(await store.get(`remember:${selector}`)).toBeNull();
	});

	test("a stored validatorHash that is not valid base64url returns null and also deletes the store entry", async () => {
		const store = new InMemoryKeyValueStore();
		const rememberToken = new RememberToken<AppEnv>({ store });
		const app = buildApp(rememberToken);

		const cookieHeader = await issue(app);
		const [name, cookieValue] = cookieHeader.split("=");
		const [selector] = cookieValue.split(".");
		await store.set(
			`remember:${selector}`,
			JSON.stringify({
				identity: "user_1",
				validatorHash: "!!!not-base64url!!!",
				expiresAt: Date.now() + 60_000,
			}),
		);

		const res = await app.request("/consume", { headers: { Cookie: cookieHeader } });
		const deleteCookie = res.headers.get("Set-Cookie") ?? "";

		expect(await res.text()).toBe("");
		expect(await store.get(`remember:${selector}`)).toBeNull();
		expect(deleteCookie).toContain("Max-Age=0");
		expect(deleteCookie.startsWith(`${name}=`)).toBe(true);
	});

	test("an expired token returns null", async () => {
		vi.useFakeTimers();
		try {
			const store = new InMemoryKeyValueStore();
			const rememberToken = new RememberToken<AppEnv>({ store, ttlSeconds: 60 });
			const app = buildApp(rememberToken);

			const cookieHeader = await issue(app);
			vi.advanceTimersByTime(61 * 1000);

			const res = await app.request("/consume", { headers: { Cookie: cookieHeader } });

			expect(await res.text()).toBe("");
		} finally {
			vi.useRealTimers();
		}
	});

	test("forget removes both the store entry and the cookie", async () => {
		const store = new InMemoryKeyValueStore();
		const rememberToken = new RememberToken<AppEnv>({ store });
		const app = buildApp(rememberToken);

		const cookieHeader = await issue(app);
		const [, cookieValue] = cookieHeader.split("=");
		const [selector] = cookieValue.split(".");

		const res = await app.request("/forget", { headers: { Cookie: cookieHeader } });
		const deleteCookie = res.headers.get("Set-Cookie") ?? "";

		expect(await store.get(`remember:${selector}`)).toBeNull();
		expect(deleteCookie).toContain("Max-Age=0");
	});

	test("consume without a cookie returns null", async () => {
		const store = new InMemoryKeyValueStore();
		const rememberToken = new RememberToken<AppEnv>({ store });
		const app = buildApp(rememberToken);

		const res = await app.request("/consume");

		expect(await res.text()).toBe("");
	});

	test("forgetAll revokes all previously issued tokens for that identity while allowing newly issued tokens", async () => {
		const store = new InMemoryKeyValueStore();
		const rememberToken = new RememberToken<AppEnv>({ store });
		const app = buildApp(rememberToken);

		const cookieA = await issue(app);
		const cookieB = await issue(app);

		await rememberToken.forgetAll("user_1");

		const staleA = await app.request("/consume", { headers: { Cookie: cookieA } });
		expect(await staleA.text()).toBe("");
		expect(staleA.headers.get("Set-Cookie") ?? "").toContain("Max-Age=0");

		const staleB = await app.request("/consume", { headers: { Cookie: cookieB } });
		expect(await staleB.text()).toBe("");

		const freshCookie = await issue(app);
		const freshRes = await app.request("/consume", { headers: { Cookie: freshCookie } });
		expect(await freshRes.text()).toBe("user_1");
	});

	test("fingerprint mismatch invalidates the remember token when user credentials change", async () => {
		const store = new InMemoryKeyValueStore();
		let passwordHash = "hash-v1";
		const rememberToken = new RememberToken<AppEnv>({
			store,
			fingerprint: () => passwordHash,
		});
		const app = buildApp(rememberToken);

		const cookieHeader = await issue(app);
		const [, cookieValue] = cookieHeader.split("=");
		const [selector] = cookieValue.split(".");

		const storedRaw = await store.get(`remember:${selector}`);
		expect(storedRaw).not.toBeNull();
		expect(storedRaw).not.toContain(passwordHash);

		passwordHash = "hash-v2";

		const res = await app.request("/consume", { headers: { Cookie: cookieHeader } });
		expect(await res.text()).toBe("");
		expect(res.headers.get("Set-Cookie") ?? "").toContain("Max-Age=0");
		expect(await store.get(`remember:${selector}`)).toBeNull();
	});

	test("concurrent consume presenting a recently rotated selector succeeds within rotationGraceSeconds without deleting the rotated cookie, then fails after expiry", async () => {
		vi.useFakeTimers();
		try {
			vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
			const store = new InMemoryKeyValueStore();
			const rememberToken = new RememberToken<AppEnv>({ store, rotationGraceSeconds: 5 });
			const app = buildApp(rememberToken);

			const originalCookie = await issue(app);

			const firstRes = await app.request("/consume", { headers: { Cookie: originalCookie } });
			expect(await firstRes.text()).toBe("user_1");
			expect(firstRes.headers.get("Set-Cookie")).toBeTruthy();

			vi.advanceTimersByTime(2_000);
			const concurrentRes = await app.request("/consume", {
				headers: { Cookie: originalCookie },
			});
			expect(await concurrentRes.text()).toBe("user_1");
			expect(concurrentRes.headers.get("Set-Cookie")).toBeNull();

			vi.advanceTimersByTime(4_000);
			const expiredGraceRes = await app.request("/consume", {
				headers: { Cookie: originalCookie },
			});
			expect(await expiredGraceRes.text()).toBe("");
			expect(expiredGraceRes.headers.get("Set-Cookie") ?? "").toContain("Max-Age=0");
		} finally {
			vi.useRealTimers();
		}
	});

	test("rotationGraceSeconds: 0 rejects reuse of a rotated selector immediately", async () => {
		const store = new InMemoryKeyValueStore();
		const rememberToken = new RememberToken<AppEnv>({ store, rotationGraceSeconds: 0 });
		const app = buildApp(rememberToken);

		const originalCookie = await issue(app);
		const firstRes = await app.request("/consume", { headers: { Cookie: originalCookie } });
		expect(await firstRes.text()).toBe("user_1");

		const replayRes = await app.request("/consume", { headers: { Cookie: originalCookie } });
		expect(await replayRes.text()).toBe("");
		expect(replayRes.headers.get("Set-Cookie") ?? "").toContain("Max-Age=0");
	});

	test("issue({ stamp }) stores only a SHA-256 stampHash, preserves it across rotation, and fails closed on mismatch or missing stamp", async () => {
		vi.useFakeTimers();
		try {
			vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
			const store = new InMemoryKeyValueStore();
			const rememberToken = new RememberToken<AppEnv>({ store, rotationGraceSeconds: 10 });
			let currentStamp: string | null = "raw-secret-v1";

			const app = new Hono<AppEnv>();
			app.onError((err, c) => c.text(err.message, 500));
			app.get("/issue-stamped", async (c) => {
				await rememberToken.issue(c, "user_1", { stamp: c.req.query("stamp") ?? "raw-secret-v1" });
				return c.text("issued");
			});
			app.get("/issue-legacy", async (c) => {
				await rememberToken.issue(c, "user_1");
				return c.text("issued");
			});
			app.get("/consume-stamped", async (c) => {
				const identity = await rememberToken.consume(c, { expectedStamp: () => currentStamp });
				return c.text(identity ?? "");
			});

			// Rejects empty stamp at issue time.
			const badIssue = await app.request("/issue-stamped?stamp=");
			expect(badIssue.status).toBe(500);

			// Stamped token succeeds and never stores raw stamp plaintext.
			const stampedRes = await app.request("/issue-stamped");
			const cookie1 = toCookieHeader(stampedRes.headers.get("Set-Cookie") ?? "");
			const [, val1] = cookie1.split("=");
			const [sel1] = val1.split(".");
			const stored1 = await store.get(`remember:${sel1}`);
			expect(stored1).toContain('"stampHash":');
			expect(stored1).not.toContain("raw-secret-v1");

			// Rotation preserves stampHash on both the new selector and grace entry.
			const rotateRes = await app.request("/consume-stamped", { headers: { Cookie: cookie1 } });
			expect(await rotateRes.text()).toBe("user_1");
			const cookie2 = toCookieHeader(rotateRes.headers.get("Set-Cookie") ?? "");
			const [, val2] = cookie2.split("=");
			const [sel2] = val2.split(".");
			expect(await store.get(`remember:${sel2}`)).toContain('"stampHash":');

			// Concurrent grace-window replay still succeeds while stamp matches.
			vi.advanceTimersByTime(1_000);
			const graceOk = await app.request("/consume-stamped", { headers: { Cookie: cookie1 } });
			expect(await graceOk.text()).toBe("user_1");

			// Changing stamp revokes grace entry immediately and clears cookie without rotating.
			currentStamp = "raw-secret-v2";
			const graceRevoked = await app.request("/consume-stamped", { headers: { Cookie: cookie1 } });
			expect(await graceRevoked.text()).toBe("");
			expect(graceRevoked.headers.get("Set-Cookie") ?? "").toContain("Max-Age=0");
			expect(await store.get(`remember:rotated:${sel1}`)).toBeNull();

			// Rotated selector also fails when stamp changed or expectedStamp returns null.
			const rotatedRevoked = await app.request("/consume-stamped", {
				headers: { Cookie: cookie2 },
			});
			expect(await rotatedRevoked.text()).toBe("");
			expect(rotatedRevoked.headers.get("Set-Cookie") ?? "").toContain("Max-Age=0");
			expect(await store.get(`remember:${sel2}`)).toBeNull();

			// Unstamped/legacy token fails closed when expectedStamp is supplied.
			currentStamp = "raw-secret-v1";
			const legacyRes = await app.request("/issue-legacy");
			const legacyCookie = toCookieHeader(legacyRes.headers.get("Set-Cookie") ?? "");
			const legacyConsume = await app.request("/consume-stamped", {
				headers: { Cookie: legacyCookie },
			});
			expect(await legacyConsume.text()).toBe("");
		} finally {
			vi.useRealTimers();
		}
	});
});
