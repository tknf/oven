/**
 * Verifies `Job`, `JobRegistry`, and `InlineJobQueue` (job definition, registry,
 * and the development-time enqueue adapter) (docs/testing.md L1).
 */
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { describe, expect, test } from "vite-plus/test";
import { InlineJobQueue } from "../../src/jobs/inline_job_queue.js";
import { Job, JobPayloadValidationError } from "../../src/jobs/job.js";
import { assertValidEnqueueOptions } from "../../src/jobs/job_queue.js";
import { JobRegistry } from "../../src/jobs/job_registry.js";

type GreetJobPayload = { name: string };

/** A minimal job for tests, which records call contents into `calls`. */
class GreetJob extends Job<GreetJobPayload> {
	readonly name = "greet";
	readonly calls: GreetJobPayload[] = [];

	async perform(payload: GreetJobPayload): Promise<void> {
		this.calls.push(payload);
	}
}

describe("JobRegistry", () => {
	test("a registered job can be looked up with resolve", () => {
		const registry = new JobRegistry();
		const job = new GreetJob();

		registry.register(job);
		const registered = registry.resolve("greet");

		expect(registered?.name).toBe("greet");
	});

	test("resolve returns undefined for an unregistered job name", () => {
		const registry = new JobRegistry();

		expect(registry.resolve("unknown")).toBeUndefined();
	});

	test("registering a job with the same name twice throws", () => {
		const registry = new JobRegistry();
		registry.register(new GreetJob());

		expect(() => registry.register(new GreetJob())).toThrow(/greet/);
	});

	test("perform on the resolved instance delegates to the job's own perform", async () => {
		const registry = new JobRegistry();
		const job = new GreetJob();
		registry.register(job);

		const registered = registry.resolve("greet");
		await registered?.perform({ name: "Taro" });

		expect(job.calls).toEqual([{ name: "Taro" }]);
	});
});

describe("InlineJobQueue", () => {
	test("enqueue immediately runs perform via JobRegistry", async () => {
		const registry = new JobRegistry();
		const job = new GreetJob();
		registry.register(job);

		await new InlineJobQueue(registry).enqueue(job, { name: "Hanako" });

		expect(job.calls).toEqual([{ name: "Hanako" }]);
	});

	test("enqueueing a job not registered in JobRegistry throws", async () => {
		const registry = new JobRegistry();
		const job = new GreetJob();

		await expect(new InlineJobQueue(registry).enqueue(job, { name: "Hanako" })).rejects.toThrow(
			/greet/,
		);
	});

	test("specifying delaySeconds still runs perform immediately, without delay", async () => {
		const registry = new JobRegistry();
		const job = new GreetJob();
		registry.register(job);

		await new InlineJobQueue(registry).enqueue(job, { name: "Hanako" }, { delaySeconds: 60 });

		expect(job.calls).toEqual([{ name: "Hanako" }]);
	});

	test("specifying an invalid delaySeconds throws without running perform", async () => {
		const registry = new JobRegistry();
		const job = new GreetJob();
		registry.register(job);

		await expect(
			new InlineJobQueue(registry).enqueue(job, { name: "Hanako" }, { delaySeconds: -1 }),
		).rejects.toThrow(/delaySeconds/);
		expect(job.calls).toEqual([]);
	});
});

describe("assertValidEnqueueOptions", () => {
	test("undefined is OK", () => {
		expect(() => assertValidEnqueueOptions(undefined)).not.toThrow();
	});

	test("an empty object is OK", () => {
		expect(() => assertValidEnqueueOptions({})).not.toThrow();
	});

	test("delaySeconds: 0 is OK", () => {
		expect(() => assertValidEnqueueOptions({ delaySeconds: 0 })).not.toThrow();
	});

	test("delaySeconds: 60 is OK", () => {
		expect(() => assertValidEnqueueOptions({ delaySeconds: 60 })).not.toThrow();
	});

	test.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
		"delaySeconds: %p throws",
		(delaySeconds) => {
			expect(() => assertValidEnqueueOptions({ delaySeconds })).toThrow(/delaySeconds/);
		},
	);

	test("priority: -1 (negative) is OK", () => {
		expect(() => assertValidEnqueueOptions({ priority: -1 })).not.toThrow();
	});

	test("priority omitted is OK", () => {
		expect(() => assertValidEnqueueOptions({ priority: undefined })).not.toThrow();
	});

	test.each([1.5, Number.NaN, Number.POSITIVE_INFINITY])(
		"priority: %p (non-integer) throws",
		(priority) => {
			expect(() => assertValidEnqueueOptions({ priority })).toThrow(/priority/);
		},
	);

	test("uniqueKey omitted or valid non-empty string (up to 255 chars) is OK", () => {
		expect(() => assertValidEnqueueOptions({ uniqueKey: undefined })).not.toThrow();
		expect(() => assertValidEnqueueOptions({ uniqueKey: "order-123" })).not.toThrow();
		expect(() => assertValidEnqueueOptions({ uniqueKey: "a".repeat(255) })).not.toThrow();
	});

	test.each(["", "   ", " lead", "trail ", "a".repeat(256)])(
		"uniqueKey: %p throws",
		(uniqueKey) => {
			expect(() => assertValidEnqueueOptions({ uniqueKey })).toThrow(/uniqueKey/);
		},
	);
});

