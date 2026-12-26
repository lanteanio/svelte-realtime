import type { Readable } from 'svelte/store';

/** The per-document access record the guard resolved to. */
export interface DocAccess {
	/** May subscribe: receives the initial diff and live updates. */
	read: boolean;
	/** May emit document updates that mutate shared state. */
	write: boolean;
	/**
	 * Reserved: gates the comment-marks surface when the rich-text marks
	 * layer lands. Carried in full today; granting it changes nothing yet.
	 */
	comment: boolean;
}

/** A refused edit discarded when the client reloaded its replica. */
export interface DocRefusal {
	readonly code: string;
	readonly message: string;
	readonly params?: { readonly limit?: number; readonly actual?: number };
}

/** Shared lifecycle and `instanceof` check for mounted documents and their containers. */
export abstract class DocView {
	/** Connection status of the underlying realtime connection. */
	readonly status: string;
	/** True after a successful sync on the current connection. */
	readonly synced: boolean;
	/** True while the sync exchange is failing or the server still lacks an edit, and recovery is pending. */
	readonly degraded: boolean;
	/** The access record, or null before the first sync reply. */
	readonly access: DocAccess | null;
	/** True when the guard granted read but not write (disable inputs up front). */
	readonly readOnly: boolean;
	/**
	 * Why the most recent edit was refused, locally or by the document authority, if any.
	 * With `degraded` and not `synced`, the server cannot open the stored document. The view
	 * asks again after `resync()` or a reconnect.
	 */
	readonly lastRefusal: DocRefusal | null;
	/** Re-run the sync exchange now (also runs on every reconnect). */
	resync(): void;
	/**
	 * Release this mount. The underlying replica is shared and reference
	 * counted; the document tears down when the last mounted view destroys.
	 */
	destroy(): void;
}

/**
 * A reactive keyed container. Reads are tracked per key; writes apply to the
 * local replica synchronously (no pending state) and merge everywhere.
 * Values are plain JSON values with replace-on-write semantics.
 */
export class DocMap<V = unknown> extends DocView {
	get(key: string): V | undefined;
	has(key: string): boolean;
	readonly size: number;
	keys(): IterableIterator<string>;
	values(): IterableIterator<V>;
	entries(): IterableIterator<[string, V]>;
	toJSON(): Record<string, V>;
	/** Throws on a read-only mount. */
	set(key: string, value: V): void;
	delete(key: string): void;
	clear(): void;
}

/**
 * A reactive ordered container. Positions are stable under concurrent
 * insert/delete (each element carries a CRDT identity).
 */
export class DocList<V = unknown> extends DocView {
	at(index: number): V | undefined;
	readonly length: number;
	/** The reactive backing array - read-only by contract (iterate with {#each}). */
	toArray(): V[];
	toJSON(): V[];
	/** Throws on a read-only mount. */
	push(...items: V[]): void;
	insert(index: number, ...items: V[]): void;
	delete(index: number, length?: number): void;
}

/** A reactive collaborative text container (character-level concurrent insert). */
export class DocText extends DocView {
	toString(): string;
	/** The reactive text value (`text.value` in templates). */
	readonly value: string;
	/** Length in UTF-16 units, as `String.length`. Most emoji count as two or more. */
	readonly length: number;
	/**
	 * Insert at an offset in UTF-16 units, as `selectionStart`. An offset inside an
	 * emoji cuts it in two, and everybody reads U+FFFD in its place. Throws on a
	 * read-only mount.
	 */
	insert(index: number, content: string): void;
	/**
	 * Delete `length` UTF-16 units (default 1) from an offset. Most emoji have two or
	 * more. Deleting a part of one leaves U+FFFD for everybody. Throws on a read-only
	 * mount.
	 */
	delete(index: number, length?: number): void;
	/**
	 * Encode a `[start, end)` range as a position anchor that survives concurrent edits
	 * (the primitive a multiplayer selection binds to). Returns opaque bytes; resolve
	 * them with `resolveRange`.
	 */
	anchorRange(start: number, end: number): Uint8Array;
	/**
	 * Resolve anchor bytes from `anchorRange` to current `{ start, end }` offsets, or
	 * `null` if the blob is malformed or unresolvable. Reads the reactive value, so a
	 * call inside a `$derived` re-resolves on every edit.
	 */
	resolveRange(bytes: Uint8Array): { start: number; end: number } | null;
}

/**
 * The root view of a `live.doc` export: named containers over one document,
 * all sharing the topic's single update stream.
 */
export class DocHandle extends DocView {
	map<V = unknown>(name?: string): DocMap<V>;
	array<V = unknown>(name?: string): DocList<V>;
	text(name?: string): DocText;
	/** Batch several mutations into one transaction = one wire update. */
	transact(fn: () => void): void;
}

/**
 * Acquire (constructing on first use) the shared document for a cache key.
 * Generated client stubs call this; it is not a public API.
 * @internal
 */
export function _acquireDoc(
	cacheKey: string,
	kind: 'doc' | 'map' | 'array',
	makeChannel: (
		bindMount: (topic: string, mountId: number, limits?: { maxUpdateBytes?: number; maxFrameBytes?: number; diff?: Uint8Array | number[] }) => void,
		sendUpdate: (path: string, roomArgs: any[], bytes: number[], mountId: number, send: (...args: any[]) => void) => void,
		canSendBinaryUpdate: (length: number) => boolean,
		syncDoc: (
			stateVector: number[],
			mountId: number,
			callSync: (stateVector: number[] | null, mountId: number, part?: { token: string; part: number }, syncedAt?: number | null) => Promise<any>
		) => Promise<any>
	) => unknown,
	status?: Readable<string>
): DocHandle | DocMap | DocList;

/** Test seam: drop every cached document (destroying their channels). @internal */
export function _resetDocCache(): void;
