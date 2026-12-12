/**
 * Verifies `CookieSessionStorage` (a `SessionStorage` backed by signed
 * cookies) (docs/testing.md L1). Checks the signature round trip, tamper
 * detection, key rotation, and `destroy`'s deletion cookie.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { CookieSessionStorage } from "../../src/session/cookie_session_storage.js";
import { Session } from "../../src/session/session.js";
import { encodeBase64Url } from "../../src/support/base64url.js";

/**
 * Reproduces `CookieSessionStorage`'s private `sign()` using the same
 * `secret`, so tests can construct a validly-signed cookie value whose
 * payload is not a plain object (to probe the `isSessionData` guard).
 */
const signWithSecret = async (secret: string, jsonPayload: string): Promise<string> => {
	const payload = encodeBase64Url(new TextEncoder().encode(jsonPayload));
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
	return `${payload}.${encodeBase64Url(new Uint8Array(signature))}`;
};

/** Extracts the `name=value` part from a `Set-Cookie` value that can be sent as the `Cookie` header on the next request. */
const toCookieHeader = (setCookieValue: string): string => {
	const [pair] = setCookieValue.split(";");
	if (!pair) throw new Error("Set-Cookie value is empty");
	return pair;
};

describe("CookieSessionStorage", () => {
	test("restores the same data when the committed Cookie is passed to get", async () => {
		const storage = new CookieSessionStorage({ secrets: ["secret-1"] });
		const session = new Session("");
		session.set("userId", "u_1");

		const setCookie = await storage.commit(session);
		const restored = await storage.get(toCookieHeader(setCookie));

		expect(restored.get("userId")).toBe("u_1");
	});

	test("returns an empty session when the Cookie header is null", async () => {
		const storage = new CookieSessionStorage({ secrets: ["secret-1"] });

		const session = await storage.get(null);

		expect(session.get("userId")).toBeUndefined();
	});

	test("a Cookie with a tampered value is treated as an empty session (does not throw)", async () => {
		const storage = new CookieSessionStorage({ secrets: ["secret-1"] });
		const session = new Session("");
		session.set("userId", "u_1");
		const setCookie = await storage.commit(session);
		const [name, value] = toCookieHeader(setCookie).split("=");

		const tampered = `${name}=${value}00`;
		const restored = await storage.get(tampered);

		expect(restored.get("userId")).toBeUndefined();
	});

	test("key rotation: a Cookie signed with the old key can still be verified when it is not first in the new key list", async () => {
		const oldStorage = new CookieSessionStorage({ secrets: ["old-secret"] });
		const session = new Session("");
		session.set("userId", "u_1");
		const setCookie = await oldStorage.commit(session);

		const rotatedStorage = new CookieSessionStorage({ secrets: ["new-secret", "old-secret"] });
		const restored = await rotatedStorage.get(toCookieHeader(setCookie));

		expect(restored.get("userId")).toBe("u_1");
	});

	test("after key rotation, a signature matching no key results in an empty session", async () => {
		const oldStorage = new CookieSessionStorage({ secrets: ["old-secret"] });
		const session = new Session("");
		session.set("userId", "u_1");
		const setCookie = await oldStorage.commit(session);

		const rotatedStorage = new CookieSessionStorage({ secrets: ["new-secret-only"] });
		const restored = await rotatedStorage.get(toCookieHeader(setCookie));

		expect(restored.get("userId")).toBeUndefined();
	});

	test("destroy returns a deletion Cookie value with Max-Age=0", async () => {
		const storage = new CookieSessionStorage({ secrets: ["secret-1"] });

		const setCookie = await storage.destroy(new Session(""));

		expect(setCookie).toContain("Max-Age=0");
	});

	test("destroy marks the session as destroyed", async () => {
		const storage = new CookieSessionStorage({ secrets: ["secret-1"] });
		const session = new Session("");

		await storage.destroy(session);

		expect(session.isDestroyed).toBe(true);
	});

	test("throws in the constructor when secrets is an empty array", () => {
		expect(() => new CookieSessionStorage({ secrets: [] })).toThrow();
	});

	test("a Cookie value with no separator between payload and signature is treated as an empty session", async () => {
		const storage = new CookieSessionStorage({ secrets: ["secret-1"] });

		const session = await storage.get("session=no-separator-here");

		expect(session.get("userId")).toBeUndefined();
	});

	test("a Cookie value whose signature segment is not valid base64url is treated as an empty session", async () => {
		const storage = new CookieSessionStorage({ secrets: ["secret-1"] });

		const session = await storage.get("session=some-payload.!!!invalid!!!");

		expect(session.get("userId")).toBeUndefined();
	});

	test("a validly signed payload that is not a plain object (array/string/number/null) is treated as an empty session", async () => {
		const secret = "secret-1";
		const storage = new CookieSessionStorage({ secrets: [secret] });

		for (const jsonPayload of [JSON.stringify([1, 2, 3]), JSON.stringify("hello"), "123", "null"]) {
			const value = await signWithSecret(secret, jsonPayload);
			const session = await storage.get(`session=${value}`);

			expect(session.data).toEqual({});
		}
	});

	test("the Cookie name can be changed via options.name", async () => {
		const storage = new CookieSessionStorage({ secrets: ["secret-1"], name: "custom_session" });
		const session = new Session("");
		session.set("userId", "u_1");

		const setCookie = await storage.commit(session);

		expect(setCookie.startsWith("custom_session=")).toBe(true);
	});

	describe("expiry", () => {
		beforeEach(() => {
			vi.useFakeTimers();
			vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		const commitNew = async (storage: CookieSessionStorage): Promise<string> => {
			const session = new Session("");
			session.set("userId", "u_1");
			return toCookieHeader(await storage.commit(session));
		};

		test("without expiry options, writes the legacy format with no expiry", async () => {
			const storage = new CookieSessionStorage({ secrets: ["secret-1"] });
			const cookieHeader = await commitNew(storage);

			expect(cookieHeader.startsWith("session=v1.")).toBe(false);
			vi.advanceTimersByTime(1000 * 60 * 60 * 24 * 365);
			expect((await storage.get(cookieHeader)).get("userId")).toBe("u_1");
		});

		test("ttlSeconds rejects a cookie that was not re-issued in time", async () => {
			const storage = new CookieSessionStorage({ secrets: ["secret-1"], ttlSeconds: 60 });
			const cookieHeader = await commitNew(storage);

			expect(cookieHeader.startsWith("session=v1.")).toBe(true);
			vi.advanceTimersByTime(59_000);
			expect((await storage.get(cookieHeader)).get("userId")).toBe("u_1");
			vi.advanceTimersByTime(1_000);
			expect((await storage.get(cookieHeader)).get("userId")).toBeUndefined();
		});

		test("absoluteTimeoutSeconds keeps the issue time across re-issues", async () => {
			const storage = new CookieSessionStorage({
				secrets: ["secret-1"],
				absoluteTimeoutSeconds: 60,
			});
			const first = await commitNew(storage);

			vi.advanceTimersByTime(40_000);
			const active = await storage.get(first);
			active.set("visits", 1);
			const second = toCookieHeader(await storage.commit(active));

			vi.advanceTimersByTime(20_000);
			expect((await storage.get(second)).get("userId")).toBeUndefined();
		});

		test("regenerate restarts the absolute lifetime", async () => {
			const storage = new CookieSessionStorage({
				secrets: ["secret-1"],
				absoluteTimeoutSeconds: 60,
			});
			const first = await commitNew(storage);

			vi.advanceTimersByTime(40_000);
			const active = await storage.get(first);
			active.regenerate();
			const second = toCookieHeader(await storage.commit(active));

			vi.advanceTimersByTime(40_000);
			expect((await storage.get(second)).get("userId")).toBe("u_1");
		});

		test("accepts a legacy cookie once and marks it for re-issue in the new format", async () => {
			const legacyStorage = new CookieSessionStorage({ secrets: ["secret-1"] });
			const legacyCookie = await commitNew(legacyStorage);
			const storage = new CookieSessionStorage({ secrets: ["secret-1"], ttlSeconds: 60 });

			const restored = await storage.get(legacyCookie);

			expect(restored.get("userId")).toBe("u_1");
			expect(restored.isDirty).toBe(true);
			const reissued = toCookieHeader(await storage.commit(restored));
			expect(reissued.startsWith("session=v1.")).toBe(true);
			vi.advanceTimersByTime(60_000);
			expect((await storage.get(reissued)).get("userId")).toBeUndefined();
		});

		test("rejects a legacy-format value whose signature covers a v1 payload", async () => {
			const storage = new CookieSessionStorage({ secrets: ["secret-1"], ttlSeconds: 60 });
			const cookieHeader = await commitNew(storage);
			const [, value = ""] = cookieHeader.split("=");

			expect((await storage.get(`session=${value.slice("v1.".length)}`)).get("userId")).toBe(
				undefined,
			);
		});

		test("signs a v1 cookie with a session-only key, not the raw secret", async () => {
			const storage = new CookieSessionStorage({ secrets: ["secret-1"], ttlSeconds: 60 });
			const cookieHeader = await commitNew(storage);
			const value = cookieHeader.slice("session=".length);
			const separator = value.lastIndexOf(".");
			const key = await crypto.subtle.importKey(
				"raw",
				new TextEncoder().encode("secret-1"),
				{ name: "HMAC", hash: "SHA-256" },
				false,
				["sign"],
			);
			const raw = await crypto.subtle.sign(
				"HMAC",
				key,
				new TextEncoder().encode(value.slice(0, separator)),
			);

			expect(value.slice(separator + 1)).not.toBe(encodeBase64Url(new Uint8Array(raw)));
			expect((await storage.get(cookieHeader)).get("userId")).toBe("u_1");
		});

		test("rejects a non-positive ttlSeconds", () => {
			expect(() => new CookieSessionStorage({ secrets: ["secret-1"], ttlSeconds: 0 })).toThrow(
				"ttlSeconds must be a positive number",
			);
		});
	});
});
