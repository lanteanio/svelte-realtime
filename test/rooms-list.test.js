import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compileModule } from 'svelte/compiler';

let probeDir = '';
let RoomsList;

beforeAll(async () => {
	probeDir = mkdtempSync(join(tmpdir(), 'sr-rooms-list-'));
	const source = readFileSync(resolve(import.meta.dirname, '..', 'src', 'client-rooms.svelte.js'), 'utf8');
	const { js } = compileModule(source, { filename: 'client-rooms.svelte.js', generate: 'client' });
	const out = join(probeDir, 'client-rooms.mjs');
	writeFileSync(out, js.code, 'utf8');
	({ RoomsList } = await import(pathToFileURL(out).href));
});

afterAll(() => {
	if (probeDir) rmSync(probeDir, { recursive: true, force: true });
});

function makeStream(initial = []) {
	let current = initial;
	const subs = new Set();
	return {
		subscribe(fn) {
			subs.add(fn);
			fn(current);
			return () => subs.delete(fn);
		},
		set(next) {
			current = next;
			for (const fn of subs) fn(current);
		}
	};
}

describe('RoomsList room key derivation', () => {
	it('avoids key collisions between multi-arg rooms containing colons or different types', () => {
		const stream = makeStream([
			{ topic: 'r:1', args: ['a:b', 'c'], count: 2, meta: { name: 'first' } },
			{ topic: 'r:2', args: ['a', 'b:c'], count: 5, meta: { name: 'second' } },
			{ topic: 'r:3', args: [1, '2'], count: 3, meta: { name: 'num-str' } },
			{ topic: 'r:4', args: ['1', 2], count: 4, meta: { name: 'str-num' } }
		]);
		const lobby = new RoomsList({ stream });
		try {
			expect(lobby.rooms.size).toBe(4);
			expect(lobby.rooms.get('["a:b","c"]')).toEqual({ args: ['a:b', 'c'], count: 2, meta: { name: 'first' } });
			expect(lobby.rooms.get('["a","b:c"]')).toEqual({ args: ['a', 'b:c'], count: 5, meta: { name: 'second' } });
			expect(lobby.rooms.get('[1,"2"]')).toEqual({ args: [1, '2'], count: 3, meta: { name: 'num-str' } });
			expect(lobby.rooms.get('["1",2]')).toEqual({ args: ['1', 2], count: 4, meta: { name: 'str-num' } });
		} finally {
			lobby.destroy();
		}
	});

	it('reports the status of its stream, so an empty lobby differs from one that did not load', () => {
		const stream = { ...makeStream(), status: makeStream('loading') };
		const lobby = new RoomsList({ stream });
		expect(lobby.status).toBe('loading');
		stream.status.set('error');
		expect(lobby.status).toBe('error');
		lobby.destroy();
		stream.status.set('connected');
		expect(lobby.status).toBe('error');
	});

	it('preserves single-arg and topic keys and drops malformed empty entries', () => {
		const stream = makeStream([
			{ topic: 'game:7', args: ['7'], count: 1, meta: { name: 'g7' } },
			{ topic: 'lobby', args: [], count: 3, meta: { name: 'main' } },
			{ args: [], count: 9, meta: { name: 'malformed' } },
			null
		]);
		const lobby = new RoomsList({ stream });
		try {
			expect(lobby.rooms.size).toBe(2);
			expect(lobby.rooms.get('7')).toEqual({ args: ['7'], count: 1, meta: { name: 'g7' } });
			expect(lobby.rooms.get('lobby')).toEqual({ args: [], count: 3, meta: { name: 'main' } });
			expect(lobby.rooms.has(undefined)).toBe(false);
		} finally {
			lobby.destroy();
		}
	});
});
