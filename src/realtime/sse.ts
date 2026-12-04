/**
 * Function helper that connects `Broadcaster` channel subscriptions to
 * `hono/streaming`'s `streamSSE`, returning them as a Server-Sent Events
 * response. Converts each `BroadcastMessage` into an SSE event (`data`, and an
 * `event` field if `event` is set) and writes it sequentially through a bounded
 * per-connection queue.
 *
 * Invalid `event` names containing CR or LF characters are skipped and reported to
 * `onError` instead of crashing the stream. When queued unread messages reach
 * `maxQueueSize` (default `100`), `onError` is notified, channel subscriptions are
 * torn down, and the stream closes cleanly. On disconnection, every subscribed
 * channel and keep-alive timer is cleared via `SSEStreamingApi.onAbort`.
 */
import type { Context, Env } from "hono";
import { streamSSE } from "hono/streaming";
import type { Broadcaster, BroadcastMessage } from "./broadcaster.js";

const DEFAULT_MAX_QUEUE_SIZE = 100;

export type BroadcastSseOptions = {
	keepAliveSeconds?: number;
	/** Maximum number of buffered frames waiting to be written before disconnecting a slow consumer. Default 100. */
	maxQueueSize?: number;
	/** Called when an SSE frame fails validation, backpressure disconnects the stream, or a stream write throws. */
	onError?: (error: unknown) => void;
};

type QueuedFrame = { kind: "message"; message: BroadcastMessage } | { kind: "keepAlive" };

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

	return streamSSE(c, async (stream) => {
		const queue: QueuedFrame[] = [];
		let closed = false;
		let draining = false;
		let keepAliveTimer: ReturnType<typeof setInterval> | undefined;
		let resolveDone: (() => void) | undefined;
		const done = new Promise<void>((resolve) => {
			resolveDone = resolve;
		});
		const unsubscribes: Array<() => void> = [];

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
			resolveDone?.();
		};

		const drain = async (): Promise<void> => {
			if (draining || closed) return;
			draining = true;
			try {
				while (!closed && queue.length > 0) {
					const frame = queue.shift();
					if (!frame) continue;
					if (frame.kind === "message") {
						if (frame.message.event !== undefined && /[\r\n]/.test(frame.message.event)) {
							options?.onError?.(new Error("SSE event name must not contain CR or LF characters"));
							continue;
						}
						await stream.writeSSE({ data: frame.message.data, event: frame.message.event });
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

		for (const channel of channels) {
			if (closed) break;
			const unsubscribe = broadcaster.subscribe(channel, (message) => {
				if (closed) return;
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

		if (options?.keepAliveSeconds !== undefined) {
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
