/**
 * Periodic lease renewal shared by the `{SQLite,Pg,MySql}DatabaseJobWorker`
 * implementations (internal; not exported from `@tknf/oven/jobs`).
 *
 * A claimed row's `lockedAt` doubles as the claim token: the worker deletes or
 * fails the row only while `lockedAt` still equals the value it wrote. Another
 * worker re-claims a row whose `lockedAt` is older than the visibility
 * timeout, so a job that runs longer than that timeout would run twice. While
 * `perform` runs, the renewal moves `lockedAt` forward every `intervalMs`
 * through `renew(current, next)`, which must update the row only when its
 * `lockedAt` still equals `current` and report whether it did. `stop` waits
 * for an in-flight renewal and returns the latest token, which the caller
 * then uses for its final conditional DELETE/UPDATE.
 */
export type LeaseRenewal = {
	/** Stops renewing, waits for an in-flight renewal, and returns the current `lockedAt` token. */
	stop: () => Promise<number>;
};

export const startLeaseRenewal = (
	claimedAt: number,
	intervalMs: number | undefined,
	renew: (current: number, next: number) => Promise<boolean>,
): LeaseRenewal => {
	let lease = claimedAt;
	let chain: Promise<void> = Promise.resolve();
	const timer =
		intervalMs === undefined
			? undefined
			: setInterval(() => {
					chain = chain
						.then(async () => {
							const next = Math.max(Date.now(), lease + 1);
							if (await renew(lease, next)) lease = next;
						})
						.catch(() => undefined);
				}, intervalMs);
	return {
		stop: async () => {
			if (timer !== undefined) clearInterval(timer);
			await chain;
			return lease;
		},
	};
};

/**
 * Resolves the renewal interval from the worker options: `false` disables
 * renewal, a number is taken as seconds, and the default is a third of the
 * visibility timeout (so two renewals can fail before another worker may
 * re-claim the row).
 */
export const resolveLeaseRenewalMs = (
	leaseRenewalSeconds: number | false | undefined,
	visibilityTimeoutSeconds: number,
): number | undefined => {
	if (leaseRenewalSeconds === false) return undefined;
	const seconds = leaseRenewalSeconds ?? visibilityTimeoutSeconds / 3;
	if (!Number.isFinite(seconds) || seconds <= 0) {
		throw new Error("leaseRenewalSeconds must be a positive number or false");
	}
	return seconds * 1000;
};
