// piiRedact: uniform PII / sensitive-field redaction on a stream's wire egress.
// Covers the pure redactor (createPiiRedactor) plus the live-publish,
// redact-before-buffer, initial-load, fail-closed, and registry-cleanup paths.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createPiiRedactor, SENSITIVE_KEY_RE } from '../src/server/pii-redact.js';
import { live, __register, handleRpc, close, publish, setBus, _activateDerived, _resetRedactRegistry, _resetTransformRegistry } from '../src/server.js';
import { _buildCtx, _getCtxHelpers } from '../src/server/ctx.js';
import { _topicRedact, _declaredRedact, _declaredRedactPattern, _declaredStreamTopic, state } from '../src/server/state.js';
import { _registerReplayTopic, _resetReplayRouting, _maybeReplayPublish } from '../src/server/replay-routing.js';
import { _redactOrDrop, _resolveRedactor, REDACT_DROP } from '../src/server/publish-helpers.js';
import { mockWs } from './helpers/mock-ws.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { toArrayBuffer } from './helpers/encode.js';

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('createPiiRedactor', () => {
	it('true strips the default sensitive-key set, keeps the rest', () => {
		const redact = createPiiRedactor(true);
		const out = redact({ name: 'Ann', token: 'abc', password: 'p', authHeader: 'x', id: 7 });
		expect(out).toEqual({ name: 'Ann', id: 7 });
	});

	it('the default key set matches the documented secrets', () => {
		for (const k of ['token', 'secret', 'password', 'auth', 'session', 'cookie', 'jwt', 'credential']) {
			expect(SENSITIVE_KEY_RE.test(k)).toBe(true);
		}
		// "key" alone is intentionally NOT stripped (id-like fields contain it).
		expect(SENSITIVE_KEY_RE.test('key')).toBe(false);
	});

	it('omit deletes the field; mask replaces with *** ; both keep other fields', () => {
		const redact = createPiiRedactor({ fields: { ssn: 'omit', email: 'mask' }, defaults: false });
		expect(redact({ ssn: '111-22', email: 'a@b.com', name: 'Ann' })).toEqual({ email: '***', name: 'Ann' });
	});

	it('hash yields a stable 16-hex pseudonym; salt changes it; same value+salt repeats', () => {
		const a = createPiiRedactor({ fields: { id: 'hash' }, hashSalt: 'salt1', defaults: false });
		const b = createPiiRedactor({ fields: { id: 'hash' }, hashSalt: 'salt2', defaults: false });
		const h1 = a({ id: 'user-123' }).id;
		const h2 = a({ id: 'user-123' }).id;
		const h3 = b({ id: 'user-123' }).id;
		expect(h1).toMatch(/^[0-9a-f]{16}$/);
		expect(h1).toBe(h2);                 // deterministic
		expect(h1).not.toBe(h3);             // salt-dependent
		expect(h1).not.toContain('user-123');
	});

	it('explicit field rules win over the default sensitive strip', () => {
		// "sessionLabel" matches the sensitive regex, but an explicit mask rule
		// must keep the field (masked) rather than omit it.
		const redact = createPiiRedactor({ fields: { sessionLabel: 'mask' } });
		expect(redact({ sessionLabel: 'Tuesday', password: 'p', name: 'Ann' }))
			.toEqual({ sessionLabel: '***', name: 'Ann' });
	});

	it('defaults default to ON: fields plus the sensitive strip both apply', () => {
		const redact = createPiiRedactor({ fields: { email: 'mask' } });
		expect(redact({ email: 'a@b.com', token: 'abc', name: 'Ann' }))
			.toEqual({ email: '***', name: 'Ann' });
	});

	it('matches field rules by key name at any nesting depth', () => {
		const redact = createPiiRedactor({ fields: { email: 'omit' }, defaults: false });
		expect(redact({ user: { profile: { email: 'a@b.com', name: 'Ann' } } }))
			.toEqual({ user: { profile: { name: 'Ann' } } });
	});

	it('redacts each element of an array', () => {
		const redact = createPiiRedactor({ fields: { email: 'mask' }, defaults: false });
		expect(redact([{ email: 'a@b.com', n: 1 }, { email: 'c@d.com', n: 2 }]))
			.toEqual([{ email: '***', n: 1 }, { email: '***', n: 2 }]);
	});

	it('is non-mutating: the caller object is left untouched', () => {
		const orig = { email: 'a@b.com', token: 'abc', nested: { ssn: '111' } };
		const out = createPiiRedactor({ fields: { email: 'mask', ssn: 'omit' } })(orig);
		expect(orig).toEqual({ email: 'a@b.com', token: 'abc', nested: { ssn: '111' } });
		expect(out).toEqual({ email: '***', nested: {} });
	});

	it('is cycle-safe', () => {
		const o = { name: 'Ann', token: 'x' };
		o.self = o;
		const out = createPiiRedactor(true)(o);
		expect(out.name).toBe('Ann');
		expect(out.token).toBeUndefined();
		expect(out.self).toBeUndefined();   // cycle collapses, no infinite loop
	});

	it('breaks mixed array and object cycles while keeping repeated rows', () => {
		const rows = [];
		const row = { id: 1, token: 'private', rows };
		rows.push(row, row, rows);
		const projected = createPiiRedactor(true)(rows);
		expect(JSON.parse(JSON.stringify(projected))).toEqual([{ id: 1 }, { id: 1 }, null]);
	});

	it('substitutes a placeholder for binary views and buffers', () => {
		const blob = new Uint8Array([1, 2, 3]);
		expect(createPiiRedactor(true)({ blob, raw: blob.buffer })).toEqual({
			blob: '[bytes: 3]', raw: '[bytes: 3]'
		});
	});

	it('passes scalar payloads through unchanged', () => {
		const redact = createPiiRedactor(true);
		expect(redact(42)).toBe(42);
		expect(redact('hello')).toBe('hello');
		expect(redact(null)).toBe(null);
	});

	it('accepts a custom function redactor as-is', () => {
		const redact = createPiiRedactor((data) => ({ only: data.keep }));
		expect(redact({ keep: 1, drop: 2 })).toEqual({ only: 1 });
	});

	it('throws on an invalid config at construction time', () => {
		expect(() => createPiiRedactor({ fields: { x: 'nope' } })).toThrow(/omit.*mask.*hash/);
		expect(() => createPiiRedactor({ fields: { x: 'hash' } })).toThrow(/hashSalt/);
		expect(() => createPiiRedactor({ defaults: false })).toThrow(/no effect/);
		expect(() => createPiiRedactor(123)).toThrow(/piiRedact must be/);
	});

	it.each([
		['a list', ['email']],
		['an empty list', []],
		['a Map', new Map([['email', 'mask']])],
		['a class instance', new (class Rules { fields = { email: 'mask' }; })()],
		['inherited rules', Object.create({ fields: { email: 'mask' } })]
	])('refuses %s at declaration', (_name, piiRedact) => {
		expect(() => live.stream('shape', async () => [], { piiRedact })).toThrow("a plain object { fields: { email: 'mask' }");
	});

	it.each([
		['a rule without fields', { email: 'mask' }, 'email'],
		['a misspelled fields', { field: { email: 'mask' } }, 'field'],
		['a rule beside fields', { fields: { ssn: 'omit' }, email: 'mask' }, 'email'],
		['a rule on a null prototype', Object.assign(Object.create(null), { email: 'mask' }), 'email']
	])('refuses %s at declaration', (_name, piiRedact, key) => {
		expect(() => live.stream('shape', async () => [], { piiRedact })).toThrow("does not know '" + key + "'. Name each field under `fields`: { fields: { email: 'mask' }");
	});

	it('takes every documented form', () => {
		const row = { email: 'a@b.c', ssn: '1', token: 't' };
		const bare = Object.assign(Object.create(null), { fields: Object.assign(Object.create(null), { email: 'mask' }) });
		expect(createPiiRedactor({})(row)).toEqual({ email: 'a@b.c', ssn: '1' });
		expect(createPiiRedactor({ defaults: true })(row)).toEqual({ email: 'a@b.c', ssn: '1' });
		expect(createPiiRedactor({ fields: undefined, hashSalt: undefined })(row)).toEqual({ email: 'a@b.c', ssn: '1' });
		expect(createPiiRedactor(bare)(row)).toEqual({ email: '***', ssn: '1' });
		expect(createPiiRedactor({ fields: { ssn: 'omit' }, defaults: false })(row)).toEqual({ email: 'a@b.c', token: 't' });
		expect(createPiiRedactor({ fields: { ssn: 'hash' }, defaults: true, hashSalt: 'salt' })(row)).toEqual({ email: 'a@b.c', ssn: expect.stringMatching(/^[0-9a-f]{16}$/) });
	});
});

