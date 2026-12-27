import { afterEach, beforeEach, expect, it } from 'vitest';
import {
	live, close, handleRpc, onError, unsubscribe, __register, __registerDerived, _activateDerived, _beginHmrReload, _prepareHmr, _restoreHmr, _unregisterForTest
} from '../src/server.js';
import { state, _derivedBySource, _dynamicDerivedByFn, _openDerived, _watchedTopics } from '../src/server/state.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';
import { toArrayBuffer } from './helpers/encode.js';

const PATH = 'stats/view';
let platform, sockets, calls = 0;

beforeEach(() => {
	platform = mockPlatform();
	sockets = [];
	_activateDerived(platform);
});

afterEach(async () => {
	for (const ws of sockets) close(ws, { platform });
	await settle();
	expect(left()).toEqual([]);
	expect(_derivedBySource.size).toBe(0);
	expect(_watchedTopics.size).toBe(0);
	_unregisterForTest(PATH, 'derived');
	_unregisterForTest(PATH, 'live');
	_prepareHmr();
	expect(_openDerived.size).toBe(0);
	onError(null);
	state.derivedPlatform = null;
});

const settle = () => new Promise(done => setTimeout(done, 10));
const left = () => [...new Set(_dynamicDerivedByFn.values())].flatMap(entry => [...entry.instances.keys()]);
const register = fn => { __register(PATH, fn); __registerDerived(PATH, fn); };
const declare = (value, topic = 'orders', options = undefined) => live.derived(id => [topic + ':' + id], () => value, options);

async function open(ws = mockWs({ id: 'ada', role: 'admin' }), id = '1') {
	if (!sockets.includes(ws)) sockets.push(ws);
	const event = 'open-' + ++calls;
	handleRpc(ws, toArrayBuffer({ rpc: PATH, id: event, args: [id], stream: true }), platform);
	await expect.poll(() => platform.sent.find(f => f.event === event)?.data).toMatchObject({ ok: true });
	platform.published.length = 0;
	return { ws, topic: platform.sent.find(f => f.event === event).data.topic };
}

const shown = view => platform.published.filter(f => f.topic === view.topic).map(f => f.data);
async function publish(topic) {
	platform.published.length = 0;
	platform.publish(topic, 'set', {});
	await settle();
}

it('loads the new module without waiting for a call', async () => {
	register(declare('old'));
	const view = await open();
	_prepareHmr();
	const load = fn => Object.assign(async () => fn, { __lazy: true });
	const fresh = declare('new');
	__register(PATH, load(fresh));
	__registerDerived(PATH, load(fresh));
	await expect.poll(() => shown(view)).toEqual(['new']);
	await publish('orders:1');
	expect(shown(view)).toEqual(['new']);
});

it('loads the new module after a reload that took too long to wait for', async () => {
	register(declare('old'));
	const view = await open();
	const finish = _beginHmrReload(20);
	_prepareHmr();
	await new Promise(done => setTimeout(done, 40));
	const fresh = Object.assign(async () => declare('new'), { __lazy: true });
	__register(PATH, fresh);
	__registerDerived(PATH, fresh);
	await settle();
	expect(shown(view)).toEqual([]);
	finish();
	await expect.poll(() => shown(view)).toEqual(['new']);
});

it('shows a repaired function after several saves of one that hangs', async () => {
	register(declare('old'));
	const view = await open();
	const hung = [];
	for (let i = 0; i < 3; i++) {
		_prepareHmr();
		register(live.derived(id => ['orders:' + id], () => new Promise(done => { hung.push(done); })));
		await settle();
	}
	expect(hung).toHaveLength(3);
	_prepareHmr();
	register(declare('fixed'));
	await settle();
	expect(shown(view)).toEqual(['fixed']);
	for (const done of hung) done('late');
	await publish('orders:1');
	expect(shown(view)).toEqual(['fixed']);
	const [instance] = _derivedBySource.get('orders:1');
	expect(instance.abandoned).toBe(0);
	expect(left()).toEqual([view.topic]);
});

it('remembers only the functions that pages subscribed with', async () => {
	register(declare('old'));
	const first = await open();
	for (let i = 0; i < 20; i++) {
		_prepareHmr();
		register(declare(i));
	}
	await open(mockWs({ id: 'ada', role: 'admin' }));
	expect(_dynamicDerivedByFn.size).toBe(2);
	close(first.ws, { platform });
	await publish('orders:1');
	expect(shown(first)).toEqual([19]);
});

it('keeps a view when its stream registers twice', async () => {
	const fn = declare('old');
	register(fn);
	const view = await open();
	register(fn);
	await publish('orders:1');
	expect(shown(view)).toEqual(['old']);
	expect(left()).toEqual([view.topic]);
});

