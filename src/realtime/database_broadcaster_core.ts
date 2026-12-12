/**
 * Declarations shared by `{SQLite,Pg,MySql}DatabaseBroadcaster`, identical in every dialect.
 * Internal: not exported from the package entry points.
 */
import type { BroadcastMessage } from "./broadcaster.js";

export const DEFAULT_POLL_INTERVAL_MS = 1000;

export const DEFAULT_RETENTION_SECONDS = 60;

export const DEFAULT_POLL_LIMIT = 1000;

export const DEFAULT_GC_INTERVAL = 100;

export const DEFAULT_COMMIT_LAG_MS = 5000;

export const DECIMAL_ID_RE = /^[0-9]+$/;

export const parseAfterId = (afterId: string): number | null => {
	if (!DECIMAL_ID_RE.test(afterId)) return null;
	const parsed = Number(afterId);
	return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
};

export type Listener = (message: BroadcastMessage) => void;
