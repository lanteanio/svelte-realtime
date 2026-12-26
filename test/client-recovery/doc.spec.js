import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { openActor, releaseActors } from './helpers.js';

const expected = (number, readerLocal = false) => ({ map: readerLocal ? { value: number, readerLocal: true } : { value: number }, list: Array.from({ length: number }, (_, index) => index + 1), text: Array.from({ length: number }, (_, index) => String(index + 1)).join('') });
const syncs = page => page.evaluate(() => window.__gapWire.sent().filter(frame => frame.rpc === 'gaps/document/__doc/sync').length);

test('built document map, array and text recover native dependency and terminal losses and absorb repeated/reordered bytes', async ({ browser }) => {
	test.setTimeout(60000);
	const room = randomUUID(), actors = [];
	try {
		const reader = await openActor(browser, 'reader', room, 'doc'); actors.push(reader);
		const writer = await openActor(browser, 'writer', room, 'doc'); actors.push(writer);
		const authority = await openActor(browser, 'authority-observer', room, 'doc'); actors.push(authority);
		const topic = '__crdt:gap-doc:' + room;
		await writer.page.evaluate(() => window.__gapTest.edit(1));
		await expect(reader.page.getByTestId('doc')).toHaveText(JSON.stringify(expected(1)));
		await expect(authority.page.getByTestId('doc')).toHaveText(JSON.stringify(expected(1)));
		const initialSyncs = await syncs(reader.page);
		await reader.page.evaluate(topic => window.__gapWire.arm({ mode: 'drop', topic }), topic);
		await writer.page.evaluate(() => window.__gapTest.edit(2));
		await reader.page.evaluate(() => window.__gapWire.waitFor('dropped', 1));
		await expect(authority.page.getByTestId('doc')).toHaveText(JSON.stringify(expected(2)));
		expect(await reader.page.evaluate(() => window.__gapTest.read())).toEqual(expected(1));
		await reader.page.evaluate(() => window.__gapTest.markLocal());
		expect(await reader.page.evaluate(() => window.__gapTest.read())).toEqual(expected(1, true));
		await writer.page.evaluate(() => window.__gapTest.edit(3));
		await expect(reader.page.getByTestId('doc')).toHaveText(JSON.stringify(expected(3, true)));
		await expect(authority.page.getByTestId('doc')).toHaveText(JSON.stringify(expected(3, true)));
		expect(await syncs(reader.page)).toBeGreaterThan(initialSyncs);
		await reader.page.evaluate(topic => window.__gapWire.arm({ mode: 'duplicate', topic }), topic);
		await writer.page.evaluate(() => window.__gapTest.edit(4));
		await reader.page.evaluate(() => window.__gapWire.waitFor('duplicated', 1));
		await expect(reader.page.getByTestId('doc')).toHaveText(JSON.stringify(expected(4, true)));
		await reader.page.evaluate(topic => window.__gapWire.arm({ mode: 'swap', topic }), topic);
		await writer.page.evaluate(() => window.__gapTest.edit(5));
		await reader.page.evaluate(() => window.__gapWire.waitFor('held', 1));
		await writer.page.evaluate(() => window.__gapTest.edit(6));
		await reader.page.evaluate(() => window.__gapWire.waitFor('swapped', 1));
		await expect(reader.page.getByTestId('doc')).toHaveText(JSON.stringify(expected(6, true)));
		await expect(authority.page.getByTestId('doc')).toHaveText(JSON.stringify(expected(6, true)));
		const beforeTerminal = await syncs(reader.page);
		await reader.page.evaluate(topic => window.__gapWire.arm({ mode: 'drop', topic }), topic);
		await writer.page.evaluate(() => window.__gapTest.edit(7));
		await reader.page.evaluate(() => window.__gapWire.waitFor('dropped', 1));
		await expect(authority.page.getByTestId('doc')).toHaveText(JSON.stringify(expected(7, true)));
		expect(await reader.page.evaluate(() => window.__gapTest.read())).toEqual(expected(6, true));
		// Advance the adapter's configured healthy reconcile timer.
		await reader.page.clock.fastForward(11000);
		await expect(reader.page.getByTestId('doc')).toHaveText(JSON.stringify(expected(7, true)));
		expect(await syncs(reader.page)).toBeGreaterThan(beforeTerminal);
		const evidence = await reader.page.evaluate(() => window.__gapWire.observations());
		expect(evidence).toHaveLength(5);
		expect(evidence.every(record => Array.isArray(record.bytes) && record.bytes[0] === 3)).toBe(true);
		expect(evidence.every(record => record.binary.seq === 0)).toBe(true);
	} finally { await releaseActors(actors); }
});

