/**
 * Function helper that connects `Broadcaster` channel subscriptions to
 * `hono/streaming`'s `streamSSE`, returning them as a Server-Sent Events
 * response. Converts each `BroadcastMessage` into an SSE event (`data`, plus
 * optional `event` and `id` fields) and writes it sequentially through a
 * bounded per-connection queue.
 *
 * When a reconnecting client sends a `Last-Event-ID` header (or
 * `options.lastEventId` is supplied) and the injected `Broadcaster` implements
 * `replay()`, subscriptions are established first to buffer concurrent live
 * events, missed events are replayed in order while deduplicating overlaps by
 * channel and ID, and live streaming resumes cleanly.
 *
 * Invalid `event` or `id` values containing CR, LF, or NUL characters are skipped
 * and reported to `onError` instead of crashing the stream. When queued unread
 * messages reach `maxQueueSize` (default `100`), `onError` is notified, channel
 * subscriptions are torn down, and the stream closes cleanly. On disconnection,
 * every subscribed channel and keep-alive timer is cleared via
 * `SSEStreamingApi.onAbort`.
 */
import type { Context, Env } from "hono";
import { streamSSE } from "hono/streaming";
import type { Broadcaster, BroadcastMessage } from "./broadcaster.js";

const DEFAULT_MAX_QUEUE_SIZE = 100;
const DECIMAL_ID_RE = /^[0-9]+$/;

export type BroadcastSseOptions = {
	keepAliveSeconds?: number;
	/** Maximum number of buffered frames waiting to be written before disconnecting a slow consumer. Default 100. */
	maxQueueSize?: number;
	/** Called when an SSE frame fails validation, backpressure disconnects the stream, replay fails, or a stream write throws. */
	onError?: (error: unknown) => void;
	/**
	 * Overrides the `Last-Event-ID` header used for reconnect replay. When
	 * omitted, `broadcastSse` reads `c.req.header("Last-Event-ID")`. Pass `null`
	 * to disable replay even when the request includes `Last-Event-ID`.
	 */
	lastEventId?: string | null;
};

type QueuedFrame = { kind: "message"; message: BroadcastMessage } | { kind: "keepAlive" };
type BufferedLiveMessage = { channel: string; message: BroadcastMessage };

