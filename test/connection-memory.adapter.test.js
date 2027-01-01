// What a page that follows a stream, or is in a room, leaves on the heap of the
// server. Everything here exists once for each of them, so a table made for each
// connection shows up as kilobytes.

import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));

it('stays small for a reader and for a member of a room', async () => {
	const { stdout } = await promisify(execFile)(process.execPath, ['--expose-gc', 'bench/connection-memory.mjs'], { cwd: root, env: { ...process.env, MEMORY_OF: root }, windowsHide: true });
	const bytes = JSON.parse(stdout.slice(stdout.lastIndexOf('\n{') + 1));
	// 804 and 1,372 bytes on Node 24.
	expect(bytes['a reader of a shared list']).toBeLessThan(1200);
	expect(bytes['a member of a room of 50']).toBeLessThan(1600);
}, 60_000);
