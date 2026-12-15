import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { openActor, releaseActors } from './helpers.js';

async function drain(page) {
	await expect(page.getByTestId('pending')).toHaveText('0');
	await expect(page.getByTestId('uploading')).toHaveText('false');
}

test('built offline queue persists across reload and correlates lost, repeated and reordered native replies', async ({ browser }) => {
	const room = randomUUID(), actors = [];
	try {
		const reader = await openActor(browser, 'reader', room, 'queue'); actors.push(reader);
		const authority = await openActor(browser, 'authority-observer', room); actors.push(authority);
		await reader.page.evaluate(() => window.__gapTest.pause());
		await reader.page.evaluate(() => window.__gapTest.queue('persisted'));
		await reader.page.evaluate(() => window.__gapTest.waitPersisted('persisted'));
		const stored = await reader.page.evaluate(() => window.__gapTest.stored());
		expect(stored).toHaveLength(1); expect(stored[0].value.idempotencyKey).toBeTruthy();
		await reader.page.goto(process.env.REALTIME_GAP_BASE_URL + '/queue?' + new URLSearchParams({ room, offline: '1' }));
		await expect(reader.page.getByTestId('ready')).toHaveText('ready');
		await expect(reader.page.getByTestId('pending')).toHaveText('1');
		await reader.page.evaluate(() => window.__gapWire.arm({ topic: '__rpc', rpc: 'gaps/queued', mode: 'drop', key: 'persisted' }));
		await reader.page.evaluate(() => window.__gapTest.resume());
		await reader.page.evaluate(() => window.__gapWire.waitFor('dropped', 1));
		await reader.page.evaluate(() => window.__gapTest.pause());
		await reader.page.evaluate(() => window.__gapTest.resume());
		await drain(reader.page);
		const retried = await reader.page.evaluate(() => window.__gapWire.sent().filter(frame => frame.rpc === 'gaps/queued' && frame.args[1] === 'persisted'));
		expect(retried).toHaveLength(2);
		expect(retried[0].idempotencyKey).toBe(stored[0].value.idempotencyKey);
		expect(retried[1].idempotencyKey).toBe(retried[0].idempotencyKey);
		expect((await authority.page.evaluate(() => window.__gapTest.inspect())).effects).toBe(1);
		await reader.page.evaluate(() => window.__gapTest.pause());
		await reader.page.evaluate(() => window.__gapTest.queue('repeated'));
		await reader.page.evaluate(() => window.__gapTest.waitPersisted('repeated'));
		await reader.page.evaluate(() => window.__gapWire.arm({ topic: '__rpc', rpc: 'gaps/queued', mode: 'duplicate', key: 'repeated' }));
		await reader.page.evaluate(() => window.__gapTest.resume());
		await reader.page.evaluate(() => window.__gapWire.waitFor('duplicated', 1));
		await drain(reader.page);
		await reader.page.evaluate(() => window.__gapTest.pause());
		await reader.page.evaluate(() => { window.__gapTest.queue('first'); window.__gapTest.queue('second'); });
		await reader.page.evaluate(() => Promise.all([window.__gapTest.waitPersisted('first'), window.__gapTest.waitPersisted('second')]));
		await reader.page.evaluate(() => window.__gapWire.arm({ topic: '__rpc', rpc: 'gaps/queued', mode: 'swap' }));
		await reader.page.evaluate(() => window.__gapTest.resume());
		await reader.page.evaluate(() => window.__gapWire.waitFor('swapped', 1));
		await drain(reader.page);
		const result = await reader.page.evaluate(() => window.__gapTest.read());
		expect(result.settled.map(entry => entry.id).sort()).toEqual(['first', 'repeated', 'second']);
		expect(result.settled.every(entry => entry.row.id === entry.id)).toBe(true);
		expect(result.checkpoint).toMatchObject({ gapDetected: false, lastUploadedSeq: 4 });
		const actual = await authority.page.evaluate(() => window.__gapTest.inspect());
		expect(actual.effects).toBe(4);
		await expect(reader.page.getByTestId('rows')).toHaveText(JSON.stringify(actual.rows));
		expect((await reader.page.evaluate(() => window.__gapWire.observations())).length).toBe(4);
	} finally { await releaseActors(actors); }
});

