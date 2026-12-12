import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { openActor, releaseActors } from './helpers.js';

test('native topic faults preserve row ordering and a full reconnect replaces a lost deletion', async ({ browser }) => {
	const room = randomUUID();
	const actors = [];
	try {
		const reader = await openActor(browser, 'reader', room); actors.push(reader);
		const writer = await openActor(browser, 'writer', room); actors.push(writer);
		const a = await writer.page.evaluate(() => window.__gapTest.write('a', 'old'));
		await reader.page.evaluate(row => window.__gapTest.waitRows([row]), a);
		await reader.page.evaluate(topic => window.__gapWire.arm({ mode: 'drop', topic, event: 'deleted' }), 'gap:' + room);
		await writer.page.evaluate(() => window.__gapTest.remove('a'));
		await reader.page.evaluate(() => window.__gapWire.waitFor('dropped', 1));
		expect(await reader.page.evaluate(() => window.__gapTest.read())).toEqual([a]);
		await reader.page.evaluate(topic => window.__gapWire.arm({ mode: 'duplicate', topic, event: 'created' }), 'gap:' + room);
		const b = await writer.page.evaluate(() => window.__gapTest.write('b', 'first'));
		await reader.page.evaluate(() => window.__gapWire.waitFor('duplicated', 1));
		await reader.page.evaluate(rows => window.__gapTest.waitRows(rows), [a, b]);
		await reader.page.evaluate(topic => window.__gapWire.arm({ mode: 'swap', topic, event: 'updated', key: 'b' }), 'gap:' + room);
		await writer.page.evaluate(() => window.__gapTest.write('b', 'middle'));
		await reader.page.evaluate(() => window.__gapWire.waitFor('held', 1));
		const newest = await writer.page.evaluate(() => window.__gapTest.write('b', 'newest'));
		await reader.page.evaluate(() => window.__gapWire.waitFor('swapped', 1));
		await reader.page.evaluate(rows => window.__gapTest.waitRows(rows), [a, newest]);
		const before = await writer.page.evaluate(() => window.__gapTest.inspect());
		expect(before.rows).toEqual([newest]);
		const subscribeCount = await reader.page.evaluate(() => window.__gapWire.sent().filter(frame => frame.rpc === 'gaps/items' && frame.stream).length);
		await reader.page.evaluate(() => { window.__gapTest.pause(); window.__gapTest.resume(); });
		await reader.page.evaluate(row => window.__gapTest.waitRows([row]), newest);
		const after = await writer.page.evaluate(() => window.__gapTest.inspect());
		expect(after.loads).toBeGreaterThan(before.loads);
		const requests = await reader.page.evaluate(() => window.__gapWire.sent().filter(frame => frame.rpc === 'gaps/items' && frame.stream));
		expect(requests.length).toBeGreaterThan(subscribeCount);
		expect(requests.at(-1).seq).toBeUndefined();
		expect(await reader.page.getByTestId('rows').textContent()).toBe(JSON.stringify([newest]));
		const evidence = await reader.page.evaluate(() => window.__gapWire.observations());
		expect(evidence.length).toBe(4);
		expect(evidence.every(record => typeof record.text === 'string')).toBe(true);
	} finally { await releaseActors(actors); }
});