it('forgets a function without viewers when another one replaces it', () => {
	for (let i = 0; i < 3; i++) register(declare(i));
	expect(_dynamicDerivedByFn.size).toBe(1);
});

it('leaves nothing behind when the view closes before its stream registers again', async () => {
	register(declare('old'));
	const view = await open();
	_prepareHmr();
	close(view.ws, { platform });
	await settle();
	register(declare('new'));
	await publish('orders:1');
	expect(shown(view)).toEqual([]);
	expect(left()).toEqual([]);
});

it('applies the options of the new declaration', async () => {
	register(declare([{ id: 1 }]));
	const view = await open();
	_prepareHmr();
	register(declare([{ id: 2 }], 'orders', { merge: 'crud', debounce: 40 }));
	await settle();
	expect(shown(view)).toEqual([]);
	await new Promise(done => setTimeout(done, 50));
	expect(platform.published.filter(f => f.topic === view.topic)).toMatchObject([{ event: 'refreshed', data: [{ id: 2 }] }]);
});

it('ends a view that the new scope does not cover', async () => {
	register(declare('old', 'orders', { scopeKey: ctx => ctx.user.id }));
	const view = await open();
	const twice = await open(view.ws);
	expect(twice.topic).toBe(view.topic);
	_prepareHmr();
	register(declare('new', 'orders', { scopeKey: ctx => ctx.user.role }));
	await settle();
	expect(shown(view)).toEqual([]);
	expect(platform.sent.at(-1)).toMatchObject({ event: '__topic_error', data: { topic: view.topic, code: 'FORBIDDEN' } });
	expect(view.ws.isSubscribed(view.topic)).toBe(false);
	expect(left()).toEqual([]);
	const again = await open(view.ws);
	await publish('orders:1');
	expect(shown(again)).toEqual(['new']);
	unsubscribe(view.ws, again.topic, { platform });
	await settle();
	expect(left()).toEqual([]);
});

it('reports sources that fail and tries again with the next save', async () => {
	register(declare('old'));
	const view = await open();
	const reports = [];
	onError((path, error, context) => { reports.push([path, error.message, context.path]); });
	_prepareHmr();
	register(live.derived(() => { throw new Error('no such order'); }, () => 'broken'));
	await settle();
	expect(reports).toEqual([['derived', 'no such order', PATH]]);
	_prepareHmr();
	register(declare('new', 'sales'));
	await publish('sales:1');
	expect(shown(view)).toEqual(['new']);
});

it('reports a promised source list after a reload and tries again with the next save', async () => {
	register(declare('old'));
	const view = await open();
	const peer = await open(mockWs({ id: 'bob' }), '2');
	const reports = [];
	onError((path, error, context) => { reports.push([path, error.message, context.path]); });
	_prepareHmr();
	register(live.derived(id => id === '1' ? Promise.reject(new Error('source lookup failed')) : ['orders:' + id], (_ctx, id) => 'new:' + id));
	await settle();
	expect(reports).toEqual([['derived', expect.stringContaining('source factory returned a promise'), PATH]]);
	expect(platform.sent.filter(frame => frame.event === '__topic_error')).toMatchObject([{ data: { topic: view.topic, code: 'INTERNAL_ERROR' } }]);
	expect(view.ws.isSubscribed(view.topic)).toBe(false);
	expect(shown(view)).toEqual([]);
	expect(shown(peer)).toContain('new:2');
	_prepareHmr();
	register(declare('new', 'sales'));
	await publish('sales:1');
	expect(shown(view)).toEqual([]);
	const rejoined = await open(view.ws);
	await publish('sales:1');
	expect(shown(rejoined)).toEqual(['new']);
});

it('follows a stream that comes back after a save without it', async () => {
	register(declare('old'));
	const view = await open();
	_prepareHmr();
	await publish('orders:1');
	expect(shown(view)).toEqual([]);
	_prepareHmr();
	register(declare('new'));
	await publish('orders:1');
	expect(shown(view)).toEqual(['new']);
});

it('returns a view to the previous declaration when a reload is undone', async () => {
	register(declare('old'));
	const view = await open();
	const before = _prepareHmr();
	register(declare('new', 'sales'));
	await settle();
	expect(shown(view)).toEqual(['new']);
	_restoreHmr(before);
	await settle();
	expect(shown(view)).toEqual(['new', 'old']);
	await publish('sales:1');
	expect(shown(view)).toEqual([]);
	await publish('orders:1');
	expect(shown(view)).toEqual(['old']);
	expect(left()).toEqual([view.topic]);
});
