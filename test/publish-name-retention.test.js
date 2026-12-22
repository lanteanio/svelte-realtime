import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';

it('remembers a name without the large text it was cut from', () => {
	const guard = new URL('../src/server/publish-guard.js', import.meta.url);
	const script = `
		import { _assertPublishNames } from ${JSON.stringify(guard.href)};
		const heap = () => {
			for (let i = 0; i < 3; i++) global.gc();
			return process.memoryUsage().heapUsed;
		};
		function populate() {
			for (let i = 0; i < 24; i++) {
				const source = ('topic-' + i + '-').padEnd(1024 * 1024, 'x');
				_assertPublishNames(source.slice(0, 32), source.slice(0, 256));
			}
			// The last topic and event are held as passed; the 24 before them must be gone.
			_assertPublishNames('last-topic', 'last-event');
		}
		const before = heap();
		populate();
		console.log(heap() - before);
	`;
	const retained = execFileSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', script], {
		encoding: 'utf8', windowsHide: true, timeout: 10000
	});
	expect(Number(retained)).toBeLessThan(4 * 1024 * 1024);
}, 15000);
