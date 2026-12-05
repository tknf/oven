/**
 * A `SessionStorage` implementation for development and testing. Simply keeps
 * sessions in an in-process `Map` keyed by session id, with no persistence (the same
 * role as `in_memory_key_value_store.ts`).
 *
 * **Decision to not support TTL**: unlike `KeyValueSessionStorage`, this class does not
 * implement TTL or sliding refresh. This is a deliberate choice not to add
 * functionality beyond this class's role as "the simplest reference implementation for
 * development and testing" (verifying expiry logic belongs to `KeyValueSessionStorage`'s
 * tests). If you need to test expiry behavior, use `KeyValueSessionStorage` combined
 * with `InMemoryKeyValueStore`.
 */
import type { SessionData } from "./session.js";
import { Session } from "./session.js";
import { generateSessionId } from "./session_storage.js";
import { SessionStorage } from "./session_storage.js";

export class InMemorySessionStorage extends SessionStorage {
	private readonly store = new Map<string, SessionData>();

	async get(cookieHeader: string | null): Promise<Session> {
		const id = this.readSessionCookie(cookieHeader);
		if (!id) return new Session("");

		const data = this.store.get(id);
		return data ? new Session(id, data) : new Session("");
	}

	/**
	 * Persists session changes. Refuses to recreate an existing session whose entry
	 * was already removed via `destroy()`, returning a deletion cookie instead.
	 */
	async commit(session: Session): Promise<string> {
		if (session.isDestroyed) return this.buildDestroyCookie();

		const oldId = session.id;
		const isNewOrRegenerated = session.needsRegeneration || !oldId;
		if (!isNewOrRegenerated && !this.store.has(oldId)) {
			session.markDestroyed();
			return this.buildDestroyCookie();
		}

		const id = isNewOrRegenerated ? generateSessionId() : oldId;

		if (session.needsRegeneration && oldId) this.store.delete(oldId);
		this.store.set(id, session.data);
		session.acknowledgeRegeneration();

		return this.buildCommitCookie(id);
	}

	async destroy(session: Session): Promise<string> {
		if (session.id) this.store.delete(session.id);
		session.markDestroyed();

		return this.buildDestroyCookie();
	}
}
