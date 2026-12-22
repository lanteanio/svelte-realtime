import { setTimeout as sleep } from 'node:timers/promises';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { __registerDerived, __registerEffect, _prepareHmr, _resetLifecycle, live, onError, publish, realtime, setOperationalEventSink } from '../src/server.js';
import { _getCtxHelpers } from '../src/server/ctx.js';

// A watcher that has only ever answered at once runs without an async frame of
// its own. These tests hold it to what the frame gives the others.

let hooks, server, platform, events, serial = 0, name;

beforeEach(async () => {
	_prepareHmr();
	_resetLifecycle();
	events = [];
	setOperationalEventSink((record) => { events.push(record.event); });
	hooks = realtime();
	server = await createTestServer({ handler: hooks });
	platform = server.platform;
	name = 'frames' + ++serial;
});
afterEach(async () => {
	setOperationalEventSink(null);
	_prepareHmr();
	await server.close();
	_resetLifecycle();
});

const effect = (path, topic, fn, options) => __registerEffect('m/' + path, live.effect([topic], fn, options));
const cuts = () => events.filter((event) => event === 'reactive.chain.stopped').length;
/** Runs far past the limit when a loop is not cut. */
const CEILING = 60;

describe('a watcher that first answers at once', () => {
	it.each(['effect', 'derived'])('keeps its hop count once it waits: %s', async (kind) => {
		let runs = 0, waits = false;
		const run = () => {
			if (++runs > CEILING || !waits) return runs;
			return sleep(1).then(() => { publish(name, 'x', {}); return runs; });
		};
		if (kind === 'effect') effect('loop', name, run);
		else __registerDerived(name + '-out', live.derived([name], run));
		for (let i = 1; i < 4; i++) {
			platform.publish(name, 'x', {});
			await expect.poll(() => runs).toBe(i);
		}
		waits = true;
		platform.publish(name, 'x', {});
		await expect.poll(cuts).toBe(1);
		await sleep(30);
		// The first run that waits is the only one that starts its count anew.
		expect(runs).toBeLessThanOrEqual(3 + 1 + 9);
	});

	it.each([['stays that way', false], ['waits for the first time', true]])('leaves the count of its publisher alone when it %s', async (_when, turns) => {
		let runs = 0, inner = 0;
		effect('inner', name + '-inner', () => (++inner === 4 && turns ? sleep(0) : undefined));
		platform.publish(name + '-inner', 'x', {});
		await expect.poll(() => inner).toBe(1);
		effect('outer', name, async () => {
			if (++runs > CEILING) return;
			await null;
			publish(name + '-inner', 'x', {});
			await sleep(5);
			publish(name, 'x', {});
		});
		platform.publish(name, 'x', {});
		await expect.poll(cuts).toBeGreaterThan(0);
		await sleep(30);
		expect(runs).toBe(9);
		expect(inner).toBeGreaterThan(5);
	});

	it.each([
		['compute that publishes its own source', () => {
			let runs = 0;
			__registerDerived(name + '-out', live.derived([name], () => { if (++runs < CEILING) publish(name, 'x', {}); return runs; }));
			return () => runs;
		}],
		['output that comes back through an effect', () => {
			let runs = 0;
			__registerDerived(name + '-out', live.derived([name], () => ++runs));
			effect('back', name + '-out', () => { if (runs < CEILING) publish(name, 'x', {}); });
			return () => runs;
		}]
	])('is cut in a loop without any wait: %s', async (_what, register) => {
		const runs = register();
		platform.publish(name, 'x', {});
		await expect.poll(cuts).toBe(1);
		await sleep(20);
		expect(runs()).toBeLessThanOrEqual(9);
		// What comes later starts at zero.
		const before = runs();
		platform.publish(name, 'x', {});
		await expect.poll(runs).toBeGreaterThan(before + 1);
	});

	it.each([
		['throws', () => { throw new Error('compute'); }],
		['waits and fails', () => sleep(1).then(() => { throw new Error('compute'); })],
		['answers what cannot be sent', () => 1n]
	])('counts the hops of an onError that publishes when a derived stream %s', async (_when, compute) => {
		let errors = 0;
		onError((kind) => { if (kind === 'derived' && ++errors < CEILING) publish(name, 'x', {}); });
		__registerDerived(name + '-out', live.derived([name], compute, { topic: name + '-out' }));
		platform.publish(name, 'x', {});
		await expect.poll(cuts).toBe(1);
		await sleep(20);
		expect(errors).toBeLessThanOrEqual(1 + 9);
		expect(errors).toBeGreaterThan(5);
	});

	it('lets a timer of a finished call start a count of its own', async () => {
		let runs = 0, waits = false;
		effect('loop', name, () => {
			if (++runs >= 30 || !waits) return;
			setTimeout(() => publish(name, 'x', {}), 10);
			return sleep(0);
		});
		platform.publish(name, 'x', {});
		await expect.poll(() => runs).toBe(1);
		waits = true;
		platform.publish(name, 'x', {});
		await expect.poll(() => runs, { timeout: 4000 }).toBe(30);
		expect(cuts()).toBe(0);
	});

	it.each([['effect', {}], ['derived', {}], ['derived', { debounce: 5 }]])('lets its timer start a count of its own while the publisher still runs: %s %j', async (kind, options) => {
		let runs = 0;
		const later = () => { setTimeout(() => { if (runs < 25) publish(name, 'x', {}); }, 5); };
		effect('outer', name, async () => {
			runs++;
			publish(name + '-tick', 'x', {});
			await sleep(700);
		});
		if (kind === 'effect') effect('inner', name + '-tick', later);
		else __registerDerived(name + '-out', live.derived([name + '-tick'], later, options));
		platform.publish(name, 'x', {});
		await expect.poll(() => runs, { timeout: 4000 }).toBe(25);
		expect(cuts()).toBe(0);
	});

	it.each(['effect', 'derived'])('is part of a stop that begins while it waits for the first time: %s', async (kind) => {
		const helpers = _getCtxHelpers(platform);
		let waits = false, runs = 0, seen = 0;
		const run = () => {
			runs++;
			if (waits) return sleep(60).then(() => { helpers.publish(name + '-next', 'x', {}); });
		};
		if (kind === 'effect') effect('first', name, run);
		else __registerDerived(name + '-out', live.derived([name], run));
		effect('next', name + '-next', async () => { await sleep(60); seen++; });
		// A stop waits for a derived stream only when this server watches it.
		effect('watch', name + '-out', () => {});
		platform.publish(name, 'x', {});
		await expect.poll(() => runs).toBe(1);
		await sleep(5);
		waits = true;
		platform.publish(name, 'x', {});
		await expect.poll(() => runs).toBe(2);
		expect(await hooks.shutdown({ platform })).toMatchObject({ drained: true, remaining: 0 });
		expect(seen).toBe(1);
	});

	it.each([
		['effect', 'has settled'], ['effect', 'is given up'], ['derived', 'has settled'], ['derived', 'is given up']
	])('does not make a stop wait for events of other servers once its first wait is over: %s, %s', async (kind, end) => {
		let waits = false, runs = 0;
		const run = () => {
			runs++;
			if (waits) return end === 'has settled' ? sleep(5) : new Promise(() => {});
		};
		if (kind === 'effect') effect('first', name, run, { timeoutMs: 100 });
		else __registerDerived(name + '-out', live.derived([name], run, { timeoutMs: 100 }));
		effect('own', name + '-own', () => sleep(80));
		effect('foreign', name + '-foreign', () => sleep(2000));
		platform.publish(name, 'x', {});
		await expect.poll(() => runs).toBe(1);
		await sleep(5);
		waits = true;
		platform.publish(name, 'x', {});
		await sleep(250);
		platform.publish(name + '-own', 'x', {});
		await sleep(5);
		setTimeout(() => { platform.deliverReceived(name + '-foreign', 'x', {}, { seq: false }); }, 20);
		const { drained, elapsedMs } = await hooks.shutdown({ platform });
		expect(drained).toBe(true);
		expect(elapsedMs).toBeLessThan(1500);
	});

	it('still has a deadline as a derived stream', async () => {
		let hangs = false, runs = 0;
		__registerDerived(name + '-out', live.derived([name], () => { runs++; return hangs ? new Promise(() => {}) : 1; }, { timeoutMs: 100 }));
		platform.publish(name, 'x', {});
		await expect.poll(() => runs).toBe(1);
		await sleep(5);
		hangs = true;
		platform.publish(name, 'x', {});
		await expect.poll(() => events).toContain('reactive.derived.timeout');
	});

	it.each(['effect', 'derived'])('is part of what a stop waits for: %s', async (kind) => {
		const helpers = _getCtxHelpers(platform);
		let ran = 0, seen = 0;
		if (kind === 'effect') effect('relay', name + '-relay', () => { ran++; helpers.publish(name + '-out', 'x', {}); });
		else __registerDerived(name + '-out', live.derived([name + '-relay'], () => ++ran));
		// By the time the relay runs, the call that waited is over.
		effect('hop', name + '-hop', () => { publish(name + '-relay', 'x', {}); });
		effect('after', name + '-out', async () => { await sleep(30); seen++; });
		platform.publish(name + '-hop', 'x', {});
		await expect.poll(() => seen).toBe(1);
		effect('first', name, async () => { await sleep(10); publish(name + '-hop', 'x', {}); });
		platform.publish(name, 'x', {});
		expect(await hooks.shutdown({ platform })).toMatchObject({ drained: true, remaining: 0 });
		expect(seen).toBe(2);
	});
});
