import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { receive, stop, clear } from './helpers/replica-process.mjs';

const replica = new URL('./helpers/topic-factory-replica.mjs', import.meta.url);
function call(worker, action, label, count) {
	const answer = receive(worker);
	worker.send({ action, label, count });
	return answer;
}

it.skipIf(!process.env.REDIS_URL)('replays validating topics across four Redis workers without a subscriber on either publisher', async () => {
	const name = 'factory_' + randomBytes(10).toString('hex');
	const workers = ['writer', 'public', 'viewer', 'cron'].map(role => fork(replica, [name, role], { execArgv: [] }));
	const [writer, guest, viewer, cron] = workers;
	const readers = (action, label, count) => Promise.all([guest, viewer].map(worker => call(worker, action, label, count)));
	const scopes = ['public', 'globex'];
	const labels = [];
	const values = scope => labels.map(label => scope + '-' + label);
	async function send(label, scheduled = false) {
		expect(await call(scheduled ? cron : writer, scheduled ? 'cron' : 'write', label)).toBe(label);
		labels.push(label);
		const logs = await call(writer, 'logs', null, labels.length);
		for (const scope of [...scopes, 'acme']) {
			for (const key of ['feed', 'settings', 'numeric']) {
				expect(logs[scope][key].events.map(event => event.data)).toEqual(values(scope));
			}
		}
		return logs;
	}

	try {
		expect(await Promise.all(workers.map(receive))).toEqual(workers.map(() => 'ready'));
		const first = await send('first');
		const online = await readers('read', 'first');
		for (const [i, state] of online.entries()) {
			const scope = scopes[i];
			expect(state.loads).toEqual({ feed: 1, settings: 1, numeric: 1 });
			expect(state.answers).toHaveLength(1);
			expect(state.feed).toEqual(values(scope));
			expect(state.numeric).toEqual(values(scope));
			expect(state.frames).toHaveLength(1);
			expect(state.frames[0]).toMatchObject({ seq: 1, epoch: first[scope].feed.epoch, data: scope + '-first' });
		}

		await readers('offline');
		await send('one');
		await send('two');
		await send('three', true);
		const resumed = await readers('resume', 'three');
		for (const [i, state] of resumed.entries()) {
			const wanted = values(scopes[i]);
			expect(state.feed).toEqual(wanted);
			expect(state.numeric).toEqual(wanted);
			expect(state.settings).toBe(wanted.at(-1));
			expect(state.loads).toEqual({ feed: 1, settings: 1, numeric: 1 });
			expect(state.answers).toHaveLength(2);
			expect(state.answers[1].replay).toBe(true);
			expect(state.answers[1].data.map(event => event.data)).toEqual(wanted.slice(1));
		}

		// A direct platform publish can carry the sender's generation. It
		// must not discard the feed, whose empty loader cannot rebuild it.
		for (const label of ['raw', 'again']) {
			await call(writer, 'direct', label);
			await readers('raw', label);
		}
		const local = await call(guest, 'context');
		expect(local.events.map(event => event.data)).toEqual(['exact']);
		expect(local.diagnostics).toHaveLength(1);
		expect(await call(guest, 'capacity')).toBe(1002);
		const confirmed = await readers('read', 'three');
		for (const [i, state] of confirmed.entries()) {
			const scope = scopes[i];
			expect(state.feed).toEqual([...values(scope), scope + '-raw', scope + '-again']);
			expect(state.answers.length).toBeLessThanOrEqual(3);
		}

		await call(writer, 'clear');
		await call(writer, 'write', 'reset');
		const reset = await Promise.all([call(guest, 'reset', null, 1002), call(viewer, 'reset', null, 1)]);
		for (const [i, state] of reset.entries()) {
			expect(state.feed).not.toContain(scopes[i] + '-first');
			expect(state.answers.at(-1).replay).not.toBe(true);
		}
	} finally {
		await Promise.all(workers.map(stop));
		await clear(name);
	}
}, 90000);
