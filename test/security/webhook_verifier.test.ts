/**
 * Verifies `WebhookVerifier` (`src/security/webhook_verifier.ts`):
 * combined and separate timestamp headers, hex/base64/base64url encodings,
 * zero-downtime secret rotation, timestamp tolerance rejection, raw-body
 * `maxBodyBytes` limits, replay protection via `KeyValueStore`, and
 * constructor validation.
 */
import { Hono } from "hono";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { InMemoryKeyValueStore } from "../../src/kv/in_memory_key_value_store.js";
import { WebhookVerifier } from "../../src/security/webhook_verifier.js";

const SECRET_A = "whsec_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SECRET_B = "whsec_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

afterEach(() => {
	vi.useRealTimers();
});

describe("WebhookVerifier", () => {
	test("validates constructor options", () => {
		expect(() => new WebhookVerifier({ secrets: [] })).toThrow(/at least one/);
		expect(() => new WebhookVerifier({ secrets: [""] })).toThrow(/non-empty secret/);
		expect(() => new WebhookVerifier({ secrets: [SECRET_A], header: "   " })).toThrow(
			/header must be a non-empty string/,
		);
		expect(() => new WebhookVerifier({ secrets: [SECRET_A], timestampHeader: "  " })).toThrow(
			/timestampHeader/,
		);
		expect(() => new WebhookVerifier({ secrets: [SECRET_A], idHeader: "  " })).toThrow(/idHeader/);
		expect(() => new WebhookVerifier({ secrets: [SECRET_A], scheme: "" })).toThrow(/scheme/);
		expect(() => new WebhookVerifier({ secrets: [SECRET_A], scheme: "t" })).toThrow(/scheme/);
		expect(() => new WebhookVerifier({ secrets: [SECRET_A], scheme: "v1=" })).toThrow(/scheme/);
		expect(() => new WebhookVerifier({ secrets: [SECRET_A], scheme: "a,b" })).toThrow(/scheme/);
		expect(() => new WebhookVerifier({ secrets: [SECRET_A], toleranceSeconds: 0 })).toThrow(
			/toleranceSeconds/,
		);
		expect(
			() => new WebhookVerifier({ secrets: [SECRET_A], toleranceSeconds: Number.NaN }),
		).toThrow(/toleranceSeconds/);
		expect(() => new WebhookVerifier({ secrets: [SECRET_A], maxBodyBytes: 0 })).toThrow(
			/maxBodyBytes/,
		);
		expect(() => new WebhookVerifier({ secrets: [SECRET_A], maxBodyBytes: 1.5 })).toThrow(
			/maxBodyBytes/,
		);
	});

	test("verifies combined t=...,v1=... signature on both Hono Context and raw Request", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
		const nowSeconds = Math.floor(Date.now() / 1000);
		const verifier = new WebhookVerifier({ secrets: [SECRET_A] });
		const payload = JSON.stringify({ event: "invoice.paid", id: "evt_1" });
		const signed = await verifier.sign(payload);

		expect(signed.header).toBe("X-Webhook-Signature");
		expect(signed.timestamp).toBe(nowSeconds);
		expect(signed.value).toBe(`t=${nowSeconds},v1=${signed.signature}`);

		const directResult = await verifier.verify(
			new Request("https://example.com/webhooks", {
				method: "POST",
				headers: { [signed.header]: signed.value },
				body: payload,
			}),
		);
		expect(directResult).toEqual({ ok: true, rawBody: payload, timestamp: nowSeconds });

		const app = new Hono();
		app.post("/webhooks", async (c) => {
			const result = await verifier.verify(c);
			return c.json(result, result.ok ? 200 : 400);
		});
		const res = await app.request("/webhooks", {
			method: "POST",
			headers: { [signed.header]: signed.value },
			body: payload,
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, rawBody: payload, timestamp: nowSeconds });
	});

	test("ignores unrelated signature versions and accepts multi-signature headers when any candidate matches", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
		const verifier = new WebhookVerifier({ secrets: [SECRET_A] });
		const payload = '{"ok":true}';
		const signed = await verifier.sign(payload);

		const res = await verifier.verify(
			new Request("https://example.com/webhooks", {
				method: "POST",
				headers: {
					[signed.header]: `t=${signed.timestamp},v0=deadbeef,v1=${"0".repeat(64)},v1=${signed.signature}`,
				},
				body: payload,
			}),
		);
		expect(res).toEqual({ ok: true, rawBody: payload, timestamp: signed.timestamp });
	});

	test("supports zero-downtime secret rotation (signs with secrets[0], verifies any secret)", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
		const oldSigner = new WebhookVerifier({ secrets: [SECRET_A] });
		const rotatingVerifier = new WebhookVerifier({ secrets: [SECRET_B, SECRET_A] });
		const payload = '{"rotated":true}';

		const oldSigned = await oldSigner.sign(payload);
		expect(
			await rotatingVerifier.verify(
				new Request("https://example.com/webhooks", {
					method: "POST",
					headers: { [oldSigned.header]: oldSigned.value },
					body: payload,
				}),
			),
		).toEqual({ ok: true, rawBody: payload, timestamp: oldSigned.timestamp });

		const newSigned = await rotatingVerifier.sign(payload);
		expect(
			await oldSigner.verify(
				new Request("https://example.com/webhooks", {
					method: "POST",
					headers: { [newSigned.header]: newSigned.value },
					body: payload,
				}),
			),
		).toEqual({
			ok: false,
			reason: "invalid-signature",
			message: "Webhook signature verification failed",
		});
		expect(
			await rotatingVerifier.verify(
				new Request("https://example.com/webhooks", {
					method: "POST",
					headers: { [newSigned.header]: newSigned.value },
					body: payload,
				}),
			),
		).toEqual({ ok: true, rawBody: payload, timestamp: newSigned.timestamp });
	});

	test.each([
		["hex", "v1"],
		["base64", "sha256"],
		["base64url", ""],
	] as const)(
		"supports separate timestampHeader with encoding=%s and scheme=%p",
		async (encoding, scheme) => {
			vi.useFakeTimers();
			vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
			const verifier = new WebhookVerifier({
				secrets: [SECRET_A],
				header: "X-Custom-Sig",
				timestampHeader: "X-Custom-Timestamp",
				scheme,
				encoding,
			});
			const payload = '{"separate":true}';
			const signed = await verifier.sign(payload);

			expect(signed.timestampHeader).toBe("X-Custom-Timestamp");
			expect(signed.value).toBe(scheme ? `${scheme}=${signed.signature}` : signed.signature);

			const result = await verifier.verify(
				new Request("https://example.com/webhooks", {
					method: "POST",
					headers: {
						[signed.header]: signed.value,
						[signed.timestampHeader as string]: String(signed.timestamp),
					},
					body: payload,
				}),
			);
			expect(result).toEqual({ ok: true, rawBody: payload, timestamp: signed.timestamp });
		},
	);

	test("returns missing-header and malformed-header for invalid header shapes", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
		const now = Math.floor(Date.now() / 1000);
		const combined = new WebhookVerifier({ secrets: [SECRET_A] });

		expect(await combined.verify(new Request("https://example.com/w", { method: "POST" }))).toEqual(
			{ ok: false, reason: "missing-header", message: "Missing webhook signature header" },
		);

		const malformedCombined = [
			"v1=abcd",
			`t=${now},t=${now},v1=${"aa".repeat(32)}`,
			`t=0${now},v1=${"aa".repeat(32)}`,
			`t=abc,v1=${"aa".repeat(32)}`,
			`t=${now}`,
			`t=${now},v1=not-hex`,
			`t=${now},malformed`,
			`t=${now},${Array.from({ length: 11 }, () => `v1=${"aa".repeat(32)}`).join(",")}`,
		];
		for (const headerVal of malformedCombined) {
			const res = await combined.verify(
				new Request("https://example.com/w", {
					method: "POST",
					headers: { "X-Webhook-Signature": headerVal },
					body: "{}",
				}),
			);
			expect(res.ok).toBe(false);
			if (!res.ok) expect(res.reason).toBe("malformed-header");
		}

		const separate = new WebhookVerifier({
			secrets: [SECRET_A],
			timestampHeader: "X-Webhook-Timestamp",
			scheme: "v1",
		});
		const missingSep = await separate.verify(
			new Request("https://example.com/w", {
				method: "POST",
				headers: { "X-Webhook-Signature": `v1=${"aa".repeat(32)}` },
			}),
		);
		expect(missingSep.ok).toBe(false);
		if (!missingSep.ok) expect(missingSep.reason).toBe("missing-header");

		for (const [ts, sig] of [
			[`0${now}`, `v1=${"aa".repeat(32)}`],
			[String(now), "bad-prefix"],
			[String(now), "v1=invalid"],
		]) {
			const res = await separate.verify(
				new Request("https://example.com/w", {
					method: "POST",
					headers: { "X-Webhook-Timestamp": ts, "X-Webhook-Signature": sig },
				}),
			);
			expect(res.ok).toBe(false);
			if (!res.ok) expect(res.reason).toBe("malformed-header");
		}
	});

	test("enforces toleranceSeconds symmetrically including exact boundary", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-05T00:05:00.000Z"));
		const now = Math.floor(Date.now() / 1000);
		const verifier = new WebhookVerifier({ secrets: [SECRET_A], toleranceSeconds: 60 });
		const payload = "{}";

		for (const delta of [-60, 0, 60]) {
			const signed = await verifier.sign(payload, { timestamp: now + delta });
			const okRes = await verifier.verify(
				new Request("https://example.com/w", {
					method: "POST",
					headers: { [signed.header]: signed.value },
					body: payload,
				}),
			);
			expect(okRes.ok).toBe(true);
		}

		for (const delta of [-61, 61]) {
			const signed = await verifier.sign(payload, { timestamp: now + delta });
			const outOfRange = await verifier.verify(
				new Request("https://example.com/w", {
					method: "POST",
					headers: { [signed.header]: signed.value },
					body: payload,
				}),
			);
			expect(outOfRange.ok).toBe(false);
			if (!outOfRange.ok) expect(outOfRange.reason).toBe("timestamp-out-of-range");
		}
	});

	test("returns invalid-signature on tampered body or wrong secret without poisoning replayStore", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
		const replayStore = new InMemoryKeyValueStore();
		const verifier = new WebhookVerifier({ secrets: [SECRET_A], replayStore });
		const payload = '{"amount":100}';
		const signed = await verifier.sign(payload);

		const badRes = await verifier.verify(
			new Request("https://example.com/w", {
				method: "POST",
				headers: { [signed.header]: signed.value },
				body: '{"amount":999}',
			}),
		);
		expect(badRes.ok).toBe(false);
		if (!badRes.ok) expect(badRes.reason).toBe("invalid-signature");

		// Genuine payload signed with the same header still succeeds (replayStore was not written on failure).
		const goodRes = await verifier.verify(
			new Request("https://example.com/w", {
				method: "POST",
				headers: { [signed.header]: signed.value },
				body: payload,
			}),
		);
		expect(goodRes.ok).toBe(true);
	});

	test("enforces maxBodyBytes via Content-Length and streaming body limits", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
		const verifier = new WebhookVerifier({ secrets: [SECRET_A], maxBodyBytes: 8 });
		const bigBody = "123456789";
		const signed = await verifier.sign(bigBody);

		const byContentLength = await verifier.verify(
			new Request("https://example.com/w", {
				method: "POST",
				headers: { [signed.header]: signed.value, "Content-Length": "9" },
				body: bigBody,
			}),
		);
		expect(byContentLength.ok).toBe(false);
		if (!byContentLength.ok) expect(byContentLength.reason).toBe("body-too-large");

		const cancelSpy = vi.fn(async () => {});
		const encoder = new TextEncoder();
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode("1234"));
				controller.enqueue(encoder.encode("56789"));
				controller.enqueue(encoder.encode("extra"));
				controller.close();
			},
			cancel: cancelSpy,
		});
		const requestInit: RequestInit & { duplex: "half" } = {
			method: "POST",
			headers: { [signed.header]: signed.value },
			body: stream,
			duplex: "half",
		};
		const streamReq = new Request("https://example.com/w", requestInit);
		const byStream = await verifier.verify(streamReq);
		expect(byStream.ok).toBe(false);
		if (!byStream.ok) expect(byStream.reason).toBe("body-too-large");
		expect(cancelSpy).toHaveBeenCalledOnce();
	});

	test("replayStore rejects replayed messages and duplicate delivery IDs until TTL expires", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
		const replayStore = new InMemoryKeyValueStore();
		const verifier = new WebhookVerifier({
			secrets: [SECRET_A],
			toleranceSeconds: 60,
			replayStore,
			idHeader: "X-Webhook-Id",
		});
		const payload = '{"event":"created"}';
		const signed = await verifier.sign(payload);

		const first = await verifier.verify(
			new Request("https://example.com/w", {
				method: "POST",
				headers: {
					[signed.header]: signed.value,
					"X-Webhook-Id": "deliv_123",
				},
				body: payload,
			}),
		);
		expect(first).toEqual({
			ok: true,
			rawBody: payload,
			timestamp: signed.timestamp,
			id: "deliv_123",
		});

		// Replayed delivery with altered non-matching signature list still triggers replay check.
		const replay = await verifier.verify(
			new Request("https://example.com/w", {
				method: "POST",
				headers: {
					[signed.header]: `t=${signed.timestamp},v1=${"aa".repeat(32)},v1=${signed.signature}`,
					"X-Webhook-Id": "deliv_123",
				},
				body: payload,
			}),
		);
		expect(replay.ok).toBe(false);
		if (!replay.ok) expect(replay.reason).toBe("replayed");

		// Replayed signed payload with mutated X-Webhook-Id is rejected (cannot bypass via unsigned idHeader).
		const mutatedId = await verifier.verify(
			new Request("https://example.com/w", {
				method: "POST",
				headers: {
					[signed.header]: signed.value,
					"X-Webhook-Id": "deliv_forged_future_id",
				},
				body: payload,
			}),
		);
		expect(mutatedId.ok).toBe(false);
		if (!mutatedId.ok) expect(mutatedId.reason).toBe("replayed");

		// Replayed signed payload with stripped X-Webhook-Id is also rejected.
		const strippedId = await verifier.verify(
			new Request("https://example.com/w", {
				method: "POST",
				headers: { [signed.header]: signed.value },
				body: payload,
			}),
		);
		expect(strippedId.ok).toBe(false);
		if (!strippedId.ok) expect(strippedId.reason).toBe("replayed");

		// Because msgKey rejected before idKey was recorded, deliv_forged_future_id was NOT poisoned
		// for a later distinct signed delivery.
		const distinctSigned = await verifier.sign('{"event":"updated"}');
		const distinctDelivery = await verifier.verify(
			new Request("https://example.com/w", {
				method: "POST",
				headers: {
					[distinctSigned.header]: distinctSigned.value,
					"X-Webhook-Id": "deliv_forged_future_id",
				},
				body: '{"event":"updated"}',
			}),
		);
		expect(distinctDelivery.ok).toBe(true);

		// A distinct signed payload reusing an already-seen X-Webhook-Id is rejected as replayed.
		const anotherSigned = await verifier.sign('{"event":"another"}');
		const reusedId = await verifier.verify(
			new Request("https://example.com/w", {
				method: "POST",
				headers: {
					[anotherSigned.header]: anotherSigned.value,
					"X-Webhook-Id": "deliv_123",
				},
				body: '{"event":"another"}',
			}),
		);
		expect(reusedId.ok).toBe(false);
		if (!reusedId.ok) expect(reusedId.reason).toBe("replayed");

		// Without idHeader, identical signed message replays are rejected.
		const noIdVerifier = new WebhookVerifier({
			secrets: [SECRET_A],
			toleranceSeconds: 60,
			replayStore,
		});
		const sNoId = await noIdVerifier.sign('{"event":"ping"}');
		expect(
			(
				await noIdVerifier.verify(
					new Request("https://example.com/w", {
						method: "POST",
						headers: { [sNoId.header]: sNoId.value },
						body: '{"event":"ping"}',
					}),
				)
			).ok,
		).toBe(true);
		const dupNoId = await noIdVerifier.verify(
			new Request("https://example.com/w", {
				method: "POST",
				headers: { [sNoId.header]: `${sNoId.value},v1=${"bb".repeat(32)}` },
				body: '{"event":"ping"}',
			}),
		);
		expect(dupNoId.ok).toBe(false);
		if (!dupNoId.ok) expect(dupNoId.reason).toBe("replayed");

		// Future-skewed timestamp = now + toleranceSeconds cannot be replayed right at now + 2*toleranceSeconds.
		const nowSec = Math.floor(Date.now() / 1000);
		const futureSkewed = await verifier.sign('{"event":"skewed"}', { timestamp: nowSec + 60 });
		expect(
			(
				await verifier.verify(
					new Request("https://example.com/w", {
						method: "POST",
						headers: {
							[futureSkewed.header]: futureSkewed.value,
							"X-Webhook-Id": "deliv_skew_1",
						},
						body: '{"event":"skewed"}',
					}),
				)
			).ok,
		).toBe(true);
		vi.advanceTimersByTime(120 * 1000);
		const replayAtBoundary = await verifier.verify(
			new Request("https://example.com/w", {
				method: "POST",
				headers: {
					[futureSkewed.header]: futureSkewed.value,
					"X-Webhook-Id": "deliv_skew_1",
				},
				body: '{"event":"skewed"}',
			}),
		);
		expect(replayAtBoundary.ok).toBe(false);
		if (!replayAtBoundary.ok) expect(replayAtBoundary.reason).toBe("replayed");

		// TTL expires cleanly after toleranceSeconds * 2 + 2s margin.
		vi.advanceTimersByTime(5 * 1000);
		const freshSigned = await verifier.sign(payload);
		const afterTtl = await verifier.verify(
			new Request("https://example.com/w", {
				method: "POST",
				headers: {
					[freshSigned.header]: freshSigned.value,
					"X-Webhook-Id": "deliv_123",
				},
				body: payload,
			}),
		);
		expect(afterTtl.ok).toBe(true);
	});

	test("verifies empty body cleanly and base64/base64url malformed inputs", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
		const verifier = new WebhookVerifier({ secrets: [SECRET_A] });
		const signed = await verifier.sign("");

		const res = await verifier.verify(
			new Request("https://example.com/w", {
				method: "POST",
				headers: { [signed.header]: signed.value },
			}),
		);
		expect(res).toEqual({ ok: true, rawBody: "", timestamp: signed.timestamp });

		const b64Verifier = new WebhookVerifier({
			secrets: [SECRET_A],
			encoding: "base64",
		});
		const badB64 = await b64Verifier.verify(
			new Request("https://example.com/w", {
				method: "POST",
				headers: { "X-Webhook-Signature": `t=${signed.timestamp},v1=!!!` },
			}),
		);
		expect(badB64.ok).toBe(false);
		if (!badB64.ok) expect(badB64.reason).toBe("malformed-header");

		const b64urlVerifier = new WebhookVerifier({
			secrets: [SECRET_A],
			encoding: "base64url",
		});
		for (const malformedB64Url of ["a", "AA="]) {
			const badB64Url = await b64urlVerifier.verify(
				new Request("https://example.com/w", {
					method: "POST",
					headers: { "X-Webhook-Signature": `t=${signed.timestamp},v1=${malformedB64Url}` },
				}),
			);
			expect(badB64Url.ok).toBe(false);
			if (!badB64Url.ok) expect(badB64Url.reason).toBe("malformed-header");
		}
	});

	test("preserves UTF-8 BOM, verifies raw non-UTF-8 bytes, and enforces streaming byte cap even with spoofed Content-Length", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
		const verifier = new WebhookVerifier({ secrets: [SECRET_A], maxBodyBytes: 8 });

		// BOM preserved across sign -> verify round-trip.
		const bomPayload = '\uFEFF{"ok":true}';
		const bomVerifier = new WebhookVerifier({ secrets: [SECRET_A] });
		const bomSigned = await bomVerifier.sign(bomPayload);
		const bomRes = await bomVerifier.verify(
			new Request("https://example.com/w", {
				method: "POST",
				headers: { [bomSigned.header]: bomSigned.value },
				body: bomPayload,
			}),
		);
		expect(bomRes).toEqual({
			ok: true,
			rawBody: bomPayload,
			timestamp: bomSigned.timestamp,
		});

		// Raw binary payload containing invalid UTF-8 sequences (0x80, 0xFF) is NOT malleable.
		const rawBinaryA = new Uint8Array([0x80, 0xff, 0x61]);
		const rawBinaryB = new Uint8Array([0x81, 0xff, 0x61]);
		const ts = Math.floor(Date.now() / 1000);
		const key = await crypto.subtle.importKey(
			"raw",
			new TextEncoder().encode(SECRET_A),
			{ name: "HMAC", hash: "SHA-256" },
			false,
			["sign"],
		);
		const prefix = new TextEncoder().encode(`${ts}.`);
		const sigInput = new Uint8Array(prefix.byteLength + rawBinaryA.byteLength);
		sigInput.set(prefix, 0);
		sigInput.set(rawBinaryA, prefix.byteLength);
		const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, sigInput));
		const hexSig = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");

		expect(
			(
				await bomVerifier.verify(
					new Request("https://example.com/w", {
						method: "POST",
						headers: { "X-Webhook-Signature": `t=${ts},v1=${hexSig}` },
						body: rawBinaryA,
					}),
				)
			).ok,
		).toBe(true);
		expect(
			(
				await bomVerifier.verify(
					new Request("https://example.com/w", {
						method: "POST",
						headers: { "X-Webhook-Signature": `t=${ts},v1=${hexSig}` },
						body: rawBinaryB,
					}),
				)
			).ok,
		).toBe(false);

		// Multi-byte UTF-8 enforced strictly by byte length, even with spoofed smaller Content-Length.
		const multiBytePayload = "あいう"; // 9 UTF-8 bytes > maxBodyBytes (8)
		const multiSigned = await verifier.sign(multiBytePayload);
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(multiBytePayload));
				controller.close();
			},
		});
		const spoofedReq = new Request("https://example.com/w", {
			method: "POST",
			headers: {
				[multiSigned.header]: multiSigned.value,
				"Content-Length": "3",
			},
			body: stream,
			duplex: "half",
		} as RequestInit);
		const tooLarge = await verifier.verify(spoofedReq);
		expect(tooLarge.ok).toBe(false);
		if (!tooLarge.ok) expect(tooLarge.reason).toBe("body-too-large");
	});

	test("integrates with Hono bodyCache in middleware/routes and rejects consumed uncached Request", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
		const verifier = new WebhookVerifier({ secrets: [SECRET_A] });
		const payload = JSON.stringify({ event: "paid", amount: 500 });
		const signed = await verifier.sign(payload);

		const app = new Hono();
		app.use("/mw/*", async (c, next) => {
			const res = await verifier.verify(c);
			if (!res.ok) return c.text(res.reason, 401);
			await next();
		});
		app.post("/mw/hook", async (c) => {
			const data = await c.req.json<{ event: string; amount: number }>();
			const raw = await c.req.text();
			return c.json({ event: data.event, raw });
		});
		app.post("/pre-read", async (c) => {
			await c.req.text();
			const res = await verifier.verify(c);
			return c.json(res);
		});

		const mwRes = await app.request("/mw/hook", {
			method: "POST",
			headers: { [signed.header]: signed.value, "Content-Type": "application/json" },
			body: payload,
		});
		expect(mwRes.status).toBe(200);
		expect(await mwRes.json()).toEqual({ event: "paid", raw: payload });

		const preReadRes = await app.request("/pre-read", {
			method: "POST",
			headers: { [signed.header]: signed.value },
			body: payload,
		});
		expect(preReadRes.status).toBe(200);
		expect(await preReadRes.json()).toEqual({
			ok: true,
			rawBody: payload,
			timestamp: signed.timestamp,
		});

		const plainReq = new Request("https://example.com/w", {
			method: "POST",
			headers: { [signed.header]: signed.value },
			body: payload,
		});
		expect((await verifier.verify(plainReq)).ok).toBe(true);
		await expect(verifier.verify(plainReq)).rejects.toThrow(TypeError);
	});

	test("handles separate-header scheme rotation/whitespace, hex case, malformed timestamps, sign errors, and custom replayPrefix", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
		const replayStore = new InMemoryKeyValueStore();
		const sepVerifier = new WebhookVerifier({
			secrets: [SECRET_A],
			header: "X-Sig",
			timestampHeader: "X-Ts",
			scheme: "v1",
			replayStore,
			replayPrefix: "custom-wh:",
		});
		const signed = await sepVerifier.sign('{"ok":1}');

		const sepRes = await sepVerifier.verify(
			new Request("https://example.com/w", {
				method: "POST",
				headers: {
					"X-Ts": String(signed.timestamp),
					"X-Sig": `v0=${"aa".repeat(32)}, v1 = ${signed.signature.toUpperCase()}`,
				},
				body: '{"ok":1}',
			}),
		);
		expect(sepRes.ok).toBe(true);

		await expect(sepVerifier.sign("x", { timestamp: -1 })).rejects.toThrow(RangeError);
		await expect(sepVerifier.sign("x", { timestamp: 1.5 })).rejects.toThrow(RangeError);

		for (const badHeader of [
			`t=${signed.timestamp},v1=abc`,
			`t=-1,v1=${signed.signature}`,
			`t=123.45,v1=${signed.signature}`,
			`t=123abc,v1=${signed.signature}`,
			`t=99999999999999999999,v1=${signed.signature}`,
		]) {
			const malformed = await new WebhookVerifier({ secrets: [SECRET_A] }).verify(
				new Request("https://example.com/w", {
					method: "POST",
					headers: { "X-Webhook-Signature": badHeader },
					body: '{"ok":1}',
				}),
			);
			expect(malformed.ok).toBe(false);
			if (!malformed.ok) expect(malformed.reason).toBe("malformed-header");
		}

		// Wrong decoded byte length (e.g. 16 bytes instead of 32) fails signature cleanly.
		const shortHex = await new WebhookVerifier({ secrets: [SECRET_A] }).verify(
			new Request("https://example.com/w", {
				method: "POST",
				headers: { "X-Webhook-Signature": `t=${signed.timestamp},v1=${"aa".repeat(16)}` },
				body: '{"ok":1}',
			}),
		);
		expect(shortHex.ok).toBe(false);
		if (!shortHex.ok) expect(shortHex.reason).toBe("invalid-signature");
	});
});