test('built large document opens at 1 MiB default limit, reconnects, recovers after refused edit, and stops retrying on DOCUMENT_TOO_LARGE', async ({ browser }) => {
	test.setTimeout(60000);
	const room = randomUUID(), hugeRoom = randomUUID(), actors = [];
	try {
		const client = await openActor(browser, 'large-reader', room, 'large-doc'); actors.push(client);
		// An adapter after 0.6.0-next.99 refuses client edits that reach into the last 512 bytes.
		const seeded = await client.page.evaluate(() => window.__gapTest.seed(1048576 - 1024));
		expect(seeded.bytes).toBeGreaterThan(1020 * 1024);
		expect(seeded.bytes).toBeLessThanOrEqual(1048576);

		await client.page.evaluate(() => window.__gapTest.mount());
		await expect(client.page.getByTestId('synced')).toHaveText('true', { timeout: 10000 });
		await expect(client.page.getByTestId('size')).toHaveText(String(seeded.size));

		const initial = await client.page.evaluate((lastKey) => ({
			state: window.__gapTest.read(),
			last: window.__gapTest.get(lastKey),
			parts: window.__gapWire.sent().filter(frame => frame.rpc === 'gaps/largeDoc/__doc/sync' && frame.args.at(-1)?.token).length
		}), seeded.lastKey);
		expect(initial.state).toMatchObject({ synced: true, degraded: false, size: seeded.size, lastRefusal: null });
		expect(initial.state.first).toBe(seeded.first);
		expect(initial.last).toBe(seeded.last);
		expect(initial.parts).toBe(1);

		// Reconnect with an offline edit.
		await client.page.evaluate(() => { window.__gapTest.pause(); window.__gapTest.set('small', 'ok'); window.__gapTest.resume(); });
		await expect(client.page.getByTestId('synced')).toHaveText('true', { timeout: 10000 });
		await expect(client.page.getByTestId('size')).toHaveText(String(seeded.size + 1));
		expect(await client.page.evaluate(() => window.__gapTest.read())).toMatchObject({ small: 'ok', lastRefusal: null });

		// Refused edit exceeding the 1 MiB default limit replaces the replica and reloads all parts.
		await client.page.evaluate(() => window.__gapTest.set('tooBig', 'z'.repeat(8000)));
		await expect(client.page.getByTestId('refusal')).toHaveText('DOCUMENT_TOO_LARGE', { timeout: 10000 });
		await expect(client.page.getByTestId('synced')).toHaveText('true', { timeout: 10000 });
		await expect(client.page.getByTestId('size')).toHaveText(String(seeded.size + 1));

		const afterRefusal = await client.page.evaluate((lastKey) => ({
			state: window.__gapTest.read(),
			last: window.__gapTest.get(lastKey),
			parts: window.__gapWire.sent().filter(frame => frame.rpc === 'gaps/largeDoc/__doc/sync' && frame.args.at(-1)?.token).length
		}), seeded.lastKey);
		expect(afterRefusal.state).toMatchObject({ synced: true, degraded: false, small: 'ok', tooBig: false });
		expect(afterRefusal.last).toBe(seeded.last);
		expect(afterRefusal.parts).toBe(2);

		// A persisted snapshot exceeding 1 MiB returns DOCUMENT_TOO_LARGE immediately without 1s retries.
		const blocked = await openActor(browser, 'huge-reader', hugeRoom, 'large-doc'); actors.push(blocked);
		const huge = await blocked.page.evaluate(() => window.__gapTest.seed(1120 * 1024));
		expect(huge.bytes).toBeGreaterThan(1048576);
		await blocked.page.evaluate(() => window.__gapTest.mount());
		await expect(blocked.page.getByTestId('refusal')).toHaveText('DOCUMENT_TOO_LARGE', { timeout: 10000 });
		await blocked.page.waitForTimeout(2300);
		const blockedState = await blocked.page.evaluate(() => ({
			state: window.__gapTest.read(),
			syncSent: window.__gapWire.sent().filter(frame => frame.rpc === 'gaps/largeDoc/__doc/sync').length
		}));
		expect(blockedState.state).toMatchObject({
			synced: false,
			degraded: true,
			lastRefusal: { code: 'DOCUMENT_TOO_LARGE', params: { limit: 1048576, actual: huge.bytes } }
		});
		expect(blockedState.syncSent).toBe(1);
	} finally { await releaseActors(actors); }
});
