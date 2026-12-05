/**
 * MySQL (mysql-core) counterpart of the `Broadcaster` implementation that turns
 * the RDB itself into a pub/sub. This is a parallel implementation for
 * mysql-core with the same
 * contract (column contract, GC, polling algorithm, JSDoc structure) as
 * `SQLiteDatabaseBroadcaster` in `sqlite_database_broadcaster.ts` (parallel
 * per-dialect implementation; see the JSDoc in `mysql_model.ts`).
 *
 * Both `db` (`MySqlDatabase<TQueryResult, TPreparedQueryHKT, TSchema>`; see the
 * module JSDoc in `mysql_model.ts`) and `table` are injected via the
 * constructor. The column contract `table` must satisfy
 * (`MySqlBroadcastRecordTable`) uses the same column names and meanings as
 * `SQLiteBroadcastRecordTable`, but `id` uses
 * `bigint(..., { mode: "number" }).autoincrement()` (MySQL's auto-numbering,
 * the MySQL counterpart of `SQLiteBroadcastRecordTable`'s
 * `.primaryKey({ autoIncrement: true })`):
 * - `id` (bigint mode number autoincrement, PRIMARY KEY): the polling cursor.
 *   See the module JSDoc in `sqlite_database_broadcaster.ts` for why a
 *   monotonically increasing auto-incrementing PK is used
 * - `channel` (VARCHAR NOT NULL)
 * - `data` (LONGTEXT/TEXT NOT NULL): `BroadcastMessage.data`
 * - `event` (TEXT/VARCHAR, nullable): `BroadcastMessage.event`
 * - `createdAt` (bigint mode number, NOT NULL): enqueue time (epoch ms; a
 *   32-bit `int` would be out of range, hence `bigint`)
 *
 * Why GC and immediate delivery to local listeners are skipped (unified across
 * all three dialects), the delivery guarantee, and the polling loop algorithm
 * are all identical to the module JSDoc in `sqlite_database_broadcaster.ts`.
 * Since MySQL does not support `RETURNING` (see `mysql_model.ts`), even getting
 * the inserted row's `id` for immediate delivery is not as straightforward as
 * with the other dialects, which is one more reason for choosing "polling
 * unified across all three dialects" (see "Approaches considered but not
 * adopted" in `sqlite_database_broadcaster.ts`).
 *
 * `DatabaseBroadcasterOptions`/`DatabaseBroadcasterHooks` are dialect-agnostic
 * types, so they are imported and reused from `sqlite_database_broadcaster.ts`
 * (not redefined here).
 */
import { and, asc, eq, gt, gte, inArray, lt, lte, max, or } from "drizzle-orm";
import { bigint, index, longtext, mysqlTable, varchar } from "drizzle-orm/mysql-core";
import type {
	AnyMySqlColumn,
	MySqlDatabase,
	MySqlQueryResultHKT,
	MySqlTable,
	PreparedQueryHKTBase,
	TableConfig,
} from "drizzle-orm/mysql-core";
import type { BroadcastMessage } from "./broadcaster.js";
import { Broadcaster } from "./broadcaster.js";
import type {
	DatabaseBroadcasterHooks,
	DatabaseBroadcasterOptions,
} from "./sqlite_database_broadcaster.js";

export type { DatabaseBroadcasterHooks, DatabaseBroadcasterOptions };

/**
 * Type of a Drizzle table having the columns `MySqlDatabaseBroadcaster`
 * requires. Uses `AnyMySqlColumn` (the same idea as `MySqlJobRecordTable`,
 * etc.), and does not care about the table name or any other column layout.
 */
export type MySqlBroadcastRecordTable = MySqlTable<TableConfig> & {
	id: AnyMySqlColumn<{ data: number; notNull: true }>;
	channel: AnyMySqlColumn<{ data: string; notNull: true }>;
	data: AnyMySqlColumn<{ data: string; notNull: true }>;
	event: AnyMySqlColumn<{ data: string; notNull: false }>;
	createdAt: AnyMySqlColumn<{ data: number; notNull: true }>;
};