describe('piiRedact - live publish egress', () => {
	afterEach(() => {
		_resetRedactRegistry();
		_resetReplayRouting();
	});

	function ctxFor(platform) {
		return _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
	}

	it('redacts the wire data on a live publish', () => {
		const platform = mockPlatform();
		_topicRedact.set('room:1', { redact: createPiiRedactor(true), onError: null, refcount: 1 });
		const ctx = ctxFor(platform);
		ctx.publish('room:1', 'set', { name: 'Ann', token: 'sekret', sessionId: 'abc' });
		expect(platform.published).toHaveLength(1);
		expect(platform.published[0].data).toEqual({ name: 'Ann' });
		expect(JSON.stringify(platform.published[0].data)).not.toContain('sekret');
	});

	it('publishes canonical dates, sanitized URLs and wrapped scalars without retaining mutable inputs', () => {
		const platform = mockPlatform();
		const createdAt = new Date('2026-03-01T10:00:00Z');
		const page = new URL('https://user:pass@example.org/items?q=private#detail');
		const pattern = Object.assign(/item/gi, { name: 'row', secret: 'private' });
		pattern.lastIndex = 2;
		const serializer = vi.fn(() => 'custom');
		createdAt.toJSON = page.toJSON = pattern.toJSON = serializer;
		__register('pii/rows', live.stream('rows', async () => [], { piiRedact: true }));
		ctxFor(platform).publish('rows', 'set', [{
			createdAt, page, pattern, invalid: new Date(NaN), token: 'private',
			values: [Object(5), Object('ab'), Object(false)]
		}]);
		const row = platform.published[0].data[0];
		expect(page.href).toBe('https://user:pass@example.org/items?q=private#detail');
		createdAt.setUTCFullYear(2030);
		page.pathname = '/other';
		expect(row.pattern).not.toBe(pattern);
		expect(row.pattern.source).toBe('item');
		expect(row.pattern.flags).toBe('gi');
		expect(row.pattern.lastIndex).toBe(2);
		expect(JSON.parse(JSON.stringify(row))).toEqual({
			createdAt: '2026-03-01T10:00:00.000Z', page: 'https://example.org/items',
			pattern: { name: 'row' }, invalid: null, values: [5, 'ab', false]
		});
		expect(serializer).not.toHaveBeenCalled();
	});

	it('keeps non-web URLs opaque because the path itself can contain private data', () => {
		const platform = mockPlatform();
		__register('pii/links', live.stream('links', async () => [], { piiRedact: true }));
		ctxFor(platform).publish('links', 'set', [
			new URL('mailto:user@example.org'), new URL('data:text/plain,private'),
			new URL('file:///home/private'), new URL('http://example.org:8080/items?lang=en')
		]);
		expect(JSON.parse(JSON.stringify(platform.published[0].data))).toEqual([{}, {}, {}, 'http://example.org:8080/items']);
	});

	it('publishes only projected enumerable data from containers and never invokes custom serializers', () => {
		const platform = mockPlatform();
		const serialize = vi.fn(() => 'custom');
		class Row {
			visible = { id: 1, password: 'private' };
			toJSON() { return serialize(); }
		}
		const callback = Object.assign(() => {}, { toJSON: serialize });
		const props = { name: 'row', email: 'private' };
		const record = Object.assign(Object.create(null), props, { toJSON: serialize });
		const error = Object.assign(new Error('private', { cause: props }), props);
		const map = Object.assign(new Map([['k', props]]), props);
		const set = Object.assign(new Set([props]), props);
		const fields = { email: 'omit' };
		__register('pii/containers', live.stream('containers', async () => [], { piiRedact: { fields } }));
		ctxFor(platform).publish('containers', 'set', { record, error, map, set, row: new Row(), callback, values: [callback] });
		const projected = { name: 'row' };
		expect(JSON.parse(JSON.stringify(platform.published[0].data))).toEqual({
			record: projected, error: projected, map: projected, set: projected, row: { visible: { id: 1 } }, values: [null]
		});
		expect(serialize).not.toHaveBeenCalled();
	});

	it('keeps own policy edits live and treats prototype-named payload fields as data', () => {
		const platform = mockPlatform();
		const fields = Object.create(null);
		__register('pii/keys', live.stream('keys', async () => [], { piiRedact: { fields, hashSalt: 'stable' } }));
		Object.assign(fields, { email: 'omit', constructor: 'mask', userId: 'hash' });
		Object.defineProperty(fields, 'name', { value: 'mask' });
		const ctx = ctxFor(platform);
		ctx.publish('keys', 'set', {
			name: 'Ann', email: 'private', constructor: 'private', userId: 1, ['__proto__']: { id: 1, password: 'private' }
		});
		const data = platform.published[0].data;
		expect(Object.getPrototypeOf(data)).toBe(Object.prototype);
		expect(Object.hasOwn(data, '__proto__')).toBe(true);
		expect(JSON.parse(JSON.stringify(data))).toEqual({
			name: '***', constructor: '***', userId: expect.stringMatching(/^[0-9a-f]{16}$/), ['__proto__']: { id: 1 }
		});
		fields.email = 'mask';
		fields.__proto__ = 'omit';
		ctx.publish('keys', 'set', { email: 'private', ['__proto__']: 'private' });
		expect(platform.published[1].data).toEqual({ email: '***' });
	});

	it('rejects inherited policies at declaration and fails closed on invalid later rules', () => {
		const inherited = Object.assign(Object.create({ email: 'omit' }), { userId: 'mask' });
		expect(() => live.stream('inherited', async () => [], { piiRedact: { fields: inherited } })).toThrow(/piiRedact.*fields/);
		const fields = {};
		const platform = mockPlatform();
		const ctx = ctxFor(platform);
		__register('pii/edits', live.stream('edits', async () => [], { piiRedact: { fields } }));
		Object.setPrototypeOf(fields, { email: 'omit' });
		expect(() => ctx.publish('edits', 'set', { email: 'private' })).toThrow(/piiRedact.*fields/);
		Object.setPrototypeOf(fields, Object.prototype);
		fields.email = 'unsupported';
		expect(() => ctx.publish('edits', 'set', { email: 'private' })).toThrow(/omit.*mask.*hash/);
		fields.email = 'hash';
		expect(() => ctx.publish('edits', 'set', { email: 'private' })).toThrow(/hashSalt/);
		expect(platform.published).toEqual([]);
	});

	it('does not mutate the publisher-supplied object', () => {
		const platform = mockPlatform();
		_topicRedact.set('room:2', { redact: createPiiRedactor({ fields: { email: 'mask' } }), onError: null, refcount: 1 });
		const data = { email: 'a@b.com', name: 'Ann' };
		ctxFor(platform).publish('room:2', 'set', data);
		expect(data).toEqual({ email: 'a@b.com', name: 'Ann' });
	});

	it('redacts BEFORE the replay buffer - PII never rests in replay', () => {
		const buffer = [];
		const platform = mockPlatform();
		platform.replay = {
			publish: (_p, topic, event, data) => { buffer.push({ topic, event, data }); return { outcome: 'committed', persisted: true, broadcasted: false }; },
			seq: async () => 0
		};
		_registerReplayTopic('room:rep');
		_topicRedact.set('room:rep', { redact: createPiiRedactor({ fields: { ssn: 'omit' } }), onError: null, refcount: 1 });
		ctxFor(platform).publish('room:rep', 'set', { ssn: '111-22-3333', name: 'Ann' });
		expect(buffer).toHaveLength(1);
		expect(buffer[0].data).toEqual({ name: 'Ann' });
		expect(JSON.stringify(buffer[0].data)).not.toContain('111-22-3333');
		// And the redacted publish never took the bare platform.publish path.
		expect(platform.published).toHaveLength(0);
	});

	it('fail-closed: a throwing redactor with an onError drops the publish', () => {
		const platform = mockPlatform();
		let observed = null;
		_topicRedact.set('room:fc', {
			redact: () => { throw new Error('boom'); },
			onError: (err, _data, topic) => { observed = { msg: err.message, topic }; },
			refcount: 1
		});
		const ok = ctxFor(platform).publish('room:fc', 'set', { ssn: '111' });
		expect(ok).toBe(false);
		expect(platform.published).toHaveLength(0);
		expect(observed).toEqual({ msg: 'boom', topic: 'room:fc' });
	});

	it('fail-closed: a throwing redactor with NO onError throws and never broadcasts', () => {
		const platform = mockPlatform();
		_topicRedact.set('room:fc2', { redact: () => { throw new Error('boom'); }, onError: null, refcount: 1 });
		expect(() => ctxFor(platform).publish('room:fc2', 'set', { ssn: '111' })).toThrow('boom');
		expect(platform.published).toHaveLength(0);
	});

	it('redacts publishThrottled (the immediate edge) - no bypass', () => {
		const platform = mockPlatform();
		_topicRedact.set('room:thr', { redact: createPiiRedactor(true), onError: null, refcount: 1 });
		ctxFor(platform).publishThrottled('room:thr', 'set', { name: 'Ann', token: 'sekret' }, 50);
		expect(platform.published).toHaveLength(1);
		expect(platform.published[0].data).toEqual({ name: 'Ann' });
		expect(JSON.stringify(platform.published[0].data)).not.toContain('sekret');
	});

	it('redacts publishDebounced (trailing edge) - no bypass', async () => {
		const platform = mockPlatform();
		_topicRedact.set('room:deb', { redact: createPiiRedactor(true), onError: null, refcount: 1 });
		ctxFor(platform).publishDebounced('room:deb', 'set', { name: 'Bo', secret: 'shh' }, 5);
		await new Promise((r) => setTimeout(r, 20));
		expect(platform.published).toHaveLength(1);
		expect(platform.published[0].data).toEqual({ name: 'Bo' });
		expect(JSON.stringify(platform.published[0].data)).not.toContain('shh');
	});

	it('redacts ctx.batch through native platform.batch - no bypass', () => {
		const platform = mockPlatform();
		_topicRedact.set('room:b1', { redact: createPiiRedactor({ fields: { email: 'mask' } }), onError: null, refcount: 1 });
		ctxFor(platform).batch([
			{ topic: 'room:b1', event: 'set', data: { email: 'a@b.com', name: 'Ann' } },
			{ topic: 'room:plain', event: 'set', data: { name: 'Cy' } }
		]);
		const redacted = platform.published.find((p) => p.topic === 'room:b1');
		const plain = platform.published.find((p) => p.topic === 'room:plain');
		expect(redacted.data).toEqual({ email: '***', name: 'Ann' });
		expect(plain.data).toEqual({ name: 'Cy' });   // unredacted topic untouched
	});

	it('fail-closed: a throwing redactor drops a throttled publish', () => {
		const platform = mockPlatform();
		_topicRedact.set('room:thrfc', { redact: () => { throw new Error('boom'); }, onError: null, refcount: 1 });
		ctxFor(platform).publishThrottled('room:thrfc', 'set', { ssn: '111' }, 50);
		expect(platform.published).toHaveLength(0);
	});
});

