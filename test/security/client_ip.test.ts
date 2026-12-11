import { Hono } from "hono";
import type { ConnInfo } from "hono/conninfo";
import { describe, expect, test } from "vite-plus/test";
import type { ClientIpSource } from "../../src/security/client_ip.js";
import { clientIp } from "../../src/security/client_ip.js";

const readIp = async (
	options: ClientIpSource,
	headers: Record<string, string> = {},
): Promise<string | null> => {
	const app = new Hono().get("/", (c) => c.json({ ip: clientIp(c, options) ?? null }));
	const response = await app.request("/", { headers });
	const body: unknown = await response.json();
	if (typeof body !== "object" || body === null || !("ip" in body)) throw new Error("bad body");
	return typeof body.ip === "string" ? body.ip : null;
};

const connInfo = (address: string | undefined): ConnInfo => ({
	remote: address === undefined ? {} : { address, addressType: "IPv4" },
});

describe("clientIp", () => {
	test("cloudflare reads CF-Connecting-IP", async () => {
		expect(await readIp({ source: "cloudflare" }, { "CF-Connecting-IP": "203.0.113.7" })).toBe(
			"203.0.113.7",
		);
	});

	test("cloudflare returns undefined without the header", async () => {
		expect(await readIp({ source: "cloudflare" })).toBeNull();
	});

	test("x-forwarded-for takes the entry appended by the outermost trusted proxy", async () => {
		const headers = { "X-Forwarded-For": "198.51.100.1, 203.0.113.7, 10.0.0.2" };

		expect(await readIp({ source: "x-forwarded-for", trustedProxies: 1 }, headers)).toBe(
			"10.0.0.2",
		);
		expect(await readIp({ source: "x-forwarded-for", trustedProxies: 2 }, headers)).toBe(
			"203.0.113.7",
		);
	});

	test("x-forwarded-for ignores entries a client prepended", async () => {
		const headers = { "X-Forwarded-For": "1.1.1.1, 203.0.113.7" };

		expect(await readIp({ source: "x-forwarded-for", trustedProxies: 1 }, headers)).toBe(
			"203.0.113.7",
		);
	});

	test("x-forwarded-for returns undefined when there are fewer entries than trusted proxies", async () => {
		const headers = { "X-Forwarded-For": "203.0.113.7" };

		expect(await readIp({ source: "x-forwarded-for", trustedProxies: 2 }, headers)).toBeNull();
		expect(await readIp({ source: "x-forwarded-for", trustedProxies: 1 })).toBeNull();
	});

	test("x-forwarded-for rejects a non-positive trustedProxies", async () => {
		const app = new Hono().get("/", (c) =>
			c.text(clientIp(c, { source: "x-forwarded-for", trustedProxies: 0 }) ?? ""),
		);

		const response = await app.request("/", { headers: { "X-Forwarded-For": "203.0.113.7" } });

		expect(response.status).toBe(500);
	});

	test("connection reads the remote address from getConnInfo", async () => {
		expect(
			await readIp({ source: "connection", getConnInfo: () => connInfo("192.0.2.4") }, {}),
		).toBe("192.0.2.4");
		expect(
			await readIp({ source: "connection", getConnInfo: () => connInfo(undefined) }, {}),
		).toBeNull();
	});

	test("connection ignores client-supplied forwarding headers", async () => {
		expect(
			await readIp(
				{ source: "connection", getConnInfo: () => connInfo("192.0.2.4") },
				{ "CF-Connecting-IP": "1.1.1.1", "X-Forwarded-For": "1.1.1.1" },
			),
		).toBe("192.0.2.4");
	});
});
