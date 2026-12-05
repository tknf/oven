/**
 * `Storage` implementation backed by the local filesystem, for development
 * use only (use `S3Storage` or similar for production blob storage). Depends
 * on `node:fs`/`node:path`, so it lives under `src/node` and is not
 * referenced by the core (`src/index.ts`). Since the filesystem has no
 * concept of contentType metadata, it is stored in a `<key>.oven-meta.json`
 * sidecar file and read back in `get`.
 */
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { Storage, type StorageObject } from "../storage/storage.js";

/** Reserved sidecar suffix for storing contentType alongside an object file. */
const META_SUFFIX = ".oven-meta.json";

/** Shape of the metadata stored in the sidecar file. */
type Meta = { contentType: string | null };

/** `Storage` implementation that persists objects as files under a root directory on the local filesystem. */
export class FileStorage extends Storage {
	private readonly root: string;

	constructor(root: string) {
		super();
		this.root = resolve(root);
	}

	async put(
		key: string,
		data: Blob | ReadableStream | ArrayBuffer,
		contentType: string,
	): Promise<void> {
		const path = this.resolveKeyPath(key);
		await this.assertRealPathWithinRoot(path);
		await mkdir(dirname(path), { recursive: true });

		if (data instanceof ReadableStream) {
			await pipeline(Readable.fromWeb(data), createWriteStream(path));
		} else if (data instanceof Blob) {
			await writeFile(path, Buffer.from(await data.arrayBuffer()));
		} else {
			await writeFile(path, Buffer.from(data));
		}

		await writeFile(this.metaPath(path), JSON.stringify({ contentType } satisfies Meta));
	}

	async get(key: string): Promise<StorageObject | null> {
		const path = this.resolveKeyPath(key);
		await this.assertRealPathWithinRoot(path);
		if (!existsSync(path)) return null;

		let stats: Awaited<ReturnType<typeof stat>>;
		try {
			stats = await stat(path);
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT") {
				return null;
			}
			throw error;
		}
		if (!stats.isFile()) return null;

		const lastModifiedMs = Math.trunc(stats.mtimeMs);
		const etag = `W/"${stats.size.toString(16)}-${lastModifiedMs.toString(16)}"`;
		const contentType = await this.readContentType(path);
		const body = Readable.toWeb(createReadStream(path)) as ReadableStream;
		return { body, contentType, size: stats.size, etag, lastModifiedMs };
	}

	async delete(key: string): Promise<void> {
		const path = this.resolveKeyPath(key);
		await this.assertRealPathWithinRoot(path);
		await rm(path, { force: true });
		await rm(this.metaPath(path), { force: true });
	}

	/** Reads back the contentType from the sidecar file. Returns `null` if missing or malformed. */
	private async readContentType(path: string): Promise<string | null> {
		const metaPath = this.metaPath(path);
		if (!existsSync(metaPath)) return null;

		try {
			const raw = await readFile(metaPath, "utf-8");
			const parsed: unknown = JSON.parse(raw);
			if (
				typeof parsed === "object" &&
				parsed !== null &&
				"contentType" in parsed &&
				(typeof parsed.contentType === "string" || parsed.contentType === null)
			) {
				return parsed.contentType;
			}
			return null;
		} catch {
			return null;
		}
	}

	private metaPath(path: string): string {
		return `${path}${META_SUFFIX}`;
	}

	/** Resolves a key to an absolute path under root. Throws for escapes or reserved metadata suffixes. */
	private resolveKeyPath(key: string): string {
		const resolved = resolve(join(this.root, key));
		if (resolved !== this.root && !resolved.startsWith(this.root + sep)) {
			throw new Error(`FileStorage: key "${key}" points outside the root directory`);
		}
		if (resolved.endsWith(META_SUFFIX)) {
			throw new Error(`FileStorage: key "${key}" cannot end with reserved suffix "${META_SUFFIX}"`);
		}
		return resolved;
	}

	/**
	 * `resolveKeyPath` only performs lexical path resolution, so an existing
	 * symlink under root (e.g. `root/foo -> /etc`) could be used to actually
	 * read or write outside root. Here, `path` or its deepest existing ancestor
	 * is resolved with `realpath` and verified to be under root's real path
	 * (a minimal safeguard specific to `FileStorage`'s dev-server use case).
	 */
	private async assertRealPathWithinRoot(path: string): Promise<void> {
		const target = FileStorage.nearestExistingAncestor(path);
		const [realTarget, realRoot] = await Promise.all([realpath(target), realpath(this.root)]);

		if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
			throw new Error(
				`FileStorage: the parent directory of key "${path}" points outside the root directory via a symlink`,
			);
		}
	}

	/** Walks up from `path` toward its ancestors and returns the first directory that exists. */
	private static nearestExistingAncestor(path: string): string {
		let current = path;
		while (!existsSync(current)) {
			const parent = dirname(current);
			if (parent === current) return current;
			current = parent;
		}
		return current;
	}
}
