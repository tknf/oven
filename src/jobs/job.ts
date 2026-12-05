/**
 * Abstract base for a job (a unit of work to be run later). This adapter pattern keeps
 * the job definition (this class), the registry (`job_registry.ts`), and the enqueue
 * side (`job_queue.ts`) separate.
 *
 * `TPayload` is serialized for queue transport at enqueue time and reconstructed on the
 * consumer side, so it must always be a JSON-serializable value (one that round-trips
 * through `JSON.stringify` → `JSON.parse` and stays equivalent to the original — no
 * functions, `Date`, `Map`, `Set`, circular references, etc.). Implement optional
 * `schema` (`StandardSchemaV1<unknown, TPayload>`) to validate (and normalize) the
 * payload at both enqueue time and consumer execution time; validation failures throw
 * `JobPayloadValidationError`.
 */
import type { StandardSchemaV1 } from "@standard-schema/spec";

const MAX_FORMATTED_ISSUES = 3;

const formatIssuePath = (path: StandardSchemaV1.Issue["path"]): string => {
	if (!path || path.length === 0) return "(root)";
	return path
		.map((segment) => String(typeof segment === "object" ? segment.key : segment))
		.join(".");
};

const formatIssues = (issues: readonly StandardSchemaV1.Issue[]): string => {
	const formatted = issues
		.slice(0, MAX_FORMATTED_ISSUES)
		.map((issue) => `${formatIssuePath(issue.path)}: ${issue.message}`)
		.join("; ");
	return issues.length > MAX_FORMATTED_ISSUES ? `${formatted}; …` : formatted;
};

/**
 * Thrown when a job's payload fails its declared Standard Schema (`Job#schema`) at
 * enqueue or consumer execution time.
 */
export class JobPayloadValidationError extends Error {
	readonly jobName: string;
	readonly issues: readonly StandardSchemaV1.Issue[];

	constructor(jobName: string, issues: readonly StandardSchemaV1.Issue[]) {
		super(`Job "${jobName}" payload failed schema validation: ${formatIssues(issues)}`);
		this.name = "JobPayloadValidationError";
		this.jobName = jobName;
		this.issues = issues;
	}
}

export abstract class Job<TPayload> {
	/**
	 * The job's unique name. Used both as the registration key in `JobRegistry` and as
	 * the identifier for which job a `JobMessage` refers to (see `cloudflare_job_queue.ts`).
	 */
	abstract readonly name: string;

	/**
	 * Optional Standard Schema validating/transforming `payload` at enqueue time and
	 * again before `perform` executes on the consumer side.
	 */
	readonly schema?: StandardSchemaV1<unknown, TPayload>;

	/** Processes `payload`. Throw on failure (the consumer-side dispatcher routes it to retry). */
	abstract perform(payload: TPayload): Promise<void>;
}

/**
 * Validates `payload` against `job.schema` if declared (supporting sync and async
 * Standard Schemas), returning the validated payload or throwing
 * `JobPayloadValidationError`.
 */
export const validateJobPayload = async <TPayload>(
	job: Job<TPayload>,
	payload: unknown,
): Promise<TPayload> => {
	if (!job.schema) return payload as TPayload;
	const rawResult = job.schema["~standard"].validate(payload);
	const result = rawResult instanceof Promise ? await rawResult : rawResult;
	if (result.issues) throw new JobPayloadValidationError(job.name, result.issues);
	return result.value;
};