const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_RETENTION_SECONDS = 60;
const DEFAULT_POLL_LIMIT = 1000;
const DEFAULT_GC_INTERVAL = 100;
const DEFAULT_COMMIT_LAG_MS = 5000;
const MAX_PENDING_GAP_RANGES = 64;
const MAX_RECENTLY_DELIVERED_GAP_IDS = 1024;
const DECIMAL_ID_RE = /^[0-9]+$/;

const parseAfterId = (afterId: string): number | null => {
	if (!DECIMAL_ID_RE.test(afterId)) return null;
	const parsed = Number(afterId);
	return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
};

type Listener = (message: BroadcastMessage) => void;
type PendingGapRange = {
	fromId: number;
	toId: number;
	expiresAt: number;
	channel?: string;
	minCreatedAt?: number;
};

export class MySqlDatabaseBroadcaster<
	TQueryResult extends MySqlQueryResultHKT,
	TPreparedQueryHKT extends PreparedQueryHKTBase,
	TSchema extends Record<string, unknown> = Record<string, never>,
> extends Broadcaster {
	private readonly pollIntervalMs: number;
	private readonly retentionSeconds: number;
	private readonly pollLimit: number;
	private readonly gcInterval: number;
	private readonly commitLagMs: number;
	private readonly hooks: DatabaseBroadcasterHooks;

	private readonly listenersByChannel = new Map<string, Set<Listener>>();
	private readonly pendingGaps: PendingGapRange[] = [];
	private readonly recentlyDeliveredGapIds = new Map<number, number>();
	private polling = false;
	private pollGeneration = 0;
	private cursor: number | undefined;
	private activeReplays = 0;
	private pendingReplayCursor: number | undefined;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private publishCount = 0;

	constructor(
		private readonly db: MySqlDatabase<TQueryResult, TPreparedQueryHKT, TSchema>,
		private readonly table: MySqlBroadcastRecordTable,
		options: DatabaseBroadcasterOptions = {},
		hooks: DatabaseBroadcasterHooks = {},
	) {
		super();
		const commitLagMs = options.commitLagMs ?? DEFAULT_COMMIT_LAG_MS;
		if (!Number.isInteger(commitLagMs) || commitLagMs < 0) {
			throw new RangeError("commitLagMs must be a non-negative integer");
		}
		this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
		this.retentionSeconds = options.retentionSeconds ?? DEFAULT_RETENTION_SECONDS;
		this.pollLimit = options.pollLimit ?? DEFAULT_POLL_LIMIT;
		this.gcInterval = options.gcInterval ?? DEFAULT_GC_INTERVAL;
		this.commitLagMs = commitLagMs;
		this.hooks = hooks;
	}

	/**
	 * Inserts one row for `message` into `channel`. Once every `gcInterval`
	 * calls, also deletes rows older than `retentionSeconds` (identical
	 * algorithm to `sqlite_database_broadcaster.ts`; thinned out per PER-005
	 * instead of running every time). Does not immediately deliver to local
	 * `listener`s (see module JSDoc; delivery happens on the next poll).
	 */
	async publish(channel: string, message: BroadcastMessage): Promise<void> {
		const now = Date.now();
		await this.db.insert(this.table).values({
			channel,
			data: message.data,
			event: message.event ?? null,
			createdAt: now,
		});

		this.publishCount += 1;
		if (this.publishCount < this.gcInterval) return;
		this.publishCount = 0;

		await this.db
			.delete(this.table)
			.where(lt(this.table.createdAt, now - this.retentionSeconds * 1000));
	}

	/**
	 * Starts subscribing to `channel`. The first `subscribe` call starts the
	 * polling loop; it stops once subscriptions reach zero (same contract as
	 * `sqlite_database_broadcaster.ts`). The returned function is idempotent
	 * (subsequent calls do nothing).
	 */
	subscribe(channel: string, listener: Listener): () => void {
		let listeners = this.listenersByChannel.get(channel);
		if (!listeners) {
			listeners = new Set();
			this.listenersByChannel.set(channel, listeners);
		}
		listeners.add(listener);

		if (!this.polling) this.startPolling();

		let unsubscribed = false;
		return () => {
			if (unsubscribed) return;
			unsubscribed = true;

			listeners.delete(listener);
			if (listeners.size === 0) this.listenersByChannel.delete(channel);
			if (this.listenersByChannel.size === 0) this.stopPolling();
		};
	}

	/**
	 * Replays retained messages on `channel` with `id > afterId` within
	 * `retentionSeconds`, ordered ascending by `id` (bounded by `pollLimit`).
	 * When polling with `commitLagMs > 0`, also records any skipped ID intervals
	 * up to the current tip ID so late-committing lower-ID transactions still
	 * arrive on the subsequent poll.
	 */
	async replay(channel: string, afterId: string): Promise<BroadcastMessage[]> {
		const parsedAfterId = parseAfterId(afterId);
		if (parsedAfterId === null) return [];

		const now = Date.now();
		const cutoff = now - this.retentionSeconds * 1000;
		const generation = this.polling ? this.pollGeneration : null;
		if (generation !== null) {
			this.activeReplays += 1;
		}

		try {
			const [maxRow] =
				generation !== null
					? await this.db.select({ maxId: max(this.table.id) }).from(this.table)
					: [];
			const snapshotMaxId = maxRow?.maxId ?? 0;
			if (generation !== null && !this.isStaleGeneration(generation)) {
				this.pendingReplayCursor =
					this.pendingReplayCursor === undefined
						? snapshotMaxId
						: Math.min(this.pendingReplayCursor, snapshotMaxId);
			}

			const rows = await this.db
				.select({
					id: this.table.id,
					data: this.table.data,
					event: this.table.event,
					createdAt: this.table.createdAt,
				})
				.from(this.table)
				.where(
					and(
						eq(this.table.channel, channel),
						gt(this.table.id, parsedAfterId),
						gte(this.table.createdAt, cutoff),
					),
				)
				.orderBy(asc(this.table.id))
				.limit(this.pollLimit);

			if (
				generation !== null &&
				!this.isStaleGeneration(generation) &&
				this.commitLagMs > 0 &&
				rows.length < this.pollLimit
			) {
				this.pruneRecentlyDeliveredIds(now);
				const effectiveCursor = this.cursor ?? this.pendingReplayCursor ?? snapshotMaxId;
				const gapCeiling = Math.min(snapshotMaxId, effectiveCursor);
				if (gapCeiling > parsedAfterId) {
					const expiresAt = now + this.commitLagMs;
					const recentCutoff = now - this.commitLagMs;
					let prevId = parsedAfterId;
					for (const row of rows) {
						if (row.id > gapCeiling) break;
						if (row.createdAt < recentCutoff) {
							prevId = row.id;
							continue;
						}
						if (row.id > prevId + 1) {
							this.recordReplayGapRange(prevId + 1, row.id - 1, expiresAt, channel, cutoff, now);
						}
						prevId = row.id;
					}
					if (gapCeiling > prevId) {
						this.recordReplayGapRange(prevId + 1, gapCeiling, expiresAt, channel, cutoff, now);
					}
				}
			}

			return rows.map((row) => ({
				id: String(row.id),
				data: row.data,
				event: row.event ?? undefined,
			}));
		} finally {
			if (generation !== null && !this.isStaleGeneration(generation)) {
				if (this.activeReplays > 0) {
					this.activeReplays -= 1;
				}
				if (
					this.activeReplays === 0 &&
					this.cursor === undefined &&
					this.pendingReplayCursor !== undefined
				) {
					this.cursor = this.pendingReplayCursor;
					this.pendingReplayCursor = undefined;
					this.scheduleNextPoll(0, generation);
				}
			}
		}
	}

	/** Same contract as the like-named method in `sqlite_database_broadcaster.ts` (resets cursor/gaps and starts). */
	private startPolling(): void {
		this.pollGeneration += 1;
		this.polling = true;
		this.cursor = undefined;
		this.activeReplays = 0;
		this.pendingReplayCursor = undefined;
		this.pendingGaps.length = 0;
		this.recentlyDeliveredGapIds.clear();
		this.scheduleNextPoll(0, this.pollGeneration);
	}

	private stopPolling(): void {
		this.pollGeneration += 1;
		this.polling = false;
		this.activeReplays = 0;
		this.pendingReplayCursor = undefined;
		this.pendingGaps.length = 0;
		this.recentlyDeliveredGapIds.clear();
		if (this.timer !== undefined) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
	}

	private scheduleNextPoll(delayMs: number, generation: number): void {
		if (!this.polling || generation !== this.pollGeneration) return;
		if (this.timer !== undefined) {
			clearTimeout(this.timer);
		}
		this.timer = setTimeout(() => {
			this.timer = undefined;
			void this.poll(generation);
		}, delayMs);
	}

	private isStaleGeneration(generation: number): boolean {
		return !this.polling || generation !== this.pollGeneration;
	}

	private evictGapForCapacity(incomingIsReplay: boolean): boolean {
		if (this.pendingGaps.length < MAX_PENDING_GAP_RANGES) return true;
		const replayIndex = this.pendingGaps.findIndex((gap) => gap.channel !== undefined);
		if (replayIndex !== -1) {
			this.pendingGaps.splice(replayIndex, 1);
			return true;
		}
		if (incomingIsReplay) {
			return false;
		}
		this.pendingGaps.shift();
		return true;
	}

	private recordPendingGap(
		fromId: number,
		toId: number,
		expiresAt: number,
		channel?: string,
		minCreatedAt?: number,
	): void {
		const existing = this.pendingGaps.find(
			(gap) => gap.fromId === fromId && gap.toId === toId && gap.channel === channel,
		);
		if (existing) {
			existing.expiresAt = Math.max(existing.expiresAt, expiresAt);
			if (minCreatedAt !== undefined && existing.minCreatedAt !== undefined) {
				existing.minCreatedAt = Math.min(existing.minCreatedAt, minCreatedAt);
			}
			return;
		}

		if (!this.evictGapForCapacity(channel !== undefined)) {
			return;
		}
		this.pendingGaps.push({ fromId, toId, expiresAt, channel, minCreatedAt });
	}

	private recordReplayGapRange(
		fromId: number,
		toId: number,
		expiresAt: number,
		channel: string,
		minCreatedAt: number,
		now: number,
	): void {
		const blocked: number[] = [];
		for (const [id, idExpiresAt] of this.recentlyDeliveredGapIds) {
			if (idExpiresAt > now && id >= fromId && id <= toId) {
				blocked.push(id);
			}
		}
		if (blocked.length === 0) {
			this.recordPendingGap(fromId, toId, expiresAt, channel, minCreatedAt);
			return;
		}
		blocked.sort((a, b) => a - b);
		let start = fromId;
		for (const id of blocked) {
			if (id > start) {
				this.recordPendingGap(start, id - 1, expiresAt, channel, minCreatedAt);
			}
			start = id + 1;
		}
		if (start <= toId) {
			this.recordPendingGap(start, toId, expiresAt, channel, minCreatedAt);
		}
	}

	private recordRecentlyDeliveredId(id: number, expiresAt: number): void {
		this.recentlyDeliveredGapIds.set(id, expiresAt);
		while (this.recentlyDeliveredGapIds.size > MAX_RECENTLY_DELIVERED_GAP_IDS) {
			const oldestKey = this.recentlyDeliveredGapIds.keys().next().value;
			if (oldestKey === undefined) break;
			this.recentlyDeliveredGapIds.delete(oldestKey);
		}
	}

	private pruneRecentlyDeliveredIds(now: number): void {
		for (const [id, expiresAt] of this.recentlyDeliveredGapIds) {
			if (expiresAt <= now) {
				this.recentlyDeliveredGapIds.delete(id);
			}
		}
	}

	private removeIdFromPendingGaps(id: number, channel: string): void {
		for (let i = this.pendingGaps.length - 1; i >= 0; i -= 1) {
			const gap = this.pendingGaps[i];
			if (
				!gap ||
				(gap.channel !== undefined && gap.channel !== channel) ||
				id < gap.fromId ||
				id > gap.toId
			) {
				continue;
			}

			if (gap.fromId === gap.toId) {
				this.pendingGaps.splice(i, 1);
			} else if (id === gap.fromId) {
				gap.fromId = id + 1;
			} else if (id === gap.toId) {
				gap.toId = id - 1;
			} else {
				this.pendingGaps.splice(
					i,
					1,
					{
						fromId: gap.fromId,
						toId: id - 1,
						expiresAt: gap.expiresAt,
						channel: gap.channel,
						minCreatedAt: gap.minCreatedAt,
					},
					{
						fromId: id + 1,
						toId: gap.toId,
						expiresAt: gap.expiresAt,
						channel: gap.channel,
						minCreatedAt: gap.minCreatedAt,
					},
				);
			}
		}
		while (this.pendingGaps.length > MAX_PENDING_GAP_RANGES) {
			const replayIndex = this.pendingGaps.findIndex((gap) => gap.channel !== undefined);
			if (replayIndex !== -1) {
				this.pendingGaps.splice(replayIndex, 1);
			} else {
				this.pendingGaps.shift();
			}
		}
	}

	private pruneExpiredGaps(now: number): void {
		for (let i = this.pendingGaps.length - 1; i >= 0; i -= 1) {
			const gap = this.pendingGaps[i];
			if (gap && gap.expiresAt <= now) {
				this.pendingGaps.splice(i, 1);
			}
		}
		this.pruneRecentlyDeliveredIds(now);
	}

	/**
	 * Same contract as the like-named method in `sqlite_database_broadcaster.ts`
	 * (errors are reported to `hooks.onPollError` while the loop continues; stale
	 * generations exit without mutating state or scheduling duplicates; if
	 * `pollOnce` reports "there may be more", the next poll runs immediately
	 * instead of waiting for `pollIntervalMs`. PER-006).
	 */
	private async poll(generation: number): Promise<void> {
		if (this.isStaleGeneration(generation)) return;

		let hasMore = false;
		try {
			hasMore = await this.pollOnce(generation);
		} catch (error) {
			if (this.isStaleGeneration(generation)) return;
			this.hooks.onPollError?.(error);
		}

		if (!this.isStaleGeneration(generation)) {
			this.scheduleNextPoll(hasMore ? 0 : this.pollIntervalMs, generation);
		}
	}

	/**
	 * Fetches pending out-of-order commit gaps (within `commitLagMs`) followed by up
	 * to `pollLimit` new rows (`id > cursor`) for the subscribed channels (PER-006),
	 * delivers each row, records any skipped ID intervals, and advances `cursor`.
	 */
	private async pollOnce(generation: number): Promise<boolean> {
		if (this.isStaleGeneration(generation)) return false;

		if (this.cursor === undefined) {
			if (this.activeReplays > 0) return false;
			const [row] = await this.db.select({ maxId: max(this.table.id) }).from(this.table);
			if (this.isStaleGeneration(generation) || this.activeReplays > 0) return false;
			this.cursor = row?.maxId ?? 0;
			return false;
		}

		const channels = [...this.listenersByChannel.keys()];
		if (channels.length === 0) return false;

		let hasMore = false;
		const activeGaps = this.pendingGaps.filter(
			(gap) => gap.channel === undefined || this.listenersByChannel.has(gap.channel),
		);
		if (activeGaps.length > 0) {
			const gapPredicates = activeGaps.map((gap) => {
				const idCondition =
					gap.fromId === gap.toId
						? eq(this.table.id, gap.fromId)
						: and(gte(this.table.id, gap.fromId), lte(this.table.id, gap.toId));
				const scopedCondition =
					gap.channel !== undefined
						? and(eq(this.table.channel, gap.channel), idCondition)
						: and(inArray(this.table.channel, channels), idCondition);
				return gap.minCreatedAt !== undefined
					? and(scopedCondition, gte(this.table.createdAt, gap.minCreatedAt))
					: scopedCondition;
			});
			const gapCondition = gapPredicates.length === 1 ? gapPredicates[0] : or(...gapPredicates);
			const gapRows = await this.db
				.select({
					id: this.table.id,
					channel: this.table.channel,
					data: this.table.data,
					event: this.table.event,
				})
				.from(this.table)
				.where(gapCondition)
				.orderBy(asc(this.table.id))
				.limit(this.pollLimit);

			if (this.isStaleGeneration(generation)) return false;

			const gapNow = Date.now();
			for (const row of gapRows) {
				this.removeIdFromPendingGaps(row.id, row.channel);
				if (this.commitLagMs > 0) {
					this.recordRecentlyDeliveredId(row.id, gapNow + this.commitLagMs);
				}
				this.dispatch(row.channel, {
					id: String(row.id),
					data: row.data,
					event: row.event ?? undefined,
				});
				if (this.isStaleGeneration(generation)) return false;
			}

			if (gapRows.length === this.pollLimit) {
				hasMore = true;
			} else {
				this.pruneExpiredGaps(Date.now());
			}
		}

		const activeChannels = [...this.listenersByChannel.keys()];
		let cursor = this.cursor;
		if (activeChannels.length === 0 || cursor === undefined || this.isStaleGeneration(generation)) {
			return false;
		}

		const rows = await this.db
			.select({
				id: this.table.id,
				channel: this.table.channel,
				data: this.table.data,
				event: this.table.event,
			})
			.from(this.table)
			.where(and(gt(this.table.id, cursor), inArray(this.table.channel, activeChannels)))
			.orderBy(asc(this.table.id))
			.limit(this.pollLimit);

		if (this.isStaleGeneration(generation)) return false;

		const recordedAt = Date.now();
		for (const row of rows) {
			if (this.commitLagMs > 0) {
				if (row.id > cursor + 1) {
					this.recordPendingGap(cursor + 1, row.id - 1, recordedAt + this.commitLagMs);
				}
				this.recordRecentlyDeliveredId(row.id, recordedAt + this.commitLagMs);
			}
			cursor = row.id;
			this.cursor = cursor;
			this.dispatch(row.channel, {
				id: String(row.id),
				data: row.data,
				event: row.event ?? undefined,
			});
			if (this.isStaleGeneration(generation)) return false;
		}

		return hasMore || rows.length === this.pollLimit;
	}

	/** Calls every listener of `channel`. Exceptions inside a listener are swallowed (per the `Broadcaster` base contract). */
	private dispatch(channel: string, message: BroadcastMessage): void {
		const listeners = this.listenersByChannel.get(channel);
		if (!listeners) return;

		for (const listener of listeners) {
			try {
				listener(message);
			} catch {
				// Exceptions inside a listener must not propagate to publish or other listeners (Broadcaster base contract)
			}
		}
	}
}

/**
 * Factory that returns the default schema satisfying `MySqlBroadcastRecordTable`.
 * The table name can be changed via the `tableName` argument (defaults to
 * `"broadcasts"`). Migration generation is left to the app via drizzle-kit
 * (this factory only provides the schema definition).
 */
export const mysqlBroadcastsTable = (tableName = "broadcasts") =>
	mysqlTable(
		tableName,
		{
			id: bigint("id", { mode: "number" }).autoincrement().primaryKey(),
			channel: varchar("channel", { length: 255 }).notNull(),
			data: longtext("data").notNull(),
			event: varchar("event", { length: 255 }),
			createdAt: bigint("created_at", { mode: "number" }).notNull(),
		},
		(t) => [
			/** Index for `publish`'s GC (deleting old `created_at` rows). */
			index(`${tableName}_created_at_idx`).on(t.createdAt),
			/** Composite index for the polling SELECT (`id > cursor AND channel IN (...)`). */
			index(`${tableName}_channel_id_idx`).on(t.channel, t.id),
		],
	) satisfies MySqlBroadcastRecordTable;