describe('piiRedact - stream option', () => {
	afterEach(() => {
		_resetRedactRegistry();
		_resetReplayRouting();
	});

	it('redacts the initial-load egress on subscribe', async () => {
		__register('pii/feed', live.stream(
			'piifeed',
			async () => ({ email: 'a@b.com', name: 'Ann', token: 'sekret' }),
			{ merge: 'set', piiRedact: { fields: { email: 'mask' } } }
		));
		const ws = mockWs({ id: 'u1' });
		const platform = mockPlatform();
		handleRpc(ws, toArrayBuffer({ rpc: 'pii/feed', id: 's1', args: [], stream: true }), platform);
		await flush();
		const resp = platform.sent.find((m) => m.event === 's1');
		expect(resp.data.ok).toBe(true);
		expect(resp.data.data).toEqual({ email: '***', name: 'Ann' });
		expect(JSON.stringify(resp.data.data)).not.toContain('sekret');
	});

	it('registers a redactor on subscribe and cleans it up on close', async () => {
		__register('pii/cleanup', live.stream('piiclean', async () => ({ token: 'x' }), { merge: 'set', piiRedact: true }));
		const ws = mockWs({ id: 'u2' });
		const platform = mockPlatform();
		handleRpc(ws, toArrayBuffer({ rpc: 'pii/cleanup', id: 's2', args: [], stream: true }), platform);
		await flush();
		expect(_topicRedact.has('piiclean')).toBe(true);
		close(ws, { platform });
		expect(_topicRedact.has('piiclean')).toBe(false);
	});

	it('throws at declaration on a bad piiRedact config', () => {
		expect(() => live.stream('t', async () => ({}), { piiRedact: { fields: { x: 'nope' } } })).toThrow(/omit.*mask.*hash/);
		expect(() => live.stream('t', async () => ({}), { piiRedact: { fields: { x: 'hash' } } })).toThrow(/hashSalt/);
	});
});

