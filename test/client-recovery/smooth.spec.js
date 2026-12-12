import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { openActor, releaseActors, reconnect } from './helpers.js';

async function remote(page, key, x, score) {
	await expect(page.getByTestId('remote')).toContainText(JSON.stringify({ key, x, y: 0, score }));
}

test('native smooth binary fault controls heal through actual reconnect and full roster sync', async ({ browser }, testInfo) => {
	const actors = [], room = randomUUID(), outcomes = [];
	try {
		const reader = await openActor(browser, 'reader', room, 'smooth'); actors.push(reader);
		const writer = await openActor(browser, 'writer', room, 'smooth'); actors.push(writer);
		const authority = await openActor(browser, 'authority-observer', room, 'smooth'); actors.push(authority);
		const key = (await writer.page.evaluate(() => window.__gapTest.read())).self;
		const topic = '__smooth:gap-motion:' + room;
		await writer.page.evaluate(() => window.__gapTest.command(1));
		await remote(reader.page, key, 1, 1); await remote(authority.page, key, 1, 1);
		let x = 1, score = 1;
		for (const [mode, deltas] of [['drop', [2, 4]], ['duplicate', [8]], ['swap', [16, 32]]]) {
			// One authority tick can carry one update or its native update batch.
			await reader.page.evaluate(({ topic, mode }) => window.__gapWire.arm({ topic, mode, event: ['update', 'update-batch'] }), { topic, mode });
			for (let index = 0; index < deltas.length; index++) {
				const delta = deltas[index]; x += delta; score++;
				await writer.page.evaluate(dx => window.__gapTest.command(dx), delta);
				await remote(authority.page, key, x, score);
				if (mode === 'swap' && index === 0) await reader.page.evaluate(() => window.__gapWire.waitFor('held', 1));
				if (mode === 'drop' && index === 0) await reader.page.evaluate(() => window.__gapWire.waitFor('dropped', 1));
			}
			await reader.page.evaluate(mode => window.__gapWire.waitFor(mode === 'drop' ? 'dropped' : mode === 'duplicate' ? 'duplicated' : 'swapped', 1), mode);
			const before = await reader.page.evaluate(() => window.__gapTest.barrier());
			const syncCount = await reader.page.evaluate(() => window.__gapWire.sent().filter(frame => frame.rpc === 'gaps/motion/__smooth/sync').length);
			// The artificial loss/repeat/reorder is outside the smooth transport's
			// ordered single-delivery contract. Record its actual state; recovery
			// is claimed only after a new real connection resets codec state.
			outcomes.push({ mode, before, expected: { key, x, y: 0, score } });
			const completed = await reconnect(reader.page, 'gaps/motion/__smooth/sync');
			expect(completed.reply.topic).toBe('gap-motion:' + room);
			expect(completed.reply.states).toContainEqual({ key, state: { x, y: 0, score } });
			await remote(reader.page, key, x, score);
			expect(await reader.page.evaluate(() => window.__gapWire.sent().filter(frame => frame.rpc === 'gaps/motion/__smooth/sync').length)).toBeGreaterThan(syncCount);
		}
		await reader.page.evaluate(topic => window.__gapWire.arm({ topic, mode: 'drop', event: 'remove' }), topic);
		await writer.context.close();
		await reader.page.evaluate(() => window.__gapWire.waitFor('dropped', 1, 10000));
		await authority.page.evaluate(() => window.__gapTest.command(1));
		await reader.page.evaluate(() => window.__gapTest.barrier());
		expect((await reader.page.evaluate(() => window.__gapTest.read())).remote.some(state => state.key === key)).toBe(true);
		const syncs = await reader.page.evaluate(() => window.__gapWire.sent().filter(frame => frame.rpc === 'gaps/motion/__smooth/sync').length);
		await reader.page.evaluate(() => window.__gapTest.resync());
		await expect(reader.page.getByTestId('remote')).not.toContainText('"key":' + JSON.stringify(key));
		expect(await reader.page.evaluate(() => window.__gapWire.sent().filter(frame => frame.rpc === 'gaps/motion/__smooth/sync').length)).toBeGreaterThan(syncs);
		const evidence = await reader.page.evaluate(() => window.__gapWire.observations());
		expect(evidence).toHaveLength(5);
		expect(evidence.every(record => Array.isArray(record.bytes) && record.bytes[0] === 3 && record.binary.seq === 0)).toBe(true);
		await testInfo.attach('native-smooth-fault-outcomes.json', { body: JSON.stringify({ outcomes, evidence }), contentType: 'application/json' });
	} finally { await releaseActors(actors); }
});

test('native predicted events expose one-shot loss/repeat/reorder without fabricating effects on resync', async ({ browser }) => {
	const actors = [], room = randomUUID();
	try {
		const reader = await openActor(browser, 'reader', room, 'smooth'); actors.push(reader);
		const writer = await openActor(browser, 'writer', room, 'smooth'); actors.push(writer);
		const topic = '__smooth:gap-motion:' + room;
		await writer.page.evaluate(() => window.__gapTest.command(1, 'control'));
		await expect(reader.page.getByTestId('event-values')).toHaveText(JSON.stringify(['control']));
		const writerView = await writer.page.evaluate(() => window.__gapTest.read());
		const local = writerView.events;
		expect(local).toHaveLength(1); expect(local[0].origin).toBe('local');
		const server = (await reader.page.evaluate(() => window.__gapTest.read())).events[0];
		expect(server.origin).toBe('server'); expect(server.key).toBe(local[0].key); expect(server.id).toBe(local[0].id);
		await reader.page.evaluate(topic => window.__gapWire.arm({ topic, mode: 'drop', event: 'event' }), topic);
		await writer.page.evaluate(() => window.__gapTest.command(1, 'lost'));
		await reader.page.evaluate(() => window.__gapWire.waitFor('dropped', 1));
		await reader.page.evaluate(() => window.__gapTest.barrier());
		expect((await reader.page.evaluate(() => window.__gapTest.read())).events.map(event => event.data.value)).toEqual(['control']);
		await reader.page.evaluate(topic => window.__gapWire.arm({ topic, mode: 'duplicate', event: 'event' }), topic);
		await writer.page.evaluate(() => window.__gapTest.command(1, 'repeat'));
		await reader.page.evaluate(() => window.__gapWire.waitFor('duplicated', 1));
		await reader.page.evaluate(topic => window.__gapWire.arm({ topic, mode: 'swap', event: 'event' }), topic);
		await writer.page.evaluate(() => window.__gapTest.command(1, 'first'));
		await reader.page.evaluate(() => window.__gapWire.waitFor('held', 1));
		await writer.page.evaluate(() => window.__gapTest.command(1, 'second'));
		await reader.page.evaluate(() => window.__gapWire.waitFor('swapped', 1));
		const expected = ['control', 'repeat', 'repeat', 'second', 'first'];
		await expect(reader.page.getByTestId('event-values')).toHaveText(JSON.stringify(expected));
		const completed = await reconnect(reader.page, 'gaps/motion/__smooth/sync');
		expect(completed.reply.topic).toBe('gap-motion:' + room);
		expect(completed.reply.states).toContainEqual({ key: writerView.self, state: { x: 5, y: 0, score: 5 } });
		await reader.page.evaluate(() => window.__gapTest.barrier());
		expect((await reader.page.evaluate(() => window.__gapTest.read())).events.map(event => event.data.value)).toEqual(expected);
		const evidence = await reader.page.evaluate(() => window.__gapWire.observations());
		expect(evidence).toHaveLength(4);
		expect(evidence.every(record => record.text !== null)).toBe(true);
	} finally { await releaseActors(actors); }
});
