import { describe, expect, it } from 'vitest';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import realtime from '../src/vite.js';
import { mockContractPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const encoder = new TextEncoder();

function encode(frame) {
	return encoder.encode(JSON.stringify(frame)).buffer;
}

async function waitForReply(platform, id, timeoutMs = 5000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const hit = platform.sent.find(entry => entry.topic === '__rpc' && entry.event === id);
		if (hit) return hit.data;
		await new Promise(resolve => setTimeout(resolve, 10));
	}
	throw new Error('Timed out waiting for RPC reply ' + id);
}

function hooksSource(ext) {
	if (ext === 'ts') {
		return `import { realtime } from 'svelte-realtime/server';

export const { init, open, message, close, unsubscribe, shutdown } = realtime();

export function upgrade(): { id: string } {
\treturn { id: 'ts-user' };
}
`;
	}
	return `import { realtime } from 'svelte-realtime/server';

export const { init, open, message, close, unsubscribe, shutdown } = realtime();

export function upgrade() {
\treturn { id: 'js-user' };
}
`;
}

function counterSource(ext, initial = 0) {
	if (ext === 'ts') {
		return `// realtime-allow-public
import { live } from 'svelte-realtime/server';

let count: number = ${initial};

export const increment = live((ctx): number => {
\tcount += 1;
\tctx.publish('count', 'set', count);
\treturn count;
});

export const counter = live.stream('count', (): number => count, { merge: 'set' });
`;
	}
	return `// realtime-allow-public
import { live } from 'svelte-realtime/server';

let count = ${initial};

export const increment = live((ctx) => {
\tcount += 1;
\tctx.publish('count', 'set', count);
\treturn count;
});

export const counter = live.stream('count', () => count, { merge: 'set' });
`;
}

describe('hooks.ws and live module extension matrix', () => {
	it.each([
		['js', 'js'],
		['js', 'ts'],
		['ts', 'js'],
		['ts', 'ts']
	])('wires hooks.ws.%s with src/live/counter.%s for RPC, stream, and reload', async (hooksExt, liveExt) => {
		const root = mkdtempSync(join(tmpdir(), `realtime-ext-${hooksExt}-${liveExt}-`));
		const installed = join(root, 'node_modules/svelte-realtime');
		mkdirSync(join(root, 'src/live'), { recursive: true });
		mkdirSync(installed, { recursive: true });
		cpSync(join(packageRoot, 'src'), join(installed, 'src'), { recursive: true });
		cpSync(join(packageRoot, 'package.json'), join(installed, 'package.json'));
		symlinkSync(join(packageRoot, 'node_modules'), join(installed, 'node_modules'), 'junction');

		const hooksFile = join(root, `src/hooks.ws.${hooksExt}`);
		const liveFile = join(root, `src/live/counter.${liveExt}`);
		writeFileSync(hooksFile, hooksSource(hooksExt));
		writeFileSync(liveFile, counterSource(liveExt, 0));
		writeFileSync(join(root, 'index.html'), '<script type="module" src="/src/main.js"></script>');
		writeFileSync(join(root, 'src/main.js'), "import { counter } from '$live/counter'; console.log(counter.current);");

		const plugin = realtime({ typedImports: false, devtools: false });
		let server;
		try {
			server = await createServer({
				root,
				configFile: false,
				logLevel: 'silent',
				server: { host: '127.0.0.1', port: 0, watch: null, fs: { allow: [root, packageRoot] } },
				optimizeDeps: { noDiscovery: true },
				plugins: [{ name: 'vite-plugin-sveltekit-setup', api: { options: { paths: {} } } }, plugin]
			});
			await server.listen();

			// A browser's first request passes through the plugin's startup
			// middleware before a client can send a WebSocket subscription.
			const origin = server.resolvedUrls.local[0];
			for (const url of [origin, new URL('/src/main.js', origin)]) {
				const response = await fetch(url);
				await response.arrayBuffer();
				expect(response.ok).toBe(true);
			}

			const runner = server.environments.ssr.runner;
			const hooks = await runner.import(`/src/hooks.ws.${hooksExt}`);
			const platform = mockContractPlatform();
			await hooks.init({ platform });
			const user = hooks.upgrade();
			expect(user).toEqual({ id: `${hooksExt}-user` });
			const ws = mockWs({ id: user.id });
			hooks.open(ws, { platform });

			hooks.message(ws, { platform, data: encode({ rpc: 'counter/counter', id: 'sub-1', args: [], stream: true }) });
			const subReply = await waitForReply(platform, 'sub-1');
			expect(subReply).toMatchObject({ ok: true, data: 0, topic: 'count' });
			expect(ws.isSubscribed('count')).toBe(true);

			hooks.message(ws, { platform, data: encode({ rpc: 'counter/increment', id: 'inc-1', args: [] }) });
			const firstInc = await waitForReply(platform, 'inc-1');
			expect(firstInc).toMatchObject({ ok: true, data: 1 });

			hooks.message(ws, { platform, data: encode({ rpc: 'counter/increment', id: 'inc-2', args: [] }) });
			const secondInc = await waitForReply(platform, 'inc-2');
			expect(secondInc).toMatchObject({ ok: true, data: 2 });

			expect(platform.published.filter(item => item.topic === 'count' && item.event === 'set').map(item => item.data))
				.toEqual([1, 2]);
			expect(platform.sent.filter(entry => entry.topic === '__rpc' && (entry.data?.ok === false || entry.data?.error)))
				.toEqual([]);

			// Hot-updating the live module preserves registration for both .js and .ts files.
			writeFileSync(liveFile, counterSource(liveExt, 10));
			for (const module of server.environments.ssr.moduleGraph.getModulesByFile(liveFile.replaceAll('\\', '/')) || []) {
				server.environments.ssr.moduleGraph.invalidateModule(module);
			}
			await plugin.handleHotUpdate({ file: liveFile, server });

			hooks.message(ws, { platform, data: encode({ rpc: 'counter/increment', id: 'inc-3', args: [] }) });
			const reloadedInc = await waitForReply(platform, 'inc-3');
			expect(reloadedInc).toMatchObject({ ok: true, data: 11 });

			hooks.unsubscribe(ws, 'count', { platform });
			hooks.close(ws, { platform });
			await hooks.shutdown({ platform });
		} finally {
			await server?.close();
			const deps = join(installed, 'node_modules');
			if (existsSync(deps)) unlinkSync(deps);
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);
});
