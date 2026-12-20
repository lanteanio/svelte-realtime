import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { receive, stop, clear } from './helpers/replica-process.mjs';

const url = process.env.REDIS_URL;
const connectionString = process.env.POSTGRES_URL;
const replica = new URL('./helpers/application-replay-replica.mjs', import.meta.url);

function call(worker, action, count, ids) {
	const answer = receive(worker);
	worker.send({ action, count, ids });
	return answer;
}

for (const storage of ['log', 'sortedset', 'stream', 'postgres']) {
	it.skipIf(!url || (storage === 'postgres' && !connectionString))(
		'delivers application-numbered writes across two replicas and resumes with ' + storage, async () => {
			const name = 'rows_' + randomBytes(10).toString('hex');
			const workers = ['a', 'b'].map(id => fork(replica, [name, storage, id], { execArgv: [] }));
			const [a, b] = workers;
			try {
				expect(await Promise.all(workers.map(receive))).toEqual(['ready', 'ready']);
				await call(b, 'write', 1, ['base']);
				await call(a, 'read', 1);

				// A covered gap takes the buffer when present, otherwise the log.
				await call(a, 'offline');
				await call(b, 'write', 2, ['covered']);
				const covered = await call(a, 'resume', 2);
				expect(covered.loads).toBe(1);
				expect(covered.cursors).toEqual(storage === 'log' ? [101] : []);
				expect(covered.rows.map(row => row.id)).toEqual(['base', 'covered']);

				// Commit 103 before 104 but publish it afterwards. A is offline
				// with a cursor below the refused number. B sees both live.
				await call(a, 'offline');
				await call(b, 'hold');
				await call(b, 'write', 3, ['ahead']);
				const late = await call(b, 'release', 4);
				expect(late.rows.map(row => row.seq)).toEqual([101, 102, 104, 103]);
				const resumed = await call(a, 'resume', 4);
				expect(resumed.cursors.at(-1)).toBe(102);
				expect(resumed.rows.map(row => row.seq)).toEqual([101, 102, 103, 104]);

				// A covered resume and a log response must retain the identity
				// of the earlier base event. An exact resend cannot append it.
				await call(a, 'write', undefined, ['repeat']);

				// Repeat the inversion across processes. Let the relay reach
				// A's reader before releasing the earlier writer on A.
				await call(a, 'hold');
				await call(b, 'write', 5, ['overtake']);
				const relayed = await call(a, 'read', 5);
				expect(relayed.rows.map(row => row.seq)).toEqual([101, 102, 103, 104, 106]);
				await call(a, 'release', 6);
				await call(b, 'read', 6);

				// Concurrent writers share one log. An append merge exposes both
				// missing rows and duplicate deliveries on either client.
				const ids = ['a', 'b'].map(writer => Array.from({ length: 32 }, (_, i) => writer + i));
				const expected = ['base', 'covered', 'held-b', 'ahead', 'held-a', 'overtake', ...ids.flat()].sort();
				const readers = await Promise.all(workers.map((worker, i) => call(worker, 'write', expected.length, ids[i])));
				for (const result of readers) {
					expect(result.loads).toBe(1);
					expect(result.rows.map(row => row.id).sort()).toEqual(expected);
					expect(result.rows.map(row => row.seq).sort((a, b) => a - b)).toEqual(expected.map((_, i) => i + 101));
				}
				const bySequence = result => [...result.rows].sort((a, b) => a.seq - b.seq);
				expect(bySequence(readers[0])).toEqual(bySequence(readers[1]));

				// B observed the live jump from 102 to 104. Its next reconnect
				// must take an authoritative snapshot, even after 103 arrived.
				await call(b, 'offline');
				await call(a, 'write', expected.length + 1, ['tail']);
				// A's acknowledgement can beat delivery to B. Keep B offline
				// through that delivery so it cannot overlap the loader snapshot.
				await call(b, 'waitForTail');
				const snapshot = await call(b, 'resume', expected.length + 1);
				expect(snapshot.loads).toBe(2);
				expect(snapshot.rows.map(row => row.id).sort()).toEqual([...expected, 'tail'].sort());
			} finally {
				await Promise.all(workers.map(stop));
				await clear(name, storage);
			}
		}, 60000);
}

// The previous release numbered these streams with the buffer's own counter,
// and such a buffer can outlive the upgrade. Writing without a number leaves
// exactly what it left.
for (const storage of ['sortedset', 'stream', 'postgres']) {
	it.skipIf(!url || (storage === 'postgres' && !connectionString))(
		'keeps every event after an upgrade on a buffer that counted by itself with ' + storage, async () => {
			const name = 'rows_' + randomBytes(10).toString('hex');
			const workers = ['a', 'b'].map(id => fork(replica, [name, storage, id, 'counted'], { execArgv: [] }));
			const [a, b] = workers;
			try {
				expect(await Promise.all(workers.map(receive))).toEqual(['ready', 'ready']);
				const known = ['old0', 'old1', 'old2'];
				for (const reader of workers) expect((await call(reader, 'read', 3)).rows.map(row => row.id)).toEqual(known);
				const ids = ['a', 'b'].map(writer => Array.from({ length: 16 }, (_, i) => writer + i));
				const all = [...known, ...ids.flat()].sort();
				for (const result of await Promise.all(workers.map((worker, i) => call(worker, 'write', all.length, ids[i])))) {
					expect(result.loads).toBe(1);
					expect(result.rows.map(row => row.id).sort()).toEqual(all);
				}
				for (const missed of ['one', 'two']) {
					await call(a, 'offline');
					await call(b, 'write', all.length + 1, [missed]);
					all.push(missed);
					const resumed = await call(a, 'resume', all.length);
					expect(resumed.rows.map(row => row.id).sort()).toEqual(all.toSorted());
				}
			} finally {
				await Promise.all(workers.map(stop));
				await clear(name, storage);
			}
		}, 60000);
}