describe('piiRedact - declaration-time coverage (zero-subscriber + out-of-band)', () => {
	let savedCron;
	beforeEach(() => { savedCron = state.cronPlatform; });
	afterEach(() => { state.cronPlatform = savedCron; _resetRedactRegistry(); _resetReplayRouting(); });

	it('registers the redactor at DECLARATION for a static topic (not just at subscribe)', () => {
		__register('pii/decl', live.stream('decltopic', async () => ({}), { merge: 'set', piiRedact: { fields: { ssn: 'omit' } } }));
		expect(_declaredRedact.has('decltopic')).toBe(true);
	});

	it('redacts a live ctx.publish to a static piiRedact topic with NO subscriber', () => {
		// Security-critical: replay-eligibility is declaration-time but
		// subscribe-time redactor registration would leave a zero-subscriber
		// publish un-redacted, poisoning the replay buffer. Declaration-time
		// registration closes it.
		__register('pii/zerosub', live.stream('zerosub', async () => ({}), { merge: 'set', replay: true, piiRedact: { fields: { ssn: 'omit' } } }));
		const platform = mockPlatform();
		const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
		ctx.publish('zerosub', 'set', { ssn: '111-22-3333', name: 'Ann' });
		expect(platform.published).toHaveLength(1);
		expect(platform.published[0].data).toEqual({ name: 'Ann' });
		expect(JSON.stringify(platform.published[0].data)).not.toContain('111-22-3333');
	});

	it('redacts the out-of-band top-level publish() export', () => {
		__register('pii/oob', live.stream('oobtopic', async () => ({}), { merge: 'set', piiRedact: true }));
		const platform = mockPlatform();
		state.cronPlatform = platform;   // getPlatform() resolves this for publish()
		publish('oobtopic', 'set', { name: 'Bo', token: 'sekret' });
		expect(platform.published).toHaveLength(1);
		expect(platform.published[0].data).toEqual({ name: 'Bo' });
		expect(JSON.stringify(platform.published[0].data)).not.toContain('sekret');
	});

	it('clears the declaration-time registry on reset', () => {
		__register('pii/reset', live.stream('resettopic', async () => ({}), { merge: 'set', piiRedact: true }));
		expect(_declaredRedact.size).toBeGreaterThan(0);
		_resetRedactRegistry();
		expect(_declaredRedact.size).toBe(0);
	});

	it('redacts a zero-subscriber publish to a DYNAMIC topic after the subscriber leaves', async () => {
		// The declaration pattern covers the topic after exact live state is gone.
		__register('pii/dyn', live.stream((ctx, room) => 'dyn:' + room, async () => ({}), { merge: 'set', replay: true, piiRedact: { fields: { ssn: 'omit' } } }));
		const ws = mockWs({ id: 'd1' });
		const platform = mockPlatform();
		handleRpc(ws, toArrayBuffer({ rpc: 'pii/dyn', id: 'd', args: ['1'], stream: true }), platform);
		await flush();
		close(ws, { platform });
		const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
		ctx.publish('dyn:1', 'set', { ssn: '111-22-3333', name: 'Ann' });
		const pub = platform.published.find((p) => p.topic === 'dyn:1');
		expect(pub.data).toEqual({ name: 'Ann' });
		expect(JSON.stringify(pub.data)).not.toContain('111-22-3333');
	});

	it('resolves the logical redactor for a tenant-scoped WIRE topic', () => {
		// A tenant publish uses the wire topic '@t/<id>/<logical>'; _declaredRedact
		// is keyed by the logical topic, so the lookup must strip the prefix.
		__register('pii/ten', live.stream('secret', async () => ({}), { merge: 'set', piiRedact: { fields: { ssn: 'omit' } } }));
		expect(_declaredRedact.has('secret')).toBe(true);
		expect(_resolveRedactor('@t/acme/secret')).toBeTruthy();
		expect(_redactOrDrop('@t/acme/secret', { ssn: '999-88', name: 'Bo' })).toEqual({ name: 'Bo' });
	});
});

