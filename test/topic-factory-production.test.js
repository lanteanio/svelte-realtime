import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';
import { toArrayBuffer } from './helpers/encode.js';
import realtime from '../src/vite.js';
import { _generateTypeDeclarations } from '../src/vite/codegen-types.js';

describe('topic factory production refusal, once-per-declaration reporting, and all surfaces', () => {
	let api, events, unsink, prevNodeEnv, serial = 0;

	beforeEach(async () => {
		prevNodeEnv = process.env.NODE_ENV;
		process.env.NODE_ENV = 'production';
		vi.resetModules();
		api = await import('../src/server.js');
		events = [];
		unsink = api.setOperationalEventSink((record) => { events.push(record); });
	});

	afterEach(() => {
		unsink?.();
		api._resetSmooth?.();
		api._setSmoothRuntime?.(null);
		if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = prevNodeEnv;
		vi.restoreAllMocks();
	});

	async function sendRpc(ws, platform, path, args = [], stream = true) {
		const id = 'r' + ++serial;
		const payload = stream ? { rpc: path, id, args, stream: true } : { rpc: path, id, args };
		api.handleRpc(ws, toArrayBuffer(payload), platform);
		await vi.waitFor(() => {
			expect(platform.sent.find((f) => f.event === id && f.data?.attach !== true)).toBeDefined();
		}, { interval: 5 });
		return platform.sent.find((f) => f.event === id && f.data?.attach !== true).data;
	}

	const faultReports = (path) => events.filter(
		(e) => e.event === 'rpc.execution.non-live-error' && (!path || e.attributes?.path === path)
	);

	it('refuses [object Object], returned ctx, undefined, and NaN segments in production and reports once per declaration with accurate messages', async () => {
		api.__register('prod/obj', api.live.stream((id) => 'feed:' + id, async () => []));
		api.__register('prod/retctx', api.live.stream((id) => id, async () => []));
		api.__register('prod/destr', api.live.stream(({ roomId }) => 'room:' + roomId, async () => []));
		api.__register('prod/nan', api.live.stream((id) => 'b:' + Number(id), async () => []));

		const platform = mockPlatform();
		const ws = mockWs({ id: 'u1' });

		// 1. [object Object]
		expect(await sendRpc(ws, platform, 'prod/obj', ['news'])).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		expect(await sendRpc(ws, platform, 'prod/obj', ['sports'])).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		const objReports = faultReports('prod/obj');
		expect(objReports).toHaveLength(1);
		expect(objReports[0].attributes.error.message).toContain('REALTIME-ERR-TOPIC-FACTORY-CTX');
		expect(objReports[0].attributes.error.message).toContain('A topic factory resolved an invalid topic');
		expect(objReports[0].attributes.error.message).toContain('"[object Object]"');

		// 2. Returned ctx directly (message must NOT say "[object Object]")
		expect(await sendRpc(ws, platform, 'prod/retctx', ['r1'])).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		expect(await sendRpc(ws, platform, 'prod/retctx', ['r2'])).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		const ctxReports = faultReports('prod/retctx');
		expect(ctxReports).toHaveLength(1);
		expect(ctxReports[0].attributes.error.message).toContain('REALTIME-ERR-TOPIC-FACTORY-CTX');
		expect(ctxReports[0].attributes.error.message).toContain('returned ctx instead of a string');
		expect(ctxReports[0].attributes.error.message).not.toContain('[object Object]');

		// 3. Standalone undefined segment (both empty args from generated client and object arg from custom client)
		expect(await sendRpc(ws, platform, 'prod/destr', [])).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		expect(await sendRpc(ws, platform, 'prod/destr', [{ roomId: 'abc' }])).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		const undefReports = faultReports('prod/destr');
		expect(undefReports).toHaveLength(1);
		expect(undefReports[0].attributes.error.message).toContain('REALTIME-ERR-TOPIC-FACTORY-CTX');
		expect(undefReports[0].attributes.error.message).toContain('"undefined" segment');
		expect(undefReports[0].attributes.error.message).not.toContain('[object Object]');

		// 4. Standalone NaN segment (numeric, string, empty, and non-numeric args on 1-param factory)
		expect(await sendRpc(ws, platform, 'prod/nan', [42])).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		expect(await sendRpc(ws, platform, 'prod/nan', ['42'])).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		expect(await sendRpc(ws, platform, 'prod/nan', [])).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		expect(await sendRpc(ws, platform, 'prod/nan', ['abc'])).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		const nanReports = faultReports('prod/nan');
		expect(nanReports).toHaveLength(1);
		expect(nanReports[0].attributes.error.message).toContain('REALTIME-ERR-TOPIC-FACTORY-CTX');
		expect(nanReports[0].attributes.error.message).toContain('"NaN" segment');
		expect(nanReports[0].attributes.error.message).not.toContain('[object Object]');
	});

	it('does not lose the once-per-declaration fault report when .load() runs before the first WebSocket subscribe (including nested room sub-streams)', async () => {
		const stream = api.live.stream(({ roomId }) => 'room:' + roomId, async () => ['loaded']);
		const room = api.live.room({
			topic: ({ roomId }) => 'rsub:' + roomId,
			init: async () => ['room-data'],
			cursors: true
		});
		api.__register('prod/loadfirst', stream);
		api.__register('prod/roomload/__data', room.__dataStream);
		api.__register('prod/roomload/__cursors', room.__cursorStream);

		const loaded = await api.__directCall('prod/loadfirst', [], { user: { id: 'u1' } });
		expect(loaded).toEqual(['loaded']);
		expect(faultReports('prod/loadfirst')).toEqual([]);

		// Room cursor sub-stream wraps topicFn in a nested _callTopicFn call; .load() must not consume the report.
		const cursorLoaded = await api.__directCall('prod/roomload/__cursors', [], { user: { id: 'u1' } });
		expect(cursorLoaded).toEqual([]);
		expect(faultReports('prod/roomload/__cursors')).toEqual([]);

		const platform = mockPlatform();
		const ws = mockWs({ id: 'u1' });
		expect(await sendRpc(ws, platform, 'prod/loadfirst', [])).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		expect(faultReports('prod/loadfirst')).toHaveLength(1);
		expect(faultReports('prod/loadfirst')[0].attributes.error.message).toContain('REALTIME-ERR-TOPIC-FACTORY-CTX');

		expect(await sendRpc(ws, platform, 'prod/roomload/__data', [])).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		expect(faultReports('prod/roomload/__data')).toHaveLength(1);
		expect(faultReports('prod/roomload/__data')[0].attributes.error.message).toContain('REALTIME-ERR-TOPIC-FACTORY-CTX');
	});

	it.each(['presence', 'owner'])('preserves the WebSocket fault report after .load() runs the %s loader', async (part) => {
		const room = api.live.room({
			topic: ({ roomId }) => 'room:' + roomId,
			init: async () => [],
			presence: ctx => ({ id: ctx.user.id }),
			owner: true
		});
		const path = 'load/__' + part;
		api.__register(path, part === 'owner' ? room.__ownerStream : room.__presenceStream);
		// Unlike cursors, these loaders need the actual data topic to read their snapshot.
		await expect(api.__directCall(path, [], { user: { id: 'u1' } })).rejects.toThrow();
		expect(faultReports(path)).toEqual([]);
		const platform = mockPlatform(), ws = mockWs({ id: 'u1' });
		for (let i = 0; i < 2; i++) {
			expect(await sendRpc(ws, platform, path)).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		}
		expect(faultReports(path)).toHaveLength(1);
		expect(faultReports(path)[0].attributes.error.message).toContain('REALTIME-ERR-TOPIC-FACTORY-CTX');
	});

	it('attributes rest/default ctx-first factories to client INVALID_REQUEST and 1-param factories with object args to server fault', async () => {
		api.__register('rest/undef', api.live.stream((ctx, ...parts) => 'path:' + parts[0], async () => []));
		api.__register('rest/obj', api.live.stream((ctx, ...parts) => 'room:' + parts[0]?.id, async () => []));
		api.__register('rest/nan', api.live.stream((ctx, ...parts) => 'b:' + Number(parts[0]), async () => []));
		api.__register('rest/allargs', api.live.stream((...args) => 'room:' + args[1], async () => []));
		api.__register('rest/allnan', api.live.stream((...args) => 'b:' + Number(args[1]), async () => []));
		api.__register('def/destr-undef', api.live.stream(({ user } = {}, roomId) => 'room:' + roomId, async () => []));
		api.__register('def/destr-nan', api.live.stream(({ user } = {}, id) => 'b:' + Number(id), async () => []));
		api.__register('def/opts', api.live.stream((ctx, opts = {}) => 'room:' + opts.id, async () => []));
		api.__register('def/num', api.live.stream((ctx, id = 'x') => 'b:' + Number(id), async () => []));
		api.__register('legacy/one-obj', api.live.stream((id) => 'feed:' + id, async () => []));

		const platform = mockPlatform();
		const ws = mockWs({ id: 'u1' });

		// Valid ctx-first rest/default factories with missing or malformed client args -> INVALID_REQUEST, 0 server reports.
		expect(await sendRpc(ws, platform, 'rest/undef', [])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(await sendRpc(ws, platform, 'rest/obj', [{}])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(await sendRpc(ws, platform, 'rest/nan', ['abc'])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(await sendRpc(ws, platform, 'rest/allargs', [])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(await sendRpc(ws, platform, 'rest/allnan', ['abc'])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(await sendRpc(ws, platform, 'def/destr-undef', [])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(await sendRpc(ws, platform, 'def/destr-nan', ['abc'])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(await sendRpc(ws, platform, 'def/opts', [{}])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(await sendRpc(ws, platform, 'def/num', ['abc'])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(faultReports()).toEqual([]);

		// Broken 1-param factory cannot read client args, so even an object client arg is a server fault.
		expect(await sendRpc(ws, platform, 'legacy/one-obj', [{ id: 'x' }])).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		expect(faultReports('legacy/one-obj')).toHaveLength(1);
		expect(faultReports('legacy/one-obj')[0].attributes.error.message).toContain('REALTIME-ERR-TOPIC-FACTORY-CTX');
	});

	it('refuses invalid topic factories across channel, room, multiplayer, doc, and smooth with a surface-agnostic message', async () => {
		api._setSmoothRuntime({
			SMOOTH_TOPIC_PREFIX: '__smooth:',
			features: { ingressBind: true },
			SMOOTH_COMMAND_CAPABILITY: 'smooth.command:1',
			decodeSmoothCommandBatch: (x) => x,
			registerIngress() {},
			createSmoothWireCodec: () => ({ encode: (v) => v, decode: (v) => v }),
			createSmoothAuthority: ({ initial }) => ({
				size: 0,
				get: () => undefined,
				ensure: (_k, _ws, init) => ({ state: init ?? initial, lastAckedId: 0 }),
				catalog: () => [],
				remove: () => false,
				removeWs: () => [],
				enqueue: () => false,
				drain: () => ({ updates: [], acks: [], events: [], idle: true })
			})
		});

		const ch = api.live.channel(({ docId }) => 'ch:' + docId, { merge: 'set' });
		const room = api.live.room({
			topic: (id) => 'room:' + id,
			init: async () => [],
			presence: (ctx) => ({ id: ctx.user.id })
		});
		const mp = api.live.multiplayer({ topic: (id) => 'mp:' + id, init: async () => [], cursors: true });
		const doc = api.live.doc({ topic: (id) => 'doc:' + Number(id) });
		const sm = api.live.smooth({
			topic: ({ roomId }) => 'sm:' + roomId,
			tickMs: 50,
			initial: { x: 0 },
			apply: (s) => s
		});

		api.__register('surf/ch', ch);
		api.__register('surf/room/__data', room.__dataStream);
		api.__register('surf/room/__presence', room.__presenceStream);
		api.__register('surf/mp/__data', mp.__dataStream);
		api.__register('surf/doc/__doc/sync', doc.__docSync);
		api.__register('surf/sm/__smooth/sync', sm.__smoothSync);

		const platform = mockPlatform();
		const ws = mockWs({ id: 'u1' });

		// Channel
		expect(await sendRpc(ws, platform, 'surf/ch', [{ docId: 'd1' }], true)).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		expect(faultReports('surf/ch')).toHaveLength(1);

		// Room (data + presence share the same topicFn, so reported once across both)
		expect(await sendRpc(ws, platform, 'surf/room/__data', ['r1'], true)).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		expect(await sendRpc(ws, platform, 'surf/room/__presence', ['r1'], true)).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		expect(faultReports('surf/room/__data')).toHaveLength(1);
		expect(faultReports('surf/room/__presence')).toHaveLength(0);
		expect(faultReports('surf/room/__data')[0].attributes.error.message).not.toContain('stream or channel');

		// Multiplayer
		expect(await sendRpc(ws, platform, 'surf/mp/__data', ['m1'], true)).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		expect(faultReports('surf/mp/__data')).toHaveLength(1);
		expect(faultReports('surf/mp/__data')[0].attributes.error.message).toContain('REALTIME-ERR-TOPIC-FACTORY-CTX');

		// Doc
		expect(await sendRpc(ws, platform, 'surf/doc/__doc/sync', [7], false)).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		expect(await sendRpc(ws, platform, 'surf/doc/__doc/sync', [8], false)).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		expect(faultReports('surf/doc/__doc/sync')).toHaveLength(1);
		expect(faultReports('surf/doc/__doc/sync')[0].attributes.error.message).toContain('"NaN" segment');

		// Smooth
		expect(await sendRpc(ws, platform, 'surf/sm/__smooth/sync', [{ roomId: 's1' }], false)).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		expect(await sendRpc(ws, platform, 'surf/sm/__smooth/sync', [{ roomId: 's2' }], false)).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		expect(faultReports('surf/sm/__smooth/sync')).toHaveLength(1);
		expect(faultReports('surf/sm/__smooth/sync')[0].attributes.error.message).toContain('"undefined" segment');
	});

	it('blames client arguments with INVALID_REQUEST (no server fault report) when a valid ctx-first factory gets bad input', async () => {
		api.__register('client/room', api.live.stream((ctx, roomId) => 'room:' + roomId, async () => []));
		api.__register('client/opts', api.live.stream((ctx, opts) => 'room:' + opts?.id, async () => []));
		api.__register('client/num', api.live.stream((ctx, id) => 'b:' + Number(id), async () => []));
		api.__register('client/parse', api.live.stream((ctx, id) => 'b:' + parseInt(id, 10), async () => []));

		const platform = mockPlatform();
		const ws = mockWs({ id: 'u1' });

		// Missing required arg, explicit undefined, string 'undefined', object, '[object Object]'
		expect(await sendRpc(ws, platform, 'client/room', [])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(await sendRpc(ws, platform, 'client/room', ['undefined'])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(await sendRpc(ws, platform, 'client/room', [{ x: 1 }])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(await sendRpc(ws, platform, 'client/room', ['[object Object]'])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(await sendRpc(ws, platform, 'client/opts', [{}])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });

		// NaN from missing arg, non-numeric string, 'NaN', empty string, null
		expect(await sendRpc(ws, platform, 'client/num', [])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(await sendRpc(ws, platform, 'client/num', ['not-a-number'])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(await sendRpc(ws, platform, 'client/num', ['NaN'])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(await sendRpc(ws, platform, 'client/parse', [''])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(await sendRpc(ws, platform, 'client/parse', [null])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });

		expect(faultReports()).toEqual([]);

		// Valid calls still succeed
		expect(await sendRpc(ws, platform, 'client/room', ['lobby'])).toMatchObject({ ok: true, topic: 'room:lobby' });
		expect(await sendRpc(ws, platform, 'client/num', [42])).toMatchObject({ ok: true, topic: 'b:42' });
	});

	it('serves client text that carries undefined or NaN and refuses a segment outside it', async () => {
		api.__register('text/room', api.live.stream((ctx, slug) => 'room:' + slug, async () => []));
		api.__register('text/pair', api.live.stream((ctx, slug, id) => slug + ':' + Number(id), async () => []));
		api.__register('text/two', api.live.stream((ctx, a, b) => a + ':' + b, async () => []));
		api.__register('text/org', api.live.stream((ctx, slug) => 'org:' + ctx.user.orgId + ':' + slug, async () => []));
		const platform = mockPlatform();
		const ws = mockWs({ id: 'u1' });

		expect(await sendRpc(ws, platform, 'text/room', ['NaN-killer'])).toMatchObject({ ok: true, topic: 'room:NaN-killer' });
		expect(await sendRpc(ws, platform, 'text/room', ['undefined-behavior'])).toMatchObject({ ok: true, topic: 'room:undefined-behavior' });
		expect(await sendRpc(ws, platform, 'text/two', ['NaN-x', 'abc'])).toMatchObject({ ok: true, topic: 'NaN-x:abc' });
		expect(await sendRpc(ws, platform, 'text/pair', ['NaN-x', '7'])).toMatchObject({ ok: true, topic: 'NaN-x:7' });
		// A loader-only argument after the carrier is not judged.
		expect(await sendRpc(ws, platform, 'text/room', ['NaN-killer', 'newest'])).toMatchObject({ ok: true, topic: 'room:NaN-killer' });
		// Additional loader arguments never change the topic.
		expect(await sendRpc(ws, platform, 'text/room', ['NaN-killer', 'NaN-a', 'NaN-b', 'NaN-c', 'NaN-d'])).toMatchObject({ ok: true, topic: 'room:NaN-killer' });

		// A segment left outside the carriers gets the strict rules.
		expect(await sendRpc(ws, platform, 'text/room', ['NaN'])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(await sendRpc(ws, platform, 'text/room', [' undefined '])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(await sendRpc(ws, platform, 'text/pair', ['NaN-x', {}])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(await sendRpc(ws, platform, 'text/pair', ['NaN-x', 'x'])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(await sendRpc(ws, platform, 'text/pair', ['NaN-x', 'NaN-x'])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(await sendRpc(ws, platform, 'text/two', ['undefined-x', 'undefined'])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(faultReports()).toEqual([]);

		// A missing context field next to client text is still the factory's fault.
		expect(await sendRpc(ws, platform, 'text/org', ['undefined-x'])).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		expect(await sendRpc(ws, platform, 'text/org', ['lobby'])).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		expect(faultReports('text/org')).toHaveLength(1);
	});

	it('refuses converted NaN and missing fields even when an unused argument matches the suffix or entire topic', async () => {
		const platform = mockPlatform(), ws = mockWs({ id: 'u1' });
		const load = vi.fn(async () => []);
		api.__register('carrier/number', api.live.stream((ctx, slug, id) => slug + ':' + Number(id), load));
		api.__register('carrier/field', api.live.stream((ctx, slug, opts, unused) => `${slug}:${opts.id}`, async () => load()));
		for (const args of [['NaN-x', 'abc', 'NaN-x:NaN'], ['NaN-x', 'abc', ':NaN'], ['home', 'abc', 'home:NaN']]) {
			expect(await sendRpc(ws, platform, 'carrier/number', args), JSON.stringify(args)).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		}
		for (const text of ['undefined-x:undefined', ':undefined']) {
			expect(await sendRpc(ws, platform, 'carrier/field', ['undefined-x', {}, text])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		}
		expect(load).not.toHaveBeenCalled();
		expect(ws.getTopics()).toEqual([]);
		expect(faultReports()).toEqual([]);
		expect(await sendRpc(ws, platform, 'carrier/number', ['NaN-x', '7', 'NaN-x:NaN'])).toMatchObject({ ok: true, topic: 'NaN-x:7' });
		expect(load).toHaveBeenCalledTimes(1);
	});

	it('checks a computed suffix independently of a literal slug and loader-only arguments', async () => {
		const platform = mockPlatform(), ws = mockWs({ id: 'u1' });
		const load = vi.fn(async () => []);
		api.__register('carrier/computed', api.live.stream((ctx, slug, opts, key) => slug + ':' + opts[key], load));
		for (const args of [
			['home', {}, 'id', 'home:undefined'],
			['why-is-my-variable-undefined', {}, 'id', ':undefined']
		]) {
			expect(await sendRpc(ws, platform, 'carrier/computed', args), JSON.stringify(args)).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		}
		expect(load).not.toHaveBeenCalled();
		expect(ws.getTopics()).toEqual([]);
		expect(faultReports()).toEqual([]);
		const valid = ['why-is-my-variable-undefined', { id: '42' }, 'id', ':undefined'];
		expect(await sendRpc(ws, platform, 'carrier/computed', valid)).toMatchObject({ ok: true, topic: 'why-is-my-variable-undefined:42' });
		expect(load).toHaveBeenCalledTimes(1);
	});

	it('preserves literal names across concatenation, template literals and destructured context', async () => {
		const platform = mockPlatform(), ws = mockWs({ id: 'u1', name: 'NaN' });
		api.__register('names/plain', api.live.stream(ctx => 'inbox:' + ctx.user.name, async () => []));
		api.__register('names/template', api.live.stream((ctx) => `mail:${ctx.user.name}`, async () => []));
		api.__register('names/binding', api.live.channel(({ user }) => 'user:' + user.name));
		api.__register('names/function', api.live.channel(function inbox(c) { return `inbox:${c.user.name}:${c.user.name}`; }));
		api.__register('names/slug', api.live.channel((ctx, slug) => `answers:${slug}`));
		expect(await sendRpc(ws, platform, 'names/plain')).toMatchObject({ ok: true, topic: 'inbox:NaN' });
		expect(await sendRpc(ws, platform, 'names/template')).toMatchObject({ ok: true, topic: 'mail:NaN' });
		expect(await sendRpc(ws, platform, 'names/binding')).toMatchObject({ ok: true, topic: 'user:NaN' });
		expect(await sendRpc(ws, platform, 'names/function')).toMatchObject({ ok: true, topic: 'inbox:NaN:NaN' });
		for (const slug of ['why-is-my-variable-undefined', 'NaN-killer']) {
			expect(await sendRpc(ws, platform, 'names/slug', [slug])).toMatchObject({ ok: true, topic: 'answers:' + slug });
		}
		expect(faultReports()).toEqual([]);
	});

	it('attributes invalid context fields and coerced ctx to the declaration regardless of client input', async () => {
		const platform = mockPlatform(), ws = mockWs({ id: 'u1', orgId: null });
		api.__register('context/plain', api.live.channel(ctx => 'org:' + ctx.user.orgId));
		api.__register('context/template', api.live.channel(ctx => `org:${ctx.user.orgId}`));
		api.__register('context/legacy', api.live.channel((roomId, view) => 'room:' + roomId));
		for (const path of ['context/plain', 'context/template', 'context/legacy']) {
			expect(await sendRpc(ws, platform, path, [{ id: 'x' }])).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
			const reports = faultReports(path);
			expect(reports).toHaveLength(1);
			const message = reports[0].attributes.error.message;
			expect(message).toContain('REALTIME-ERR-TOPIC-FACTORY-CTX');
			if (path !== 'context/legacy') {
				expect(message).toContain('null');
				expect(message).not.toContain('the first argument of a topic factory is ctx');
			}
		}
		expect(ws.getTopics()).toEqual([]);
	});

	it('reports a null field independently of legitimate context text and reads accessor properties once', async () => {
		const platform = mockPlatform();
		const read = vi.fn(() => 'NaN');
		const ws = mockWs({ id: 'u1', name: 'NaN', orgId: null, profile: { get slug() { return read(); } } });
		api.__register('context/mixed', api.live.channel(ctx => `${ctx.user.name}:${ctx.user.orgId}`));
		api.__register('context/accessor', api.live.channel(ctx => `user:${ctx.user.profile.slug}`));
		expect(await sendRpc(ws, platform, 'context/mixed')).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		expect(faultReports('context/mixed')[0].attributes.error.message).toContain('null');
		expect(await sendRpc(ws, platform, 'context/accessor')).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		expect(read).toHaveBeenCalledTimes(1);
	});

	it('allows the same literal names on room data, presence, owner, cursors and multiplayer reactions', async () => {
		const platform = mockPlatform(), ws = mockWs({ id: 'u1', name: 'NaN' });
		const room = api.live.multiplayer({
			topic: (ctx, slug) => `room:${ctx.user.name}:${slug}`,
			topicArgs: 1, init: async () => [], presence: ctx => ({ id: ctx.user.id }),
			cursors: true, owner: true, reactions: true
		});
		const streams = {
			data: room.__dataStream, presence: room.__presenceStream, owner: room.__ownerStream,
			cursors: room.__cursorStream, reactions: room.__reactionStream
		};
		for (const [part, stream] of Object.entries(streams)) api.__register('room/__' + part, stream);
		for (const slug of ['NaN-killer', 'why-is-my-variable-undefined']) {
			for (const part of Object.keys(streams)) {
				const topic = 'room:NaN:' + slug + (part === 'data' ? '' : ':' + part);
				expect(await sendRpc(ws, platform, 'room/__' + part, [slug])).toMatchObject({ ok: true, topic });
				expect(ws.isSubscribed(topic)).toBe(true);
			}
		}
		expect(faultReports()).toEqual([]);
	});

	it('checks tagged substitutions before conversion without rerunning the factory', async () => {
		const platform = mockPlatform(), ws = mockWs({ id: 'u1', name: 'undefined' });
		let calls = 0;
		api.__register('tag/args', api.live.stream((ctx, slug, id) => {
			calls++;
			const name = ctx.user.name;
			return api.live.topic`topics:${name}:${name}:${slug}:${Number(id)}:${false}`;
		}, async () => []));
		const before = calls;
		expect(await sendRpc(ws, platform, 'tag/args', ['NaN-x', '7'])).toMatchObject({
			ok: true, topic: 'topics:undefined:undefined:NaN-x:7:false'
		});
		expect(calls - before).toBe(1);
		for (const args of [['NaN-x', 'abc', ':NaN'], ['slug', 'Infinity'], [{}, 7], [null, 7], []]) {
			expect(await sendRpc(ws, platform, 'tag/args', args)).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		}
		expect(faultReports()).toEqual([]);
		api.__register('tag/field', api.live.channel(ctx => api.live.topic`team:${ctx.user.name}:${ctx.user.team}`));
		for (let i = 0; i < 2; i++) {
			expect(await sendRpc(ws, platform, 'tag/field')).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		}
		const reports = faultReports('tag/field');
		expect(reports).toHaveLength(1);
		expect(reports[0].attributes.error.message).toContain('REALTIME-ERR-TOPIC-FACTORY-CTX');
		expect(reports[0].attributes.error.message).not.toContain('the first argument of a topic factory is ctx');
	});

	it('keeps direct segments through method syntax, unused bindings and minified string literals', async () => {
		const ws = mockWs({ id: 'u1', org: null }), platform = mockPlatform();
		const forms = [
			{ topic(ctx, slug) { return 'room:' + slug; } }.topic,
			(e, t) => `room:` + t,
			(ctx, slug = 'default') => 'room:' + slug,
			(ctx, slug, ...other) => 'room:' + slug,
			(ctx, slug, extra = 1) => 'room:' + slug
		];
		for (const [i, factory] of forms.entries()) {
			const path = 'forms/' + i;
			api.__register(path, api.live.channel(factory));
			expect(await sendRpc(ws, platform, path, ['NaN-killer']), path).toMatchObject({ ok: true, topic: 'room:NaN-killer' });
		}
		const invalid = [
			{ topic(ctx) { return 'room:' + ctx.user.org; } }.topic,
			(e, t) => `room:` + t + `:` + e.user.org,
			ctx => 'room:' + ctx.user['org'],
			ctx => 'room:' + String(ctx.user.org),
			(ctx, slug) => api.live.topic`room:${ctx.user.org}:${slug}`,
			() => 'room:undefined'
		];
		for (const [i, factory] of invalid.entries()) {
			const path = 'invalid/' + i;
			api.__register(path, api.live.channel(factory));
			expect(await sendRpc(ws, platform, path, ['ok']), path).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
			expect(faultReports(path)).toHaveLength(1);
		}
	});

	it('shares a validated helper between topic factories and publishers', async () => {
		const ws = mockWs({ id: 'u1' }), platform = mockPlatform();
		const wrap = slug => 'room:' + slug;
		const topics = api.defineTopics({ room: slug => api.live.topic`room:${slug}` });
		api.__register('helper/plain', api.live.channel((ctx, slug) => wrap(slug)));
		api.__register('helper/tag', api.live.channel((ctx, slug) => topics.room(slug)));
		expect(await sendRpc(ws, platform, 'helper/plain', ['NaN-killer'])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
		expect(await sendRpc(ws, platform, 'helper/tag', ['NaN-killer'])).toMatchObject({ ok: true, topic: topics.room('NaN-killer').text });
		expect(topics.__patterns.room).toBe('room:{arg0}');
		expect(() => topics.room(null).text).toThrow(/Invalid live.topic/);
		api.__register('helper/suffix', api.live.channel((ctx, id, slug) => `${Number(id)}:${slug}`));
		expect(await sendRpc(ws, platform, 'helper/suffix', [7, 'NaN-killer'])).toMatchObject({ ok: true, topic: '7:NaN-killer' });
		expect(await sendRpc(ws, platform, 'helper/suffix', ['bad', 'NaN-killer', 'NaN:NaN-killer'])).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
	});

	it('allows valid topics containing benign substrings like banana, my_undefined_stream, or NaN2', async () => {
		api.__register('benign/topic', api.live.stream((ctx, slug) => slug, async () => ['ok']));
		const platform = mockPlatform();
		const ws = mockWs({ id: 'u1' });

		for (const slug of ['banana:1', 'BaNaNa:2', 'my_undefined_stream:1', 'undefinedness:1', 'finance:NaN2', 'NaN_key:3']) {
			expect(await sendRpc(ws, platform, 'benign/topic', [slug])).toMatchObject({ ok: true, topic: slug });
		}
		expect(faultReports()).toEqual([]);
	});
});

describe('Vite plugin topic-factory and live.derived export shapes', () => {
	let dir;

	afterEach(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
		dir = null;
	});

	it('emits static stores for 1-param non-ctx-named stream factories and dynamic factories for ctx-named live.derived source factories', () => {
		dir = mkdtempSync(join(tmpdir(), 'realtime-topic-shapes-'));
		writeFileSync(join(dir, 'shapes.ts'), [
			"import { live } from 'svelte-realtime/server';",
			"export const byAlias = live.stream((c) => 'inbox:' + c.user.id, async (ctx): Promise<string[]> => []);",
			"export const byDestr = live.stream(({ user }) => 'inbox:' + user.id, async (ctx): Promise<string[]> => []);",
			"export const derivedCtxName = live.derived((ctx: string) => ['src:' + ctx], async (liveCtx, ctx: string): Promise<string> => ctx);"
		].join('\n'));

		const plugin = realtime({ dir });
		plugin.configResolved?.({ root: dir, command: 'build', mode: 'production', ssr: {} });
		const client = plugin.load('\0live:shapes', { ssr: false });
		const ssr = plugin.load('\0live:shapes', { ssr: true });
		const dts = _generateTypeDeclarations(dir, 'src/live');

		// Single-param stream factories (even not named ctx) generate plain stores, not callable factories.
		expect(client).toContain('export const byAlias = __stream("shapes/byAlias"');
		expect(client).not.toMatch(/byAlias = __stream\([^)]+,\s*true\)/);
		expect(client).toContain('export const byDestr = __stream("shapes/byDestr"');
		expect(client).not.toMatch(/byDestr = __stream\([^)]+,\s*true\)/);
		expect(ssr).toContain('const _byAlias = stream("shapes/byAlias")');
		expect(ssr).toContain('const _byDestr = stream("shapes/byDestr")');
		expect(dts).toContain('export const byAlias: $Client.StreamStore<$Server.StreamValue<__Live["byAlias"]> | undefined> & { load<Args extends any[] | []>(');
		expect(dts).toContain('export const byDestr: $Client.StreamStore<$Server.StreamValue<__Live["byDestr"]> | undefined> & { load<Args extends any[] | []>(');

		// live.derived source factory receives client args alone, so a param named ctx stays a client arg.
		expect(client).toMatch(/export const derivedCtxName = __stream\("shapes\/derivedCtxName",[^;]+,\s*true\);/);
		expect(ssr).toContain('const _derivedCtxName = factory("shapes/derivedCtxName")');
		expect(dts).toContain('export const derivedCtxName: ((...args: $Server.StreamClientArgs<__Live["derivedCtxName"]>) => $Client.StreamStore<$Server.StreamValue<__Live["derivedCtxName"]> | undefined>) & { load<Args extends any[] | []>(');
	});
});
