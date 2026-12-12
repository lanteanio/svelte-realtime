import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { openActor, releaseActors, reconnect } from './helpers.js';

for (const kind of ['latest', 'set']) test('native ' + kind + ' stream keeps its delivery semantics and reconnects to the authoritative full value', async ({ browser }) => {
	const room = randomUUID(), actors = [];
	try {
		const reader = await openActor(browser, 'reader', room, 'gaps', { kind }); actors.push(reader);
		const writer = await openActor(browser, 'writer', room, 'gaps', { kind }); actors.push(writer);
		const a = await writer.page.evaluate(() => window.__gapTest.write('a', 1));
		await reader.page.evaluate(({ kind, row }) => window.__gapTest.waitRows(kind === 'set' ? row : [row]), { kind, row: a });
		const topic = (kind === 'set' ? 'gap-set:' : 'gap-latest:') + room;
		await reader.page.evaluate(topic => window.__gapWire.arm({ topic, mode: 'drop', event: 'set' }), topic);
		const b = await writer.page.evaluate(() => window.__gapTest.write('b', 2));
		await reader.page.evaluate(() => window.__gapWire.waitFor('dropped', 1));
		await reader.page.evaluate(topic => window.__gapWire.arm({ topic, mode: 'duplicate', event: 'set' }), topic);
		const c = await writer.page.evaluate(() => window.__gapTest.write('c', 3));
		await reader.page.evaluate(() => window.__gapWire.waitFor('duplicated', 1));
		await reader.page.evaluate(({ kind, rows }) => window.__gapTest.waitRows(kind === 'set' ? rows.at(-1) : rows), { kind, rows: [a, c, c] });
		await reader.page.evaluate(topic => window.__gapWire.arm({ topic, mode: 'swap', event: 'set' }), topic);
		const d = await writer.page.evaluate(() => window.__gapTest.write('d', 4));
		await reader.page.evaluate(() => window.__gapWire.waitFor('held', 1));
		const e = await writer.page.evaluate(() => window.__gapTest.write('e', 5));
		await reader.page.evaluate(() => window.__gapWire.waitFor('swapped', 1));
		const faulted = kind === 'set' ? d : [a, c, c, e, d];
		await reader.page.evaluate(value => window.__gapTest.waitRows(value), faulted);
		const before = await writer.page.evaluate(() => window.__gapTest.inspect());
		await reconnect(reader.page);
		const authoritative = kind === 'set' ? e : [a, b, c, d, e];
		await reader.page.evaluate(value => window.__gapTest.waitRows(value), authoritative);
		expect((await writer.page.evaluate(() => window.__gapTest.inspect())).loads).toBeGreaterThan(before.loads);
		await expect(reader.page.getByTestId('rows')).toHaveText(JSON.stringify(authoritative));
		expect(await reader.page.evaluate(() => window.__gapWire.observations().length)).toBe(4);
	} finally { await releaseActors(actors); }
});
