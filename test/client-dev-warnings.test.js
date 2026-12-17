// Dev-only client warnings follow the environment flags a bundler provides.
// A browser has no `process`, so each case bundles the RPC client with the
// browser conditions and the defines of one environment, then runs it in a
// context without `process`. The neutral platform keeps the bundler from
// adding a `process.env.NODE_ENV` of its own.
import { expect, it } from 'vitest';
import { rolldown } from 'rolldown';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';

const rpc = fileURLToPath(new URL('../src/client/rpc.js', import.meta.url));
const ARGUMENT = 'non-JSON-serializable argument';
const COALESCE = 'coalesced two or more identical calls';

/** @param {Record<string, string>} define */
async function bundle(define) {
	const build = await rolldown({
		input: rpc,
		platform: 'neutral',
		resolve: { conditionNames: ['browser', 'import', 'default'] },
		transform: { define },
		logLevel: 'silent'
	});
	try {
		const { output } = await build.generate({ format: 'iife', name: 'client', minify: true });
		return output[0].code;
	} finally {
		await build.close();
	}
}

/** @param {string} code */
function warningsFrom(code) {
	/** @type {string[]} */
	const warnings = [];
	const context = {
		console: { warn: (/** @type {any[]} */ ...args) => warnings.push(args.join(' ')), log() {}, error() {} },
		TextEncoder, TextDecoder, queueMicrotask,
		// Calls stay pending; no timer outlives the test.
		setTimeout: () => 0, clearTimeout() {}
	};
	const call = runInNewContext(code + '\n;client', context).__rpc('chat/ping');
	for (const args of [[() => 1], [1], [1]]) call(...args).catch(() => {});
	return warnings;
}

it.each([
	['Vite dev server', true, {
		'process.env.NODE_ENV': '"development"',
		'import.meta.env': '{ "DEV": true, "PROD": false, "MODE": "development", "SSR": false }'
	}],
	['Vite production build', false, {
		'process.env.NODE_ENV': '"production"',
		'import.meta.env': '{ "DEV": false, "PROD": true, "MODE": "production", "SSR": false }',
		'import.meta.env.DEV': 'false',
		'import.meta.env.PROD': 'true',
		'import.meta.env.MODE': '"production"',
		'import.meta.env.SSR': 'false'
	}],
	['no import.meta.env and no process', false, { 'import.meta.env': 'undefined' }]
])('browser RPC warnings follow the environment: %s', async (_name, dev, define) => {
	const code = await bundle(define);
	const warnings = warningsFrom(code);
	expect(warnings.some((text) => text.includes(ARGUMENT))).toBe(dev);
	expect(warnings.some((text) => text.includes(COALESCE))).toBe(dev);
	if (define['import.meta.env.PROD'] === 'true') {
		expect(code).not.toContain(ARGUMENT);
		expect(code).not.toContain(COALESCE);
	}
});