describe('piiRedact - cluster-transient DYNAMIC topic (never-subscribed instance)', () => {
	// A recording bus mirroring the extensions' redis/pubsub `wrap`: records a
	// relay for each publish where `options.relay !== false`. The relayed frame
	// is exactly what reaches a PEER instance that DOES hold the subscriber, so
	// asserting it stays redacted proves the cluster-transient leak is closed at
	// the source (send-side, before the wire).
	const makeRecordingBus = () => {
		const relays = [];
		return {
			relays,
			wrap(platform) {
				return {
					...platform,
					publish(topic, event, data, options) {
						const result = platform.publish(topic, event, data, options);
						if (!options || options.relay !== false) relays.push({ topic, event, data, options });
						return result;
					}
				};
			}
		};
	};

	let savedCron, savedDerived;
	beforeEach(() => { savedCron = state.cronPlatform; savedDerived = state.derivedPlatform; state.derivedPlatform = null; });
	afterEach(() => {
		state.cronPlatform = savedCron;
		state.derivedPlatform = savedDerived;
		setBus(null);
		_resetRedactRegistry();
		_resetReplayRouting();
	});

	it('registers a matchable pattern for a factory topic, not an exact entry', () => {
		__register('pii/dyn-reg', live.stream((ctx, room) => 'room:' + room, async () => ({}), { merge: 'set', piiRedact: { fields: { ssn: 'omit' } } }));
		// No exact entry for any resolved topic (nobody subscribed), but the
		// derived pattern is registered so a publish resolves the redactor.
		expect(_declaredRedact.has('room:7')).toBe(false);
		expect(_declaredRedactPattern.size).toBeGreaterThan(0);
		expect(_resolveRedactor('room:7')).toBeTruthy();
	});

	it('does NOT over-match a topic outside the factory pattern', () => {
		__register('pii/dyn-precise', live.stream((ctx, room) => 'room:' + room, async () => ({}), { merge: 'set', piiRedact: { fields: { ssn: 'omit' } } }));
		expect(_resolveRedactor('room:9')).toBeTruthy();     // matches the pattern
		expect(_resolveRedactor('lobby:9')).toBeNull();      // different namespace - untouched
		expect(_resolveRedactor('room')).toBeNull();         // prefix only, no variable segment
	});

	it('skips a pure pass-through (x) => x topic - no match-everything footgun', () => {
		__register('pii/passthrough', live.stream((ctx, x) => x, async () => ({}), { merge: 'set', piiRedact: true }));
		// The derived pattern is {arg0} alone (no literal anchor); registering it
		// would redact every topic, so it is intentionally not registered.
		expect(_declaredRedactPattern.size).toBe(0);
		expect(_resolveRedactor('anything-at-all')).toBeNull();
	});

	it('skips a variable-first factory - no app-wide over-redaction or publish DoS', () => {
		// (ctx, uid, kind) => uid + ':' + kind derives `{arg1}:{arg2}`, whose
		// matcher would be `^.+:.+$` and redact EVERY colon topic. A throwing
		// custom redactor would then drop unrelated streams' publishes entirely.
		// Such a variable-first pattern is skipped, so co-located streams are safe.
		__register('pii/varfirst', live.stream(
			(ctx, uid, kind) => uid + ':' + kind,
			async () => ({}),
			{ merge: 'set', piiRedact: (d) => ({ id: d.user.id }) }   // throws on any shape without `user`
		));
		expect(_declaredRedactPattern.size).toBe(0);
		expect(_resolveRedactor('presence:main')).toBeNull();
		// An unrelated, non-redact publish is untouched (not redacted, not dropped).
		const platform = mockPlatform();
		const ok = _buildCtx(null, null, platform, _getCtxHelpers(platform), null)
			.publish('presence:main', 'set', { secret: 'KEEP-ME', count: 42 });
		expect(ok).not.toBe(false);
		expect(platform.published).toHaveLength(1);
		expect(platform.published[0].data).toEqual({ secret: 'KEEP-ME', count: 42 });
	});

	it('skips a variable-first-with-suffix factory (broad blast radius)', () => {
		// (ctx, x) => x + ':chat' derives `{arg1}:chat` -> `^.+:chat$`, matching
		// any co-located topic ending in :chat; treated like variable-first.
		__register('pii/suffix', live.stream((ctx, x) => x + ':chat', async () => ({}), { merge: 'set', piiRedact: true }));
		expect(_declaredRedactPattern.size).toBe(0);
		expect(_resolveRedactor('room:chat')).toBeNull();
	});

	it('bounds a placeholder to one segment - does not over-match a nested co-located topic', () => {
		// (ctx, room) => 'chat/' + room derives `chat/{arg1}` -> `^chat/[^/:]+$`,
		// which matches the stream's own `chat/5` but NOT a nested non-redact
		// sub-stream like `chat/typing/5` (a greedy `.+` would swallow it).
		__register('pii/nested', live.stream((ctx, room) => 'chat/' + room, async () => ({}), { merge: 'set', piiRedact: { fields: { ssn: 'omit' } } }));
		expect(_resolveRedactor('chat/5')).toBeTruthy();
		expect(_resolveRedactor('chat/typing/5')).toBeNull();
		expect(_resolveRedactor('chat/rooms:9')).toBeNull();
	});

	it('collapses adjacent placeholders so the matcher is not quadratic', () => {
		// (ctx, a, b) => 'foo' + a + b + 'bar' derives `foo{arg1}{arg2}bar`; the
		// two adjacent placeholders must collapse to one segment, never `X+X+`.
		__register('pii/adjacent', live.stream((ctx, a, b) => 'foo' + a + b + 'bar', async () => ({}), { merge: 'set', piiRedact: true }));
		const entry = [..._declaredRedactPattern.values()][0];
		expect(entry.regex.source).toBe('^foo[^/:]+bar$');
		expect(entry.regex.source).not.toContain('[^/:]+[^/:]+');
		expect(entry.regex.test('fooXYbar')).toBe(true);
	});

	it('keeps the full literal prefix when the topic contains a literal brace', () => {
		// `a{b}/` + arg derives `a{b}/{arg1}`; the prefix must be the run up to the
		// PLACEHOLDER (`a{b}/`), not up to the first literal `{`.
		__register('pii/brace', live.stream((ctx, id) => 'a{b}/' + id, async () => ({}), { merge: 'set', piiRedact: true }));
		const entry = [..._declaredRedactPattern.values()][0];
		expect(entry.prefix).toBe('a{b}/');
		expect(_resolveRedactor('a{b}/7')).toBeTruthy();
		expect(_resolveRedactor('other/7')).toBeNull();
	});

	it('warns when two streams derive the same pattern with different redactors', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			__register('pii/dup-a', live.stream((ctx, room) => 'dup:' + room, async () => ({}), { merge: 'set', piiRedact: { fields: { a: 'omit' } } }));
			expect(warn).not.toHaveBeenCalled();   // first declaration is silent
			expect(_redactOrDrop('dup:room', { a: 1, b: 2 })).toEqual({ b: 2 });
			__register('pii/dup-b', live.stream((ctx, room) => 'dup:' + room, async () => ({}), { merge: 'set', piiRedact: { fields: { b: 'omit' } } }));
			expect(warn).toHaveBeenCalledTimes(1);
			expect(warn.mock.calls[0][0]).toContain('dup:{arg1}');
			expect(_redactOrDrop('dup:room', { a: 1, b: 2 })).toEqual({ a: 1 });
		} finally {
			warn.mockRestore();
		}
	});

	it('warns that a piiRedact factory with an uncompilable topic has no cluster-transient coverage', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			// The idiomatic multi-tenant shape: a ctx-reading factory derives
			// '<dynamic>' (it throws on the {argN} sentinels), so it gets NO pattern
			// coverage - that is reported once, because silence would hide a
			// raw-PII-relay gap on a never-subscribed instance.
			__register('pii/ctxread', live.stream((ctx, room) => ctx.user.org + ':' + room, async () => ({}), { merge: 'set', piiRedact: { fields: { ssn: 'omit' } } }));
			expect(_declaredRedactPattern.size).toBe(0);
			expect(warn).toHaveBeenCalledTimes(1);
			const msg = warn.mock.calls[0][0];
			expect(msg).toContain('NO cluster-transient redaction coverage');
			expect(msg).toContain('<dynamic>');
			expect(msg).toContain('even on a single instance');
			expect(msg).toContain('Only topics already resolved by a local subscription have exact-topic coverage.');
			expect(msg).not.toContain('are unaffected');
		} finally {
			warn.mockRestore();
		}
	});

	it('warns for a variable-first uncompilable factory, but NOT for a compilable one or a factory without piiRedact', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			// Variable-first (no leading literal) is skipped -> warned, naming the skeleton.
			__register('pii/varfirst-warn', live.stream((ctx, uid, kind) => uid + ':' + kind, async () => ({}), { merge: 'set', piiRedact: { fields: { ssn: 'omit' } } }));
			expect(warn).toHaveBeenCalledTimes(1);
			expect(warn.mock.calls[0][0]).toContain('{arg1}:{arg2}');
			warn.mockClear();
			// Compilable (leading literal namespace) -> covered, no no-coverage warn.
			__register('pii/covered-nowarn', live.stream((ctx, room) => 'chat:' + room, async () => ({}), { merge: 'set', piiRedact: { fields: { ssn: 'omit' } } }));
			// A factory WITHOUT piiRedact never reaches the pattern-registration block.
			__register('pii/noredact-nowarn', live.stream((ctx, room) => ctx.user.org + ':' + room, async () => ({}), { merge: 'set' }));
			expect(warn).not.toHaveBeenCalled();
		} finally {
			warn.mockRestore();
		}
	});

	it('clears the dynamic pattern registry on reset', () => {
		__register('pii/dyn-reset', live.stream((ctx, room) => 'room:' + room, async () => ({}), { merge: 'set', piiRedact: true }));
		expect(_declaredRedactPattern.size).toBeGreaterThan(0);
		_resetRedactRegistry();
		expect(_declaredRedactPattern.size).toBe(0);
	});

	it('redacts a live ctx.publish to a resolved dynamic topic NEVER subscribed on this instance', async () => {
		__register('pii/dyn-live', live.stream((ctx, room) => 'room:' + room, async () => ({}), { merge: 'set', piiRedact: { fields: { ssn: 'omit' } } }));
		// This instance subscribes to room 1 only.
		const ws = mockWs({ id: 'a1' });
		const platform = mockPlatform();
		handleRpc(ws, toArrayBuffer({ rpc: 'pii/dyn-live', id: 's1', args: ['1'], stream: true }), platform);
		await flush();
		expect(_declaredRedact.has('room:2')).toBe(false);   // never subscribed to room 2

		// A publish to room 2 (another origin has that subscriber) - the leak.
		const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
		ctx.publish('room:2', 'set', { ssn: '111-22-3333', name: 'Ann' });
		const pub = platform.published.find((p) => p.topic === 'room:2');
		expect(pub).toBeTruthy();
		expect(pub.data).toEqual({ name: 'Ann' });
		expect(JSON.stringify(pub.data)).not.toContain('111-22-3333');
	});

	it('redacts the RELAYED frame for a never-subscribed dynamic topic (cluster-transient)', async () => {
		__register('pii/dyn-relay', live.stream((ctx, room) => 'room:' + room, async () => ({}), { merge: 'set', piiRedact: { fields: { ssn: 'omit' } } }));
		const bus = makeRecordingBus();
		setBus(bus);
		const platform = mockPlatform();
		_activateDerived(platform);          // installs the reactive relay wrap on platform.publish
		state.cronPlatform = platform;       // getPlatform() resolves this for the out-of-band publish()

		// This instance holds a room-1 subscriber; room 2 lives on a peer.
		const ws = mockWs({ id: 'r1' });
		handleRpc(ws, toArrayBuffer({ rpc: 'pii/dyn-relay', id: 's1', args: ['1'], stream: true }), platform);
		await flush();

		// Out-of-band publish to room 2 - relays to the peer that has the subscriber.
		publish('room:2', 'msg', { ssn: '111-22-3333', name: 'Ann' });

		const local = platform.published.find((p) => p.topic === 'room:2');
		const relayed = bus.relays.find((r) => r.topic === 'room:2');
		expect(local).toBeTruthy();
		expect(relayed).toBeTruthy();
		expect(relayed.data).toEqual({ name: 'Ann' });
		// The raw SSN must never leave this instance on the cluster relay.
		expect(JSON.stringify(relayed.data)).not.toContain('111-22-3333');
		expect(JSON.stringify(local.data)).not.toContain('111-22-3333');
	});

	// Explicit topic ownership takes precedence over protected factory patterns.

	const publishVia = (platform, topic, event, data) =>
		_buildCtx(null, null, platform, _getCtxHelpers(platform), null).publish(topic, event, data);

	it('records every static stream/channel topic in the ownership index', () => {
		__register('pii/own-fac', live.stream((ctx, room) => 'chat/' + room, async () => ({}), { merge: 'set', piiRedact: true }));
		__register('pii/own-chan', live.channel('chat/typing', { merge: 'set' }));
		expect(_declaredStreamTopic.has('chat/typing')).toBe(true);   // the static channel is indexed
		expect(_declaredStreamTopic.has('chat/room1')).toBe(false);   // a resolved factory instance is NOT
	});

	it('does NOT drop a co-located static channel a throwing factory redactor would otherwise swallow', () => {
		// chat/{room} redactor expects the chat shape and throws on anything else.
		__register('pii/chat', live.stream((ctx, room) => 'chat/' + room, async () => ({}), { merge: 'set', piiRedact: (d) => ({ author: d.author.name, text: d.text }) }));
		__register('pii/typing', live.channel('chat/typing', { merge: 'set' }));   // co-located flat sibling
		// Ownership guard: the pattern does not claim the explicitly-declared topic.
		expect(_resolveRedactor('chat/typing')).toBeNull();
		const platform = mockPlatform();
		const ok = publishVia(platform, 'chat/typing', 'set', { user: 'bob', typing: true });
		expect(ok).not.toBe(false);                                    // NOT dropped
		expect(platform.published).toHaveLength(1);
		expect(platform.published[0].data).toEqual({ user: 'bob', typing: true });   // delivered raw
	});

	it('does NOT strip a co-located static sibling field (fields redactor)', () => {
		__register('pii/chat2', live.stream((ctx, room) => 'chat/' + room, async () => ({}), { merge: 'set', piiRedact: { fields: { user: 'omit' }, defaults: false } }));
		__register('pii/typing2', live.channel('chat/typing', { merge: 'set' }));
		expect(_resolveRedactor('chat/typing')).toBeNull();
		const platform = mockPlatform();
		publishVia(platform, 'chat/typing', 'set', { user: 'bob', typing: true });
		expect(platform.published[0].data).toEqual({ user: 'bob', typing: true });   // user NOT stripped
	});

	it('excludes a static sibling in a colon namespace but still covers resolved instances', () => {
		__register('pii/room', live.stream((ctx, id) => 'room:' + id, async () => ({}), { merge: 'set', piiRedact: { fields: { ssn: 'omit' } } }));
		expect(_resolveRedactor('room:lobby')).toBeTruthy();
		__register('pii/lobby', live.channel('room:lobby', { merge: 'set' }));
		expect(_resolveRedactor('room:lobby')).toBeNull();     // declared static -> excluded
		expect(_resolveRedactor('room:42')).toBeTruthy();      // resolved dynamic instance -> covered
	});

	it('a throwing pattern redactor rejects ctx.publish before any egress', () => {
		__register('pii/chat3', live.stream((ctx, room) => 'chat/' + room, async () => ({}), { merge: 'set', piiRedact: (d) => ({ author: d.author.name }) }));
		expect(_declaredStreamTopic.has('chat/adhoc')).toBe(false);   // not a declared stream
		const entry = _resolveRedactor('chat/adhoc');
		expect(entry).toBeTruthy();
		const platform = mockPlatform();
		expect(() => publishVia(platform, 'chat/adhoc', 'set', { note: 'hi' })).toThrow();
		expect(platform.published).toEqual([]);
	});

	it('a throwing pattern redactor drops deferred data', () => {
		__register('pii/chat4', live.stream((ctx, room) => 'chat/' + room, async () => ({}), { merge: 'set', piiRedact: (d) => ({ author: d.author.name }) }));
		const out = _redactOrDrop('chat/adhoc', { note: 'hi' });
		expect(out).toBe(REDACT_DROP);
	});

	it.each(['publish', 'publishThrottled', 'publishDebounced', 'batch', 'out-of-band'])('fails closed through %s without losing a declared sibling', async method => {
		const observed = vi.fn(() => { throw new Error('Observer failed'); });
		__register('pii/closed', live.stream((ctx, room) => 'closed:' + room, async () => ({}), {
			piiRedact: data => ({ text: data.author.text }), onError: observed
		}));
		__register('pii/sibling', live.channel('closed:typing'));
		const platform = mockPlatform();
		const writes = [];
		platform.replay = { publish: (_p, topic, event, data) => { writes.push({ topic, event, data }); return { outcome: 'committed', persisted: true, broadcasted: false }; } };
		_registerReplayTopic('closed:private');
		state.cronPlatform = platform;
		const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
		const send = (topic, data) => {
			if (method === 'batch') ctx.batch([{ topic, event: 'set', data }]);
			else if (method === 'out-of-band') publish(topic, 'set', data);
			else ctx[method](topic, 'set', data, 5);
		};
		send('closed:private', { ssn: 'NEVER-SEND' });
		send('closed:typing', { typing: true });
		await new Promise(resolve => setTimeout(resolve, 15));
		expect(observed).toHaveBeenCalledTimes(1);
		expect(writes).toEqual([]);
		expect(platform.published.map(p => ({ topic: p.topic, data: p.data }))).toEqual([
			{ topic: 'closed:typing', data: { typing: true } }
		]);
	});

	it.each([false, true])('keeps tenant-scoped static stream ownership (declared first=%s)', declaredFirst => {
		const sibling = () => __register('pii/static-owner', live.stream('owned:typing', async () => ({})));
		if (declaredFirst) sibling();
		__register('pii/tenant-pattern', live.stream((ctx, room) => 'owned:' + room, async () => ({}), {
			piiRedact: () => { throw new Error('Wrong owner'); }
		}));
		if (!declaredFirst) sibling();
		const platform = mockPlatform();
		publishVia(platform, '@t/acme/owned:typing', 'set', { typing: true });
		expect(platform.published[0].data).toEqual({ typing: true });
	});

	it.each(['absent', 'refused', 'plain'])('retains redaction when a coalesced relay is %s', relay => {
		__register('pii/coalesced', live.stream('private-coalesced', async () => ({}), {
			coalesceBy: data => data.id, piiRedact: data => ({ id: data.id })
		}));
		const platform = mockPlatform();
		if (relay === 'refused') platform.relayCoalesced = () => false;
		if (relay === 'plain') delete platform.sendCoalesced;
		publishVia(platform, 'private-coalesced', 'set', { id: 1, ssn: 'NEVER-SEND' });
		expect(platform.published[0].data).toEqual({ id: 1 });
	});

	it.each(['publish', 'batch', 'publishBatched'])('drops a failed member of a mixed batch (%s)', method => {
		__register('pii/mixed', live.stream((ctx, id) => 'mixed:' + id, async () => null, {
			piiRedact: () => { throw new Error('No projection'); }, onError() {}
		}));
		__register('pii/mixed-sibling', live.channel('mixed:typing'));
		const platform = mockPlatform();
		if (method === 'publish') delete platform.batch;
		if (method === 'publishBatched') platform.publishBatched = platform.batch;
		const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
		const send = method === 'publishBatched' ? ctx.publishBatched : ctx.batch;
		send([
			{ topic: 'mixed:room', event: 'set', data: { ssn: 'NEVER-SEND' } },
			{ topic: 'mixed:typing', event: 'set', data: { typing: true } }
		]);
		expect(platform.published.map(p => p.data)).toEqual([{ typing: true }]);
	});

	it.each(['publishThrottled', 'publishDebounced'])('a failed %s does not replace a pending safe value', async method => {
		__register('pii/pending', live.stream((ctx, id) => 'pending:' + id, async () => null, {
			piiRedact: data => ({ text: data.author.text }), onError() {}
		}));
		const platform = mockPlatform();
		const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
		ctx[method]('pending:room', 'set', { author: { text: 'first' } }, 5);
		ctx[method]('pending:room', 'set', { author: { text: 'last' } }, 5);
		ctx[method]('pending:room', 'set', { ssn: 'NEVER-SEND' }, 5);
		await new Promise(resolve => setTimeout(resolve, 15));
		expect(platform.published.map(p => p.data)).toEqual(method === 'publishThrottled'
			? [{ text: 'first' }, { text: 'last' }] : [{ text: 'last' }]);
	});

	it('still redacts a real resolved instance when the redactor SUCCEEDS (the fix keeps working)', () => {
		__register('pii/chat5', live.stream((ctx, room) => 'chat/' + room, async () => ({}), { merge: 'set', piiRedact: (d) => ({ text: d.text }) }));
		const platform = mockPlatform();
		publishVia(platform, 'chat/room5', 'set', { text: 'hello', ssn: '111-22-3333' });
		expect(platform.published[0].data).toEqual({ text: 'hello' });   // the factory's own topic still redacts
		expect(JSON.stringify(platform.published[0].data)).not.toContain('111-22-3333');
	});

	it('does NOT index a dynamic factory as a literal (only strings), so resolved instances stay pattern-matchable', () => {
		__register('pii/dyn-c', live.stream((ctx, room) => 'chat/' + room, async () => ({}), { merge: 'set', piiRedact: true }));
		// Only string topics enter the ownership index; the derived pattern skeleton
		// never does. A co-located sibling written as a constant-returning factory is
		// a documented residual - declare co-located topics as strings for ownership.
		expect(_declaredStreamTopic.has('chat/{arg1}')).toBe(false);  // the pattern skeleton is not a literal entry
		expect(_resolveRedactor('chat/anyroom')).toBeTruthy();        // a resolved instance is still covered
	});

	it('clears the ownership index on reset', () => {
		__register('pii/reg', live.stream((ctx, id) => 'x:' + id, async () => ({}), { merge: 'set', piiRedact: true }));
		__register('pii/static', live.channel('x:static', { merge: 'set' }));
		expect(_declaredStreamTopic.size).toBeGreaterThan(0);
		_resetRedactRegistry();
		expect(_declaredStreamTopic.size).toBe(0);
	});
});