const defineStubSchema = <Output>(
	validate: (
		value: unknown,
	) => StandardSchemaV1.Result<Output> | Promise<StandardSchemaV1.Result<Output>>,
): StandardSchemaV1<unknown, Output> => ({
	"~standard": {
		version: 1,
		vendor: "oven-test",
		validate,
	},
});

const createTrimmedGreetSchema = () =>
	defineStubSchema<{ name: string }>((value) => {
		if (
			typeof value === "object" &&
			value !== null &&
			"name" in value &&
			typeof value.name === "string" &&
			value.name.trim().length > 0
		) {
			return { value: { name: value.name.trim() } };
		}
		return {
			issues: [{ message: "name must be a non-empty string", path: ["name"] }],
		};
	});

/** Job with a synchronous schema that validates and trims `name`. */
class ValidatedGreetJob extends Job<GreetJobPayload> {
	readonly name = "validated-greet";
	readonly schema = createTrimmedGreetSchema();
	readonly calls: GreetJobPayload[] = [];

	async perform(payload: GreetJobPayload): Promise<void> {
		this.calls.push(payload);
	}
}

/** Job with an asynchronous schema that normalizes `name` to uppercase. */
class AsyncValidatedGreetJob extends Job<GreetJobPayload> {
	readonly name = "async-validated-greet";
	readonly schema = defineStubSchema<GreetJobPayload>(async (value) => {
		if (
			typeof value === "object" &&
			value !== null &&
			"name" in value &&
			typeof value.name === "string" &&
			value.name.trim().length > 0
		) {
			return { value: { name: value.name.trim().toUpperCase() } };
		}
		return {
			issues: [{ message: "invalid name" }],
		};
	});
	readonly calls: GreetJobPayload[] = [];

	async perform(payload: GreetJobPayload): Promise<void> {
		this.calls.push(payload);
	}
}

describe("Job#schema validation", () => {
	test("JobRegistry validates and transforms payloads with a synchronous schema", async () => {
		const registry = new JobRegistry();
		const job = new ValidatedGreetJob();
		registry.register(job);

		const registered = registry.resolve("validated-greet");
		expect(registered).toBeDefined();
		await registered?.perform({ name: "  Taro  " });

		expect(job.calls).toEqual([{ name: "Taro" }]);
	});

	test("JobRegistry supports asynchronous schemas", async () => {
		const registry = new JobRegistry();
		const job = new AsyncValidatedGreetJob();
		registry.register(job);

		await registry.resolve("async-validated-greet")?.perform({ name: "  hanako " });

		expect(job.calls).toEqual([{ name: "HANAKO" }]);
	});

	test("JobRegistry throws JobPayloadValidationError when validation fails without calling perform", async () => {
		const registry = new JobRegistry();
		const job = new ValidatedGreetJob();
		registry.register(job);

		let caught: unknown;
		try {
			await registry.resolve("validated-greet")?.perform({ name: "   " });
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(JobPayloadValidationError);
		if (caught instanceof JobPayloadValidationError) {
			expect(caught.jobName).toBe("validated-greet");
			expect(caught.issues).toEqual([
				{ message: "name must be a non-empty string", path: ["name"] },
			]);
		}
		expect(job.calls).toEqual([]);
	});

	test("JobPayloadValidationError preserves full nested issue paths in its message", async () => {
		class OrderJob extends Job<{ order: { items: Array<{ sku: string }> } }> {
			readonly name = "process-order";
			readonly schema = defineStubSchema<{ order: { items: Array<{ sku: string }> } }>(() => ({
				issues: [{ message: "required", path: ["order", "items", 0, { key: "sku" }] }],
			}));

			async perform(): Promise<void> {}
		}

		const registry = new JobRegistry();
		registry.register(new OrderJob());

		await expect(registry.resolve("process-order")?.perform({})).rejects.toThrow(
			/order\.items\.0\.sku: required/,
		);
	});

	test("InlineJobQueue validates and transforms payloads and rejects invalid payloads", async () => {
		const registry = new JobRegistry();
		const job = new ValidatedGreetJob();
		registry.register(job);
		const queue = new InlineJobQueue(registry);

		await queue.enqueue(job, { name: "  Kenji  " });
		expect(job.calls).toEqual([{ name: "Kenji" }]);

		await expect(queue.enqueue(job, { name: "" })).rejects.toBeInstanceOf(
			JobPayloadValidationError,
		);
		expect(job.calls).toHaveLength(1);
	});

	test("InlineJobQueue validates uniqueKey enqueue option", async () => {
		const registry = new JobRegistry();
		const job = new GreetJob();
		registry.register(job);
		const queue = new InlineJobQueue(registry);

		await expect(queue.enqueue(job, { name: "Taro" }, { uniqueKey: "  " })).rejects.toThrow(
			/uniqueKey/,
		);
		expect(job.calls).toEqual([]);
	});
});
