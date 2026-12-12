import { setTimer, clearTimer } from '../shared/runtime.js';
import { LiveError } from './live-error.js';
import { emitRuntimeFailure } from './runtime-failure.js';

const replaceSnapshot = `
local old = redis.call('GET', KEYS[1])
if ARGV[1] == '' then
  if old then return 0 end
elseif old ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2])
return 1
`;

/** One non-expiring snapshot per tenant-qualified document. */
export function createRedisDocAdmissionStore(redis, { namespace } = {}) {
	if (typeof redis?.get !== 'function' || typeof redis.eval !== 'function' ||
		typeof namespace !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(namespace)) {
		throw new TypeError('Expected a Redis client with get and eval and a document namespace of 1-64 letters, digits, underscores or hyphens');
	}
	const key = topic => 'realtime:doc:' + namespace + ':' + Buffer.from(topic, 'utf16le').toString('base64url');
	return {
		key,
		async load(topic, { signal }) {
			signal.throwIfAborted();
			const value = await redis.get(key(topic));
			if (value === null) return null;
			const bytes = Buffer.from(value, 'base64');
			if (!bytes.length || bytes.toString('base64') !== value) throw new Error('Invalid stored document encoding');
			return bytes;
		},
		async compareAndSet(topic, expected, next, { signal }) {
			signal.throwIfAborted();
			const result = await redis.eval(replaceSnapshot, 1, key(topic),
				expected === null ? '' : Buffer.from(expected).toString('base64'), Buffer.from(next).toString('base64'));
			if (result !== 0 && result !== 1) throw new Error('Unexpected Redis document commit result');
			return result === 1;
		}
	};
}

// Only constrained documents enter this queue. Capture arrival order before
// the guard can yield so a dependent edit never overtakes its predecessor.
export function serializeDoc(rec, name, task) {
	let queue = rec.admissions.get(name);
	if (!queue) {
		queue = { count: 0, tail: Promise.resolve(), controller: new AbortController() };
		rec.admissions.set(name, queue);
	}
	if (queue.count >= 32) return Promise.reject(new LiveError('OVERLOADED', 'Document admission queue is full'));
	queue.count++;
	const run = queue.tail.then(() => {
		if (queue.controller.signal.aborted) throw new LiveError('UNAVAILABLE', 'Document was released');
		const deadline = new AbortController();
		const signal = AbortSignal.any([queue.controller.signal, deadline.signal]);
		const timer = setTimer(() => deadline.abort(), 10000);
		const interrupted = new Promise((_, reject) => {
			signal.addEventListener('abort', () => reject(new LiveError('UNAVAILABLE', 'Document admission interrupted')), { once: true });
		});
		return Promise.race([Promise.resolve().then(() => task(signal)), interrupted]).finally(() => clearTimer(timer));
	});
	const settle = () => {
		if (--queue.count === 0 && rec.admissions.get(name) === queue) rec.admissions.delete(name);
	};
	queue.tail = run.then(settle, settle);
	return run;
}

export function cancelDocAdmissions(rec, name) {
	rec.refreshQueued?.delete(name);
	const queue = rec.admissions?.get(name);
	if (!queue) return;
	rec.admissions.delete(name);
	queue.controller.abort();
}

export function reportDocFailure(config, error, topic, op) {
	emitRuntimeFailure({
		component: 'server.crdt', event: 'doc.admission.failed', severity: 'error',
		message: 'A document admission hook failed. Check the document policy and storage hooks.',
		attributes: { op }
	}, { error, topic });
	if (config.onError) {
		try { Promise.resolve(config.onError(error, { topic, op })).catch(() => {}); } catch {}
	}
}

