// A page that dies while its queue uploads leaves the next one only what its
// store says. An edit that was sent may have run, so it is not repeated once the
// server has forgotten it. One that was still waiting for its turn never ran,
// and has to run then. Real processes: the page is killed, not closed.

import { fork } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { live, realtime, __register, _prepareHmr, _resetLifecycle } from '../src/server.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/shared/runtime.js';

const THREE_DAYS = 3 * 24 * 3600_000;
const PAGE = fileURLToPath(new URL('./helpers/offline-page.mjs', import.meta.url));

let server, folder, ahead, effects;
/** @type {Set<import('node:child_process').ChildProcess>} */
const pages = new Set();

beforeAll(async () => {
	setRuntimeEnv({ clock: {
		now: () => Date.now() + ahead,
		wallEpoch: () => Date.now() + ahead,
		monotonic: () => performance.timeOrigin + performance.now() + ahead
	} });
	_resetLifecycle();
	__register('crash/edit', live.idempotent({}, async (_ctx, n) => { effects.push(n); return n; }));
	server = await createTestServer({ handler: { ...realtime(), upgrade: () => ({ id: 'ann' }) } });
});
beforeEach(() => {
	ahead = 0;
	effects = [];
	folder = mkdtempSync(join(tmpdir(), 'offline-crash-'));
});
afterEach(async () => {
	for (const page of pages) await kill(page);
	rmSync(folder, { recursive: true, force: true });
});
afterAll(async () => {
	await server?.close();
	_prepareHmr();
	resetRuntimeEnv();
});

function kill(page) {
	pages.delete(page);
	return new Promise((resolve) => {
		page.once('exit', resolve);
		page.kill('SIGKILL');
	});
}

/** Open a page and return it with a function that waits for one of its messages. */
async function openPage(replay) {
	const page = fork(PAGE, [server.wsUrl, folder, String(ahead), replay], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
	pages.add(page);
	let errors = '';
	page.stderr?.on('data', (chunk) => { errors += chunk; });
	const messages = [];
	const wanted = new Set();
	page.on('message', (message) => { messages.push(message); for (const check of wanted) check(); });
	const message = (matches) => new Promise((resolve, reject) => {
		const gone = () => reject(new Error('The page ended: ' + errors));
		const check = () => {
			const found = messages.find(matches);
			if (!found) return;
			wanted.delete(check);
			page.off('exit', gone);
			resolve(found);
		};
		wanted.add(check);
		page.once('exit', gone);
		check();
	});
	await message(({ type }) => type === 'ready');
	return { page, message };
}

const storedEdits = () => readdirSync(folder).filter((name) => name.startsWith('q')).sort()
	.map((name) => JSON.parse(readFileSync(join(folder, name), 'utf8')));
const upTo = (n, from = 1) => Array.from({ length: n - from + 1 }, (_, i) => from + i);

it.each([['sequential', 3, 1], ['concurrent', 14, 10]])('a page killed during a %s upload leaves edits that were not sent for the next one to run', async (replay, count, sent) => {
	const first = await openPage(replay);
	first.page.send({ type: 'queue', count });
	await first.message((message) => message.type === 'held' && message.count === sent);
	await kill(first.page);
	expect(effects.toSorted((a, b) => a - b)).toEqual(upTo(sent));
	expect(storedEdits().map(({ args, sentAt }) => [args[0], sentAt !== undefined])).toEqual(upTo(count).map((n) => [n, n <= sent]));

	ahead = THREE_DAYS;
	const second = await openPage(replay);
	second.page.send({ type: 'drain' });
	const { reports } = await second.message(({ type }) => type === 'drained');
	expect(effects.toSorted((a, b) => a - b)).toEqual(upTo(count));
	expect(reports.toSorted((a, b) => a.edit - b.edit)).toEqual(upTo(sent).map((edit) => ({ edit, code: 'IDEMPOTENCY_KEY_EXPIRED' })));
}, 20_000);