test('native queue refusal followed by success keeps its upload gap until a clean drain', async ({ browser }) => {
	const actors = [], room = randomUUID();
	try {
		const reader = await openActor(browser, 'reader', room, 'queue'); actors.push(reader);
		const authority = await openActor(browser, 'authority-observer', room); actors.push(authority);
		await reader.page.evaluate(() => window.__gapTest.pause());
		await reader.page.evaluate(() => { window.__gapTest.queue('refused', true); window.__gapTest.queue('accepted'); });
		await reader.page.evaluate(() => Promise.all([window.__gapTest.waitPersisted('refused'), window.__gapTest.waitPersisted('accepted')]));
		await reader.page.evaluate(() => window.__gapTest.resume());
		await drain(reader.page);
		const first = await reader.page.evaluate(() => window.__gapTest.read());
		expect(first.checkpoint).toMatchObject({ gapDetected: true, lastUploadedSeq: 2 });
		expect(first.settled.find(entry => entry.id === 'refused')).toMatchObject({ code: 'TEST_FAIL' });
		expect((await authority.page.evaluate(() => window.__gapTest.inspect())).effects).toBe(1);
		await reader.page.evaluate(() => window.__gapTest.pause());
		await reader.page.evaluate(() => window.__gapTest.queue('clean'));
		await reader.page.evaluate(() => window.__gapTest.waitPersisted('clean'));
		await reader.page.evaluate(() => window.__gapTest.resume());
		await drain(reader.page);
		expect((await reader.page.evaluate(() => window.__gapTest.read())).checkpoint).toMatchObject({ gapDetected: false, lastUploadedSeq: 3 });
		expect((await authority.page.evaluate(() => window.__gapTest.inspect())).effects).toBe(2);
	} finally { await releaseActors(actors); }
});

test('two tabs sharing a spread-wrapped IndexedDB store keep both queued writes and replay once', async ({ browser }) => {
	const actors = [], room = randomUUID();
	try {
		const tab1 = await openActor(browser, 'reader', room, 'queue'); actors.push(tab1);
		const authority = await openActor(browser, 'authority-observer', room); actors.push(authority);
		const tab2 = await tab1.context.newPage();
		const queueUrl = process.env.REALTIME_GAP_BASE_URL + '/queue?' + new URLSearchParams({ room });
		await tab2.goto(queueUrl);
		await expect(tab2.getByTestId('ready')).toHaveText('ready');

		await Promise.all([
			tab1.page.evaluate(() => window.__gapTest.pause()),
			tab2.evaluate(() => window.__gapTest.pause())
		]);
		await Promise.all([
			tab1.page.evaluate(() => window.__gapTest.queue('from-tab-1')),
			tab2.evaluate(() => window.__gapTest.queue('from-tab-2'))
		]);
		await Promise.all([
			tab1.page.evaluate(() => window.__gapTest.waitPersisted('from-tab-1')),
			tab2.evaluate(() => window.__gapTest.waitPersisted('from-tab-2'))
		]);

		const stored = await tab1.page.evaluate(() => window.__gapTest.stored());
		expect(stored).toHaveLength(2);
		expect(new Set(stored.map(entry => entry.key)).size).toBe(2);
		expect(stored.map(entry => entry.value.args[1]).sort()).toEqual(['from-tab-1', 'from-tab-2']);

		// Reload tab 1 offline to confirm both rows survive in real IndexedDB.
		await tab1.page.goto(process.env.REALTIME_GAP_BASE_URL + '/queue?' + new URLSearchParams({ room, offline: '1' }));
		await expect(tab1.page.getByTestId('ready')).toHaveText('ready');
		await expect(tab1.page.getByTestId('pending')).toHaveText('2');

		// Resume both tabs concurrently; cross-tab locking prevents duplicate replay.
		await Promise.all([
			tab1.page.evaluate(() => window.__gapTest.resume()),
			tab2.evaluate(() => window.__gapTest.resume())
		]);
		await Promise.all([drain(tab1.page), drain(tab2)]);

		const actual = await authority.page.evaluate(() => window.__gapTest.inspect());
		expect(actual.effects).toBe(2);
		expect(actual.rows.map(row => row.id).sort()).toEqual(['from-tab-1', 'from-tab-2']);
		expect(await tab1.page.evaluate(() => window.__gapTest.stored())).toEqual([]);
	} finally { await releaseActors(actors); }
});