// Replay-topic + dynamic-piiRedact registration happens only AFTER the
// subscribe is admitted (access filter + platform.subscribe), so a DENIED
// subscribe frame never mints a permanent registry entry keyed by the
// attacker-chosen topic or makes that topic replay-eligible.
describe('piiRedact/replay registration is post-admission', () => {
	afterEach(() => { _resetRedactRegistry(); _resetReplayRouting(); });

	function replayPlatform(replayWrites) {
		const platform = mockPlatform();
		platform.replay = {
			publish: (p, topic, event, data) => { replayWrites.push({ topic, data }); return { outcome: 'committed', persisted: true, broadcasted: false }; },
			since: async () => null,
			seq: async () => 0
		};
		return platform;
	}

	// Both cases use a topic that starts with its argument: it has no topic
	// pattern, so only an admitted subscribe makes a resolved topic eligible.
	// A factory with a literal namespace is eligible by its declared shape
	// before any subscribe (replay-routing-scope.test.js).
	it('a denied subscribe leaves no replay/redact registration and no replay eligibility', async () => {
		const replayWrites = [];
		const platform = replayPlatform(replayWrites);
		__register('pii/deny-reg', live.stream(
			(ctx, room) => room + ':room',
			async () => [],
			{ merge: 'latest', replay: true, piiRedact: { fields: { ssn: 'omit' } }, filter: () => false }
		));

		const attacker = mockWs();
		for (let i = 0; i < 4; i++) {
			handleRpc(attacker, toArrayBuffer({ rpc: 'pii/deny-reg', id: 'd' + i, args: ['evil-' + i], stream: true }), platform);
		}
		await new Promise((r) => setTimeout(r, 20));

		// Every frame was denied; no subscription...
		expect(attacker.getTopics()).toEqual([]);
		const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
		ctx.publish('evil-0:room', 'update', { ssn: '123' });
		expect(platform.published.at(-1).data).toEqual({ ssn: '123' });
		// ...and the attacker-chosen topic is NOT replay-eligible (no buffer write).
		expect(_maybeReplayPublish(platform, 'evil-0:room', 'update', { ssn: '123' })).toBe(false);
		expect(replayWrites).toEqual([]);
	});

	it('an admitted subscribe registers replay + redact (and re-admission after a denial)', async () => {
		const replayWrites = [];
		const platform = replayPlatform(replayWrites);
		let allow = false;
		__register('pii/admit-reg', live.stream(
			(ctx, room) => room + ':room',
			async () => [],
			{ merge: 'latest', replay: true, piiRedact: { fields: { ssn: 'omit' } }, filter: () => allow }
		));

		const ws = mockWs({ id: 'u1' });
		// First a DENIED subscribe: must register nothing.
		handleRpc(ws, toArrayBuffer({ rpc: 'pii/admit-reg', id: 'a1', args: ['room-1'], stream: true }), platform);
		await new Promise((r) => setTimeout(r, 20));
		const ctx = _buildCtx(null, null, platform, _getCtxHelpers(platform), null);
		ctx.publish('room-1:room', 'update', { ssn: '123' });
		expect(platform.published.at(-1).data).toEqual({ ssn: '123' });
		expect(_maybeReplayPublish(platform, 'room-1:room', 'update', { ssn: '123' })).toBe(false);

		// Re-admission: the same topic is now admitted and must register fully.
		allow = true;
		handleRpc(ws, toArrayBuffer({ rpc: 'pii/admit-reg', id: 'a2', args: ['room-1'], stream: true }), platform);
		await new Promise((r) => setTimeout(r, 20));
		expect(ws.isSubscribed('room-1:room')).toBe(true);
		ctx.publish('room-1:room', 'update', { ssn: '123', id: 1 });
		expect(replayWrites).toEqual([{ topic: 'room-1:room', data: { id: 1 } }]);
	});
});

