import { createHash } from 'node:crypto';
import { nextRevision } from './doc-admission.js';

/** @param {string} text */
const script = text => ({ text, sha: createHash('sha1').update(text).digest('hex') });

// One hash holds a whole document, so every command stays on one key and one
// cluster slot. `r` is the current revision and `n` the number of commits.
// Field `i` holds commit i as its revision, a space and the Base64 update.
// `base` is a full snapshot of commits 1 to `b`, taken at revision `br`, and
// `l` is the size of the updates after it.
const COMMIT = script(`
local r = redis.call('HGET', KEYS[1], 'r') or ''
-- The client resent a commit whose reply was lost.
if r == ARGV[2] then return { 0, 0, 0 } end
if r ~= ARGV[1] then return 0 end
local n = redis.call('HINCRBY', KEYS[1], 'n', 1)
redis.call('HSET', KEYS[1], 'r', ARGV[2], n, ARGV[2] .. ' ' .. ARGV[3])
return {
  redis.call('HINCRBY', KEYS[1], 'l', #ARGV[3]),
  n - tonumber(redis.call('HGET', KEYS[1], 'b') or '0'),
  redis.call('HSTRLEN', KEYS[1], 'base')
}
`);

const COMPACT = script(`
if redis.call('HGET', KEYS[1], 'r') ~= ARGV[1] then return 0 end
local n = tonumber(redis.call('HGET', KEYS[1], 'n'))
for i = tonumber(redis.call('HGET', KEYS[1], 'b') or '0') + 1, n do redis.call('HDEL', KEYS[1], i) end
redis.call('HSET', KEYS[1], 'base', ARGV[2], 'b', n, 'br', ARGV[1], 'l', 0)
return 1
`);

// Updates are returned newest first. The second value is 1 when they hold the
// whole document and 0 when they only follow the revision the caller has.
const LOAD = script(`
local r = redis.call('HGET', KEYS[1], 'r')
if not r then return false end
if r == ARGV[1] then return { r, 0, {} } end
local b = tonumber(redis.call('HGET', KEYS[1], 'b') or '0')
local updates = {}
for i = tonumber(redis.call('HGET', KEYS[1], 'n')), b + 1, -1 do
  local entry = redis.call('HGET', KEYS[1], i)
  local space = string.find(entry, ' ', 1, true)
  if string.sub(entry, 1, space - 1) == ARGV[1] then return { r, 0, updates } end
  updates[#updates + 1] = string.sub(entry, space + 1)
end
if b > 0 then
  if redis.call('HGET', KEYS[1], 'br') == ARGV[1] then return { r, 0, updates } end
  updates[#updates + 1] = redis.call('HGET', KEYS[1], 'base')
end
return { r, 1, updates }
`);

// A snapshot replaces the updates once they outweigh it, so storage stays
// within twice the document and an edit costs its own size on average.
const MIN_COMPACT_BYTES = 16384;
const MAX_UPDATES = 512;

/** @param {Uint8Array} bytes */
const encode = bytes => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');

/** @param {unknown} value */
function decode(value) {
	const bytes = Buffer.from(/** @type {string} */ (value), 'base64');
	if (!bytes.length || bytes.toString('base64') !== value) throw new Error('Invalid stored document encoding');
	return bytes;
}

/**
 * Atomic document storage in Redis. Documents never expire.
 * @param {any} redis an ioredis client, or the client object the extensions package creates
 * @param {{ namespace?: string }} [options]
 */
export function createRedisDocAdmissionStore(redis, { namespace } = {}) {
	const client = typeof redis?.eval === 'function' ? redis : redis?.redis;
	if (typeof client?.eval !== 'function' || typeof namespace !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(namespace)) {
		throw new TypeError('Expected a Redis client with eval and a document namespace of 1-64 letters, digits, underscores or hyphens');
	}
	const prefixed = client !== redis && typeof redis.key === 'function' ? (/** @type {string} */ name) => redis.key(name) : (/** @type {string} */ name) => name;
	/** @param {string} topic */
	const key = topic => prefixed('realtime:doc:' + namespace + ':' + Buffer.from(topic, 'utf16le').toString('base64url'));

	/** @param {{ text: string, sha: string }} source @param {string} topic @param {...string} args */
	async function run(source, topic, ...args) {
		if (typeof client.evalsha === 'function') {
			try { return await client.evalsha(source.sha, 1, key(topic), ...args); }
			catch (error) {
				// A refused script has run nothing, so sending its text is safe.
				if (!/^NOSCRIPT/.test(/** @type {any} */ (error)?.message)) throw error;
			}
		}
		return client.eval(source.text, 1, key(topic), ...args);
	}

	return {
		key,
		/** @param {string} topic @param {{ since?: string | null, signal?: AbortSignal }} [info] */
		async load(topic, { since = null, signal } = {}) {
			signal?.throwIfAborted();
			const state = await run(LOAD, topic, since ?? '');
			if (state === null) return null;
			return { revision: state[0], complete: Number(state[1]) === 1, updates: state[2].reverse().map(decode) };
		},
		/** @param {string} topic @param {{ expected: string | null, revision: string, update: Uint8Array, snapshot(): Uint8Array }} change @param {{ signal?: AbortSignal }} [info] */
		async commit(topic, { expected, revision, update, snapshot }, { signal } = {}) {
			signal?.throwIfAborted();
			const result = await run(COMMIT, topic, expected ?? '', revision, encode(update));
			if (result === 0) return false;
			if (!Array.isArray(result)) throw new Error('Unexpected Redis document commit result');
			const [pending, count, base] = result.map(Number);
			if (pending > Math.max(MIN_COMPACT_BYTES, base) || count >= MAX_UPDATES) {
				// The commit stands whether or not this succeeds. The next one tries again.
				try { await run(COMPACT, topic, revision, encode(snapshot())); } catch { /* the updates remain */ }
			}
			return true;
		},
		/** @param {string} topic @param {Uint8Array} snapshot */
		async seed(topic, snapshot) {
			if (typeof topic !== 'string' || !(snapshot instanceof Uint8Array) || snapshot.length === 0) {
				throw new TypeError('Expected a document topic and its full snapshot as a Uint8Array');
			}
			return (await run(COMMIT, topic, '', nextRevision(null), encode(snapshot))) !== 0;
		}
	};
}