export const broadcastSse = <E extends Env>(
	c: Context<E>,
	broadcaster: Broadcaster,
	channels: string[],
	options?: BroadcastSseOptions,
): Response => {
	const maxQueueSize = options?.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE;
	if (!Number.isInteger(maxQueueSize) || maxQueueSize < 1) {
		throw new RangeError("maxQueueSize must be a positive integer");
	}

	const rawLastEventId =
		options?.lastEventId !== undefined ? options.lastEventId : c.req.header("Last-Event-ID");
	const trimmedLastEventId = typeof rawLastEventId === "string" ? rawLastEventId.trim() : "";
	const lastEventId = trimmedLastEventId.length > 0 ? trimmedLastEventId : undefined;
	const replayFn =
		typeof broadcaster.replay === "function" ? broadcaster.replay.bind(broadcaster) : undefined;
	const uniqueChannels = [...new Set(channels)];

	return streamSSE(c, async (stream) => {
		const queue: QueuedFrame[] = [];
		const liveBuffer: BufferedLiveMessage[] = [];
		const replayedIdsByChannel = new Map<string, Set<string>>();
		const maxReplayedDecimalIdByChannel = new Map<string, bigint>();
		let replaying = lastEventId !== undefined && replayFn !== undefined;
		let closed = false;
		let draining = false;
		let keepAliveTimer: ReturnType<typeof setInterval> | undefined;
		let resolveDone: (() => void) | undefined;
		const done = new Promise<void>((resolve) => {
			resolveDone = resolve;
		});
		const unsubscribes: Array<() => void> = [];

		const recordReplayedId = (channel: string, id: string | undefined): void => {
			if (id === undefined || id.length === 0) return;
			let ids = replayedIdsByChannel.get(channel);
			if (!ids) {
				ids = new Set();
				replayedIdsByChannel.set(channel, ids);
			}
			ids.add(id);
			if (DECIMAL_ID_RE.test(id)) {
				const parsed = BigInt(id);
				const prev = maxReplayedDecimalIdByChannel.get(channel);
				if (prev === undefined || parsed > prev) {
					maxReplayedDecimalIdByChannel.set(channel, parsed);
				}
			}
		};

		const consumeDuplicateLiveId = (channel: string, id: string | undefined): boolean => {
			if (id === undefined || id.length === 0) return false;
			const ids = replayedIdsByChannel.get(channel);
			if (ids?.has(id)) {
				ids.delete(id);
				if (ids.size === 0) {
					replayedIdsByChannel.delete(channel);
				}
				return true;
			}
			if (DECIMAL_ID_RE.test(id)) {
				const maxReplayed = maxReplayedDecimalIdByChannel.get(channel);
				if (maxReplayed !== undefined && BigInt(id) > maxReplayed) {
					replayedIdsByChannel.delete(channel);
					maxReplayedDecimalIdByChannel.delete(channel);
				}
			}
			return false;
		};

		const cleanup = (): void => {
			if (closed) return;
			closed = true;
			if (keepAliveTimer !== undefined) {
				clearInterval(keepAliveTimer);
				keepAliveTimer = undefined;
			}
			for (const unsubscribe of unsubscribes) unsubscribe();
			unsubscribes.length = 0;
			queue.length = 0;
			liveBuffer.length = 0;
			replayedIdsByChannel.clear();
			maxReplayedDecimalIdByChannel.clear();
			resolveDone?.();
			stream.abort();
		};

		const hasInvalidSseHeaderChar = (value: string): boolean =>
			value.includes("\r") || value.includes("\n") || value.includes("\0");

		const writeMessage = async (message: BroadcastMessage): Promise<void> => {
			if (message.event !== undefined && hasInvalidSseHeaderChar(message.event)) {
				options?.onError?.(new Error("SSE event name must not contain CR, LF, or NUL characters"));
				return;
			}
			if (message.id !== undefined && hasInvalidSseHeaderChar(message.id)) {
				options?.onError?.(new Error("SSE event id must not contain CR, LF, or NUL characters"));
				return;
			}
			/**
			 * Hono 5 writes `id: ` for an empty id, which resets the client's Last-Event-ID.
			 * Omit it so every supported Hono version emits the same frame.
			 */
			await stream.writeSSE({
				data: message.data,
				event: message.event,
				id: message.id === "" ? undefined : message.id,
			});
		};

		const drain = async (): Promise<void> => {
			if (draining || closed) return;
			draining = true;
			try {
				while (!closed && queue.length > 0) {
					const frame = queue.shift();
					if (!frame) continue;
					if (frame.kind === "message") {
						await writeMessage(frame.message);
					} else {
						await stream.write(": keep-alive\n\n");
					}
				}
			} catch (error) {
				if (!closed) {
					options?.onError?.(error);
					cleanup();
				}
			} finally {
				draining = false;
			}
		};

		stream.onAbort(cleanup);

		for (const channel of uniqueChannels) {
			if (closed) break;
			const unsubscribe = broadcaster.subscribe(channel, (message) => {
				if (closed) return;
				if (replaying) {
					if (liveBuffer.length >= maxQueueSize) {
						options?.onError?.(
							new Error(`SSE queue overflow: exceeded maxQueueSize (${maxQueueSize})`),
						);
						cleanup();
						return;
					}
					liveBuffer.push({ channel, message });
					return;
				}
				if (consumeDuplicateLiveId(channel, message.id)) {
					return;
				}
				if (queue.length >= maxQueueSize) {
					options?.onError?.(
						new Error(`SSE queue overflow: exceeded maxQueueSize (${maxQueueSize})`),
					);
					cleanup();
					return;
				}
				queue.push({ kind: "message", message });
				void drain();
			});
			unsubscribes.push(unsubscribe);
		}

		if (closed) {
			cleanup();
			return;
		}

		if (replaying && lastEventId !== undefined && replayFn !== undefined) {
			try {
				const perChannel = await Promise.all(
					uniqueChannels.map((channel) => replayFn(channel, lastEventId)),
				);
				if (closed) {
					cleanup();
					return;
				}

				const replayedEntries = perChannel.flatMap((messages, index) => {
					const channel = uniqueChannels[index] ?? "";
					return messages.map((message) => ({ channel, message }));
				});
				if (
					uniqueChannels.length > 1 &&
					replayedEntries.every(
						(entry) => entry.message.id !== undefined && DECIMAL_ID_RE.test(entry.message.id),
					)
				) {
					replayedEntries.sort((a, b) => {
						const aId = BigInt(a.message.id ?? "0");
						const bId = BigInt(b.message.id ?? "0");
						return aId < bId ? -1 : aId > bId ? 1 : 0;
					});
				}

				for (const entry of replayedEntries) {
					if (closed) break;
					recordReplayedId(entry.channel, entry.message.id);
					await writeMessage(entry.message);
				}
				if (closed) {
					cleanup();
					return;
				}

				replaying = false;
				for (const entry of liveBuffer) {
					if (closed) break;
					if (consumeDuplicateLiveId(entry.channel, entry.message.id)) {
						continue;
					}
					if (queue.length >= maxQueueSize) {
						options?.onError?.(
							new Error(`SSE queue overflow: exceeded maxQueueSize (${maxQueueSize})`),
						);
						cleanup();
						return;
					}
					queue.push({ kind: "message", message: entry.message });
				}
				liveBuffer.length = 0;
				void drain();
			} catch (error) {
				if (!closed) {
					options?.onError?.(error);
					cleanup();
				}
				return;
			}
		}

		if (options?.keepAliveSeconds !== undefined && !closed) {
			keepAliveTimer = setInterval(() => {
				if (!closed && !draining && queue.length === 0) {
					queue.push({ kind: "keepAlive" });
					void drain();
				}
			}, options.keepAliveSeconds * 1000);
		}

		await done;
	});
};