describe('inbound live.webhook egress routing (transform, piiRedact, replay)', () => {
	afterEach(() => {
		_resetRedactRegistry();
		_resetTransformRegistry();
		_resetReplayRouting();
	});

	it('redacts sensitive fields on a piiRedact: true stream before publishing', async () => {
		const platform = mockPlatform();
		__register('wh/payments', live.stream('wh-payments', async () => [], { merge: 'crud', key: 'id', piiRedact: true }));
		const hook = live.webhook('wh-payments', {
			verify: ({ body }) => JSON.parse(body),
			transform: (e) => ({ event: 'created', data: e.data.object })
		});

		const res = await hook.handle({
			body: JSON.stringify({ data: { object: { id: 'pi_1', client_secret: 'pi_1_secret_abc', receipt_email: 'a@b.c', amount: 100 } } }),
			headers: {},
			platform
		});

		expect(res).toEqual({ status: 200, body: 'OK' });
		expect(platform.published).toHaveLength(1);
		expect(platform.published[0].topic).toBe('wh-payments');
		expect(platform.published[0].event).toBe('created');
		expect(platform.published[0].data).toEqual({ id: 'pi_1', receipt_email: 'a@b.c', amount: 100 });
		expect(platform.published[0].data.client_secret).toBeUndefined();
	});

	it('drops the publish fail-closed (including replay) with or without onError when a custom redactor throws', async () => {
		const replayWrites = [];
		const platform = mockPlatform();
		platform.replay = {
			publish(_platform, topic, event, data) {
				replayWrites.push({ topic, event, data });
				return { outcome: 'committed', persisted: true, broadcasted: false };
			}
		};
		const observed = [];
		__register('wh/bad-redact', live.stream('wh-bad-redact', async () => [], {
			merge: 'crud',
			replay: true,
			piiRedact: () => { throw new Error('redactor boom'); },
			onError: (err) => observed.push(err.message)
		}));
		const hookWithErr = live.webhook('wh-bad-redact', {
			verify: ({ body }) => JSON.parse(body),
			transform: (e) => ({ event: 'created', data: e })
		});

		const res1 = await hookWithErr.handle({
			body: JSON.stringify({ id: '1', token: 'secret' }),
			headers: {},
			platform
		});
		expect(res1).toEqual({ status: 200, body: 'OK' });
		expect(platform.published).toEqual([]);
		expect(replayWrites).toEqual([]);
		expect(observed).toEqual(['redactor boom']);

		// Without onError: still drops fail-closed and answers 200 OK without touching replay or wire.
		__register('wh/bad-redact-silent', live.stream('wh-bad-redact-silent', async () => [], {
			merge: 'crud',
			replay: true,
			piiRedact: () => { throw new Error('silent boom'); }
		}));
		const hookNoErr = live.webhook('wh-bad-redact-silent', {
			verify: ({ body }) => JSON.parse(body),
			transform: (e) => ({ event: 'created', data: e })
		});
		const res2 = await hookNoErr.handle({
			body: JSON.stringify({ id: '2', token: 'secret-2' }),
			headers: {},
			platform
		});
		expect(res2).toEqual({ status: 200, body: 'OK' });
		expect(platform.published).toEqual([]);
		expect(replayWrites).toEqual([]);
	});

	it('applies registered stream transform strictly before redaction and routes replay-eligible topics through replay.publish', async () => {
		const replayWrites = [];
		const platform = mockPlatform();
		platform.replay = {
			publish(_platform, topic, event, data) {
				replayWrites.push({ topic, event, data });
				return { outcome: 'committed', persisted: true, broadcasted: false };
			}
		};
		const ws = mockWs({ id: 'u1' });
		try {
			__register('wh/tr-replay', live.stream('wh-tr-replay', async () => [], {
				merge: 'crud',
				key: 'id',
				replay: true,
				// Reads a sensitive field (proving transform runs BEFORE redaction) and emits a new
				// sensitive field (proving redaction runs AFTER transform).
				transform: (row) => ({ id: row.id, amount: row.amount, sawRawFlag: Boolean(row.jwt), derived_secret: row.jwt }),
				piiRedact: true
			}));
			handleRpc(ws, toArrayBuffer({ rpc: 'wh/tr-replay', id: 's1', args: [], stream: true }), platform);
			await new Promise((r) => setTimeout(r, 20));

			const hook = live.webhook('wh-tr-replay', {
				verify: ({ body }) => JSON.parse(body),
				transform: (e) => ({ event: 'created', data: e })
			});
			const res = await hook.handle({
				body: JSON.stringify({ id: 'e1', amount: 50, jwt: 'top-secret' }),
				headers: {},
				platform
			});

			expect(res).toEqual({ status: 200, body: 'OK' });
			expect(replayWrites).toEqual([{
				topic: 'wh-tr-replay',
				event: 'created',
				data: { id: 'e1', amount: 50, sawRawFlag: true }
			}]);
			expect(replayWrites[0].data.jwt).toBeUndefined();
			expect(replayWrites[0].data.derived_secret).toBeUndefined();
			expect(platform.published).toEqual([]);
		} finally {
			close(ws, { platform });
		}
	});

	it('handles throwing stream transforms with onError (drop + 200) and without onError (reject) without publishing', async () => {
		const replayWrites = [];
		const platform = mockPlatform();
		platform.replay = {
			publish(_platform, topic, event, data) {
				replayWrites.push({ topic, event, data });
				return { outcome: 'committed', persisted: true, broadcasted: false };
			}
		};
		const observed = [];
		const ws = mockWs({ id: 'u1' });
		try {
			__register('wh/tr-err-handled', live.stream('wh-tr-err-handled', async () => [], {
				merge: 'crud',
				replay: true,
				transform: () => { throw new Error('transform failed'); },
				onError: (err, ctx, topic) => observed.push({ msg: err.message, ctx, topic })
			}));
			__register('wh/tr-err-unhandled', live.stream('wh-tr-err-unhandled', async () => [], {
				merge: 'crud',
				replay: true,
				transform: () => { throw new Error('unhandled transform'); }
			}));
			handleRpc(ws, toArrayBuffer({ rpc: 'wh/tr-err-handled', id: 's1', args: [], stream: true }), platform);
			handleRpc(ws, toArrayBuffer({ rpc: 'wh/tr-err-unhandled', id: 's2', args: [], stream: true }), platform);
			await new Promise((r) => setTimeout(r, 20));

			const handledHook = live.webhook('wh-tr-err-handled', {
				verify: ({ body }) => JSON.parse(body),
				transform: (e) => ({ event: 'created', data: e })
			});
			const res = await handledHook.handle({ body: JSON.stringify({ id: '1' }), headers: {}, platform });
			expect(res).toEqual({ status: 200, body: 'OK' });
			expect(observed).toEqual([{ msg: 'transform failed', ctx: null, topic: 'wh-tr-err-handled' }]);
			expect(replayWrites).toEqual([]);
			expect(platform.published).toEqual([]);

			const unhandledHook = live.webhook('wh-tr-err-unhandled', {
				verify: ({ body }) => JSON.parse(body),
				transform: (e) => ({ event: 'created', data: e })
			});
			await expect(unhandledHook.handle({ body: JSON.stringify({ id: '2' }), headers: {}, platform }))
				.rejects.toThrow('unhandled transform');
			expect(replayWrites).toEqual([]);
			expect(platform.published).toEqual([]);
		} finally {
			close(ws, { platform });
		}
	});

	it('redacts tenant factory webhook data before replay, delivery failure, and unbuffered publication', async () => {
		const replayWrites = [];
		let throwReplay = false;
		const platform = mockPlatform();
		platform.replay = {
			publish(_platform, topic, event, data) {
				if (throwReplay) {
					_platform.publish(topic, event, data, { seq: false });
					throw new Error('transport failed after delivering');
				}
				replayWrites.push({ topic, event, data });
				return { outcome: 'committed', persisted: true, broadcasted: false };
			}
		};

		// Dynamic factory stream with piiRedact + replay and ZERO active subscribers.
		__register('wh/dyn', live.stream((_ctx, id) => 'wh-dyn:' + id, async () => [], {
			merge: 'crud',
			replay: true,
			piiRedact: true
		}));

		// Tenant-qualified webhook topic matching the factory pattern.
		const tenantedHook = live.webhook('@t/acme/wh-dyn:42', {
			verify: ({ body }) => JSON.parse(body),
			transform: (e) => ({ event: 'created', data: e })
		});
		const res1 = await tenantedHook.handle({
			body: JSON.stringify({ id: 'd1', password: 'pw', ok: 1 }),
			headers: {},
			platform
		});
		expect(res1).toEqual({ status: 200, body: 'OK' });
		expect(replayWrites).toEqual([{
			topic: '@t/acme/wh-dyn:42',
			event: 'created',
			data: { id: 'd1', ok: 1 }
		}]);
		expect(platform.published).toEqual([]);

		throwReplay = true;
		await expect(tenantedHook.handle({
			body: JSON.stringify({ id: 'd2', api_token: 'tok', ok: 2 }),
			headers: {},
			platform
		})).rejects.toThrow('Replay publication was not confirmed');
		expect(platform.published).toHaveLength(1);
		expect(platform.published[0]).toMatchObject({
			topic: '@t/acme/wh-dyn:42',
			event: 'created',
			data: { id: 'd2', ok: 2 },
			options: { seq: false }
		});
		expect(platform.published[0].data.api_token).toBeUndefined();

		delete platform.replay;
		expect(await tenantedHook.handle({
			body: JSON.stringify({ id: 'd3', api_token: 'tok', ok: 3 }), headers: {}, platform
		})).toEqual({ status: 200, body: 'OK' });
		expect(platform.published).toHaveLength(2);
		expect(platform.published[1]).toMatchObject({
			topic: '@t/acme/wh-dyn:42', event: 'created', data: { id: 'd3', ok: 3 }, options: { seq: false }
		});
		expect(platform.published[1].data.api_token).toBeUndefined();
	});
});