// The authority's bounded decoder and retained-state checks must run before
// handing any update to Yjs. A disposable authority isolates failed edits.
async function preview(rec, config, topic, base, update, ctx) {
	const scratch = rec.createAuthority(rec.limits);
	try {
		await scratch.acquire(topic);
		if (base != null) {
			if (base.length > rec.limits.maxDocumentBytes) throw rec.refusal('DOCUMENT_TOO_LARGE', rec.limits.maxDocumentBytes, base.length);
			const loaded = scratch.admitUpdate(topic, base, { source: 'cluster' });
			if (!loaded.ok) throw rec.refusal(loaded.code, loaded.limit, loaded.actual);
		}
		if (update) {
			const edit = scratch.admitUpdate(topic, update, { source: 'client' });
			if (!edit.ok) throw rec.refusal(edit.code, edit.limit, edit.actual);
			if (!edit.applied) return null;
		}
		const snapshot = scratch.diff(topic, null);
		const Y = await import('yjs');
		const doc = new Y.Doc({ gc: rec.limits.gc ?? true });
		try {
			// Nested binary values may alias the decoder input. Keep the
			// immutable commit bytes separate even if a callback retains a view.
			Y.applyUpdate(doc, config.validate ? new Uint8Array(snapshot) : snapshot);
			if (doc.store.pendingStructs || doc.store.pendingDs) {
				throw new LiveError('UNAVAILABLE', 'Document update is missing earlier edits');
			}
			if (config.validate) {
				const result = config.validate(ctx, doc, { topic, source: update ? 'client' : 'load' });
				if (typeof result?.then === 'function') {
					Promise.resolve(result).catch(() => {});
					throw new TypeError('Document validation must be synchronous');
				}
				if (result !== true && result !== undefined) throw new LiveError('VALIDATION', 'Document update rejected');
			}
			return snapshot;
		} finally { doc.destroy(); }
	} finally { scratch.destroy(); }
}

export async function validateLoadedDoc(rec, config, name, bytes) {
	if (bytes != null && bytes.length) await preview(rec, config, name, bytes, null, null);
	return bytes;
}

// Canonical snapshots contain only edits already authorized by the submitting
// worker. Relays are invalidation hints. Never authorize a peer's raw bytes
// here or run the viewer's policy against an already committed edit.
export async function readCanonical(rec, config, name, signal) {
	let bytes;
	try {
		bytes = await config.admissionStore.load(name, { signal });
		if (bytes !== null && !(bytes instanceof Uint8Array)) throw new TypeError('Expected a canonical document snapshot or null');
	} catch (error) {
		reportDocFailure(config, error, name, 'load');
		throw new LiveError('UNAVAILABLE', 'Document admission store could not be read');
	}
	if (bytes && bytes.length > rec.limits.maxDocumentBytes) {
		throw rec.refusal('DOCUMENT_TOO_LARGE', rec.limits.maxDocumentBytes, bytes.length);
	}
	return bytes;
}

export async function stageDocWrite(rec, config, name, bytes, ctx, signal, assertCurrent, merge) {
	const store = config.admissionStore;
	for (let attempt = 0; attempt < 4; attempt++) {
		if (rec.committing.has(name)) throw new LiveError('UNAVAILABLE', 'Document commit is still pending');
		const base = store ? await readCanonical(rec, config, name, signal) : rec.authority.diff(name, null);
		assertCurrent();
		if (store && base) merge(base);
		const snapshot = await preview(rec, config, name, base, bytes, ctx);
		assertCurrent();
		if (!snapshot) return false;
		if (!store) return true;
		// The store is the sole commit point. A conflict retries the entire
		// decision on a fresh snapshot, never just the write.
		rec.committing.add(name);
		try {
			const committed = await store.compareAndSet(name, base, snapshot, { signal });
			if (committed === false) continue;
			if (committed !== true) throw new TypeError('Document compareAndSet must return a boolean');
		} catch (error) {
			reportDocFailure(config, error, name, 'store');
			throw new LiveError('UNAVAILABLE', 'Document commit could not be confirmed');
		} finally { rec.committing.delete(name); }
		if (!signal.aborted && rec.authority.has(name)) merge(snapshot);
		return true;
	}
	throw new LiveError('UNAVAILABLE', 'Concurrent document updates prevented admission');
}
