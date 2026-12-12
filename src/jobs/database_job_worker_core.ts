/**
 * Declarations shared by `{SQLite,Pg,MySql}DatabaseJobWorker`, identical in every dialect.
 * Internal: not exported from the package entry points.
 */

export const DEFAULT_MAX_ATTEMPTS = 5;

export const DEFAULT_VISIBILITY_TIMEOUT_SECONDS = 300;

export const DEFAULT_BATCH_SIZE = 10;

export const DEFAULT_INTERVAL_MS = 1000;

export const DEFAULT_MAX_ERROR_BACKOFF_MS = 30_000;

export const DEFAULT_BACKOFF_SECONDS = (attempt: number): number =>
	Math.min(3600, 30 * 2 ** (attempt - 1));

/** The subset of columns from a `runOnce` candidate row needed for processing. */
export type ClaimCandidate = {
	id: string;
	name: string;
	payload: string;
	attempts: number;
};

/**
 * Returns a Promise that resolves after `ms` milliseconds, or as soon as `signal` is
 * aborted, whichever comes first. Reliably clears the timer on abort and the event
 * listener on timeout, so each dialect's `run` polling loop can stop without
 * leaking resources.
 */
export const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
	new Promise((resolve) => {
		if (signal.aborted) {
			resolve();
			return;
		}

		const onAbort = (): void => {
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal.addEventListener("abort", onAbort, { once: true });
	});
