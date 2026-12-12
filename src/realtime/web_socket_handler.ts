/**
 * The WebSocket upgrade mechanism itself (`upgradeWebSocket` from
 * `@hono/cloudflare-workers`, `@hono/node-ws`, etc.) differs per runtime, and
 * per the principle "do not abstract the execution platform itself for a
 * specific platform," oven does not reimplement it. What is abstracted is the
 * more general concept above it, namely "how per-connection event hooks are
 * wired up."
 *
 * `UpgradeWebSocket`'s type definition (`hono/ws`) fixes the `createEvents`
 * callback's argument to a plain `Context` (the default `Env`), and it does not
 * propagate to the caller's `Env` type parameter. This is a constraint of
 * Hono's own type design, so the boundary is absorbed by casting to
 * `Context<E>` exactly once inside `middleware` (so the hook bodies themselves
 * can receive `Context<E>` as-is).
 */
import type { Context, Env, MiddlewareHandler } from "hono";
import type { UpgradeWebSocket, WSContext, WSEvents, WSMessageReceive } from "hono/ws";
import { reportSecurityWarning } from "../security/security_warning.js";

/**
 * Which `Origin` header values may open a WebSocket. `"same-origin"` accepts only
 * the request URL's own origin; an array lists exact origins (such as
 * `"https://app.example.com"`); a function decides per request.
 */
export type WebSocketOriginPolicy<E extends Env = Env> =
	| "same-origin"
	| readonly string[]
	| ((origin: string, c: Context<E>) => boolean);

/** Options for `WebSocketHandler#middleware`. */
export type WebSocketMiddlewareOptions<E extends Env = Env> = {
	/**
	 * Rejects an upgrade request whose `Origin` header is not allowed with
	 * `403 Forbidden`, which prevents Cross-Site WebSocket Hijacking (a page on
	 * another origin, including a sibling subdomain, opening a socket with the
	 * user's cookies). A request without `Origin` (a non-browser client) is not
	 * affected. Behind a proxy that rewrites the request URL, list the public
	 * origins instead of `"same-origin"`. Omitting the option is deprecated: no
	 * check runs, a one-time `console.warn` is logged, and a future major release
	 * will default to `"same-origin"`.
	 */
	allowedOrigins?: WebSocketOriginPolicy<E>;
};

/** Class names already warned about an unset `allowedOrigins`. */
const warnedHandlers = new Set<string>();

const isAllowedOrigin = <E extends Env>(
	policy: WebSocketOriginPolicy<E>,
	origin: string,
	c: Context<E>,
): boolean => {
	if (policy === "same-origin") return origin === new URL(c.req.url).origin;
	if (typeof policy === "function") return policy(origin, c);
	return policy.includes(origin);
};

export abstract class WebSocketHandler<E extends Env = Env> {
	/**
	 * Hook called when the connection is established. No-op by default;
	 * subclasses override only the ones they need. Wiring happens from the base
	 * class's `middleware` (an arrow function field, not the constructor), but
	 * the hook itself must be written as a prototype method since it is meant to
	 * be overridden.
	 */
	protected onOpen(_c: Context<E>, _evt: Event, _ws: WSContext): void | Promise<void> {}

	/** Hook called when a message is received. No-op by default. */
	protected onMessage(
		_c: Context<E>,
		_evt: MessageEvent<WSMessageReceive>,
		_ws: WSContext,
	): void | Promise<void> {}

	/** Hook called on disconnect. No-op by default. */
	protected onClose(_c: Context<E>, _evt: CloseEvent, _ws: WSContext): void | Promise<void> {}

	/** Hook called on error. No-op by default. */
	protected onError(_c: Context<E>, _evt: Event, _ws: WSContext): void | Promise<void> {}

	/**
	 * Takes the runtime's `upgradeWebSocket` (injected from
	 * `@hono/cloudflare-workers`, `@hono/node-ws`, etc.) and returns a Hono
	 * middleware wired up to each hook.
	 *
	 * ```ts
	 * app.get("/ws", handler.middleware(upgradeWebSocket, { allowedOrigins: "same-origin" }));
	 * ```
	 *
	 * `c` is passed as the first argument to each hook so that hooks can access
	 * the session/DI at upgrade time (values registered via `ContextAccessor`,
	 * etc.). Like `register`/`use`, this is passed by reference and called from
	 * the caller (inside the `upgradeWebSocket` implementation) detached from
	 * `this`, so it is kept as an arrow function class field to preserve `this` binding.
	 */
	readonly middleware = <T, U, WSE extends WSEvents<T>>(
		upgradeWebSocket: UpgradeWebSocket<T, U, WSE>,
		options: WebSocketMiddlewareOptions<E> = {},
	): MiddlewareHandler<E> => {
		const upgrade: MiddlewareHandler<E> = upgradeWebSocket((c) => {
			const context = c as Context<E>;
			return {
				onOpen: (evt, ws) => this.onOpen(context, evt, ws),
				onMessage: (evt, ws) => this.onMessage(context, evt, ws),
				onClose: (evt, ws) => this.onClose(context, evt, ws),
				onError: (evt, ws) => this.onError(context, evt, ws),
			} as WSE;
		});
		const { allowedOrigins } = options;
		if (allowedOrigins === undefined) {
			const name = this.constructor.name;
			if (
				reportSecurityWarning(
					"websocket-origins-missing",
					`${name}: middleware() has no allowedOrigins option, so any site can open this WebSocket with the user's cookies. Pass allowedOrigins (for example "same-origin"). A future major release will default to "same-origin".`,
					warnedHandlers.has(name),
				)
			) {
				warnedHandlers.add(name);
			}
			return upgrade;
		}
		return async (c, next) => {
			const origin = c.req.header("Origin");
			if (origin !== undefined && !isAllowedOrigin(allowedOrigins, origin, c)) {
				return c.text("Forbidden", 403);
			}
			return upgrade(c, next);
		};
	};
}
