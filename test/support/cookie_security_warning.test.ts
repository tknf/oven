/**
 * Verifies `warnInsecureCookieInProduction`, a runtime safeguard (SEC-202) that warns once
 * when running in a production-like environment with cookie secure left unset (docs/testing.md L1).
 */
import { afterEach, describe, expect, onTestFinished, test, vi } from "vite-plus/test";
import {
	hasSecureAttribute,
	warnInsecureCookieInProduction,
	warnInsecureCookieOverHttps,
} from "../../src/support/cookie_security_warning.js";

describe("warnInsecureCookieInProduction", () => {
	const originalNodeEnv = process.env.NODE_ENV;

	afterEach(() => {
		process.env.NODE_ENV = originalNodeEnv;
	});

	test("warns via console.warn once per context when NODE_ENV=production and secure is unset", () => {
		process.env.NODE_ENV = "production";
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

		warnInsecureCookieInProduction(undefined, "warnInsecureCookieInProduction:production-unset");
		warnInsecureCookieInProduction(undefined, "warnInsecureCookieInProduction:production-unset");

		expect(warnSpy).toHaveBeenCalledTimes(1);
		expect(warnSpy.mock.calls[0]?.[0]).toContain("secure attribute is not set");

		warnSpy.mockRestore();
	});

	test("does not call console.warn when secure is explicitly set", () => {
		process.env.NODE_ENV = "production";
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

		warnInsecureCookieInProduction(true, "warnInsecureCookieInProduction:explicitly-set");

		expect(warnSpy).not.toHaveBeenCalled();

		warnSpy.mockRestore();
	});

	test("does not call console.warn even with secure unset when not production-like", () => {
		process.env.NODE_ENV = "development";
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

		warnInsecureCookieInProduction(undefined, "warnInsecureCookieInProduction:development");

		expect(warnSpy).not.toHaveBeenCalled();

		warnSpy.mockRestore();
	});

	test("the default behavior does not reject (does not throw)", () => {
		process.env.NODE_ENV = "production";
		expect(() =>
			warnInsecureCookieInProduction(undefined, "warnInsecureCookieInProduction:does-not-throw"),
		).not.toThrow();
	});
});

describe("warnInsecureCookieOverHttps", () => {
	test("warns once per context for a cookie without Secure on an https: request", () => {
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		onTestFinished(() => warnSpy.mockRestore());

		warnInsecureCookieOverHttps(false, "https://example.com/login", "https-test:insecure");
		warnInsecureCookieOverHttps(false, "https://example.com/login", "https-test:insecure");

		expect(warnSpy).toHaveBeenCalledTimes(1);
		expect(warnSpy.mock.calls[0]?.[0]).toContain("without the Secure attribute");
	});

	test("stays silent for a Secure cookie or an http: request", () => {
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		onTestFinished(() => warnSpy.mockRestore());

		warnInsecureCookieOverHttps(true, "https://example.com/", "https-test:secure");
		warnInsecureCookieOverHttps(false, "http://localhost:5173/", "https-test:http");

		expect(warnSpy).not.toHaveBeenCalled();
	});
});

describe("hasSecureAttribute", () => {
	test("detects the Secure attribute in a Set-Cookie value", () => {
		expect(hasSecureAttribute("session=abc; Path=/; HttpOnly; Secure; SameSite=Lax")).toBe(true);
		expect(hasSecureAttribute("session=abc; Path=/; secure")).toBe(true);
		expect(hasSecureAttribute("session=abc; Path=/; HttpOnly; SameSite=Lax")).toBe(false);
		expect(hasSecureAttribute("secure=1; Path=/")).toBe(false);
	});
});
