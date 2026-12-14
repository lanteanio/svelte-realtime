#!/usr/bin/env node
// Real Safari smoke test via Apple's W3C WebDriver (`safaridriver`):
// starts the scaffolded counter app, opens two Safari windows, clicks the
// increment button in window 1, and verifies both windows observe the live
// WebSocket update.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { compile } from 'svelte/compiler';
import { createTestServer } from 'svelte-adapter-uws/testing';
import svelteRealtime from '../src/vite.js';
import { isScriptEntry } from './script-entry.js';

const W3C_ELEMENT_KEY = 'element-6066-11e4-a52e-4f735466cecf';

function scaffoldTemplate(cliSource, pathParts) {
	const escaped = pathParts.map(part => part.replace(/[.+]/g, '\\$&')).join("', '");
	const match = cliSource.match(new RegExp(`join\\(dest, '${escaped}'\\),\\s*(\`[\\s\\S]*?\`)`));
	if (!match) throw new Error('Scaffold template not found: ' + pathParts.join('/'));
	return new Function(`return ${match[1]}`)();
}

async function freePort() {
	return new Promise((resolve, reject) => {
		const srv = createNetServer();
		srv.once('error', reject);
		srv.listen(0, '127.0.0.1', () => {
			const addr = srv.address();
			const port = typeof addr === 'object' && addr ? addr.port : 0;
			srv.close(err => (err ? reject(err) : resolve(port)));
		});
	});
}

function sleep(ms) {
	return new Promise(resolve => setTimeout(resolve, ms));
}

async function webdriver(baseUrl, method, path, body) {
	const root = baseUrl.replace(/\/+$/, '');
	/** @type {RequestInit} */
	const init = { method };
	if (body !== undefined) {
		init.headers = { 'content-type': 'application/json; charset=utf-8' };
		init.body = JSON.stringify(body);
	}
	const res = await fetch(root + path, init);
	const text = await res.text();
	let payload;
	try {
		payload = text ? JSON.parse(text) : {};
	} catch {
		throw new Error(`WebDriver ${method} ${path} returned non-JSON (${res.status}): ${text.slice(0, 200)}`);
	}
	if (!res.ok || (payload.value && typeof payload.value === 'object' && typeof payload.value.error === 'string')) {
		const err = payload.value?.error || `HTTP ${res.status}`;
		const msg = payload.value?.message || text.slice(0, 200);
		throw new Error(`WebDriver ${method} ${path} failed (${err}): ${msg}`);
	}
	return payload.value;
}

/**
 * Poll a WebDriver `/status` endpoint until ready, failing immediately if an
 * owned `driverProc` exits or emits a spawn error before becoming ready.
 *
 * @param {string} baseUrl
 * @param {{ timeoutMs?: number, pollIntervalMs?: number, driverProc?: import('node:child_process').ChildProcess | null }} [opts]
 */
export async function waitForDriverReady(baseUrl, { timeoutMs = 15000, pollIntervalMs = 100, driverProc = null } = {}) {
	let earlyFailure = null;
	const onError = (err) => {
		earlyFailure = new Error(`safaridriver failed to start: ${err.message}`);
	};
	const onExit = (code, signal) => {
		earlyFailure = new Error(`safaridriver exited before becoming ready (code=${code}, signal=${signal})`);
	};
	if (driverProc) {
		if (driverProc.exitCode !== null || driverProc.signalCode !== null) {
			onExit(driverProc.exitCode, driverProc.signalCode);
		} else {
			driverProc.once('error', onError);
			driverProc.once('exit', onExit);
		}
	}
	try {
		const deadline = Date.now() + timeoutMs;
		let lastErr;
		while (Date.now() < deadline) {
			if (earlyFailure) throw earlyFailure;
			try {
				const status = await webdriver(baseUrl, 'GET', '/status');
				if (status && status.ready !== false) return;
			} catch (err) {
				lastErr = err;
			}
			if (earlyFailure) throw earlyFailure;
			await sleep(pollIntervalMs);
		}
		if (earlyFailure) throw earlyFailure;
		throw new Error(`safaridriver did not become ready within ${timeoutMs}ms${lastErr ? `: ${lastErr.message}` : ''}`);
	} finally {
		if (driverProc) {
			driverProc.off('error', onError);
			driverProc.off('exit', onExit);
		}
	}
}

async function stopChildProcess(proc, timeoutMs = 5000) {
	if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
	await new Promise((resolve) => {
		let settled = false;
		let killTimer, giveUpTimer;
		const done = () => {
			if (settled) return;
			settled = true;
			clearTimeout(killTimer);
			clearTimeout(giveUpTimer);
			proc.off('exit', done);
			proc.off('error', done);
			resolve();
		};
		proc.once('exit', done);
		proc.once('error', done);
		try { proc.kill('SIGTERM'); } catch { done(); return; }
		killTimer = setTimeout(() => {
			if (proc.exitCode === null && proc.signalCode === null) {
				try { proc.kill('SIGKILL'); } catch { /* ignore */ }
			}
		}, timeoutMs);
		giveUpTimer = setTimeout(done, timeoutMs + 1000);
	});
}

async function pollUntil(fn, description, timeoutMs = 15000, intervalMs = 100) {
	const deadline = Date.now() + timeoutMs;
	let lastValue;
	while (Date.now() < deadline) {
		lastValue = await fn();
		if (lastValue !== null && lastValue !== undefined && lastValue !== false) return lastValue;
		await sleep(intervalMs);
	}
	throw new Error(`Timed out waiting for ${description} (last value: ${JSON.stringify(lastValue)})`);
}

/**
 * Start the scaffolded counter app backed by the real Vite plugin and adapter.
 */
export async function startCounterApp() {
	const cli = readFileSync(new URL('../src/cli.js', import.meta.url), 'utf8');
	const liveDir = mkdtempSync(join(tmpdir(), 'realtime-safari-counter-'));
	let vite, adapter;
	const cleanup = async () => {
		try {
			await Promise.allSettled([
				Promise.resolve().then(() => vite?.close()),
				Promise.resolve().then(() => adapter?.close())
			]);
		} finally {
			rmSync(liveDir, { recursive: true, force: true });
		}
	};
	try {
		writeFileSync(join(liveDir, 'counter.ts'), scaffoldTemplate(cli, ['src', 'live', 'counter.ts']));
		const compiled = compile(scaffoldTemplate(cli, ['src', 'routes', '+page.svelte']), {
			filename: 'generated/+page.svelte',
			generate: 'client',
			dev: true
		});
		const source = (rel) => fileURLToPath(new URL('../src/' + rel, import.meta.url));
		vite = await createViteServer({
			configFile: false,
			logLevel: 'silent',
			root: fileURLToPath(new URL('..', import.meta.url)),
			server: { host: '127.0.0.1', port: 0, watch: null },
			resolve: {
				alias: [
					{ find: /^svelte-realtime\/server$/, replacement: source('server.js') },
					{ find: /^svelte-realtime\/client$/, replacement: source('client.js') }
				]
			},
			optimizeDeps: {
				noDiscovery: true,
				include: ['svelte', 'svelte/store', 'svelte/internal/client', 'svelte/internal/disclose-version', 'svelte/internal/flags/legacy', 'svelte-adapter-uws/client']
			},
			plugins: [svelteRealtime({ dir: liveDir, devtools: false, typedImports: false }), {
				name: 'safari-counter-smoke-fixture',
				configureServer(server) {
					server.middlewares.use((req, res, next) => {
						if (req.url !== '/') return next();
						res.setHeader('Content-Type', 'text/html');
						res.end('<!doctype html><html lang="en"><head><title>Counter</title></head><body><main></main><script type="module" src="/counter-entry.js"></script></body></html>');
					});
				},
				resolveId(id) {
					if (id === '/counter-entry.js' || id === 'virtual:counter-page') return '\0' + id;
				},
				load(id) {
					if (id === '\0/counter-entry.js') {
						return `import { configure } from 'svelte-realtime/client';
configure({ url: ${JSON.stringify(adapter.wsUrl)} });
const { mount } = await import('svelte');
const { default: Page } = await import('virtual:counter-page');
mount(Page, { target: document.querySelector('main') });`;
					}
					if (id === '\0virtual:counter-page') return compiled.js.code;
				}
			}]
		});
		const serverMod = await vite.ssrLoadModule('svelte-realtime/server');
		await vite.ssrLoadModule('/@svelte-realtime-registry');
		adapter = await createTestServer({ handler: serverMod.realtime() });
		await vite.listen();
		const addr = vite.httpServer.address();
		const port = typeof addr === 'object' && addr ? addr.port : 0;
		const origin = `http://127.0.0.1:${port}`;
		return { origin, close: cleanup };
	} catch (err) {
		await cleanup();
		throw err;
	}
}

/**
 * Drive two Safari windows through a single W3C WebDriver session:
 * open both on the counter app, click increment in window 1, and assert both
 * windows display the incremented count.
 *
 * @param {{ origin: string, driverUrl: string, timeoutMs?: number, pollIntervalMs?: number }} opts
 */
export async function runSafariSmoke({ origin, driverUrl, timeoutMs = 15000, pollIntervalMs = 100 }) {
	const readCountScript = `
		const el = document.querySelector('[role="status"]');
		const match = /Count:\\s*(\\d+)/.exec(el?.textContent ?? '');
		return match ? Number(match[1]) : null;
	`;
	const findIncrementButtonScript = `
		for (const btn of document.querySelectorAll('button')) {
			if ((btn.textContent || '').trim() === 'Increase count by one' && !btn.disabled) return btn;
		}
		return null;
	`;

	const created = await webdriver(driverUrl, 'POST', '/session', {
		capabilities: { alwaysMatch: { browserName: 'safari' } }
	});
	const sessionId = created?.sessionId;
	assert.ok(typeof sessionId === 'string' && sessionId.length > 0, 'WebDriver did not return a sessionId');

	try {
		const window1 = await webdriver(driverUrl, 'GET', `/session/${sessionId}/window`);
		assert.ok(typeof window1 === 'string' && window1.length > 0, 'WebDriver did not return a handle for window 1');
		await webdriver(driverUrl, 'POST', `/session/${sessionId}/url`, { url: origin });
		const before = await pollUntil(
			() => webdriver(driverUrl, 'POST', `/session/${sessionId}/execute/sync`, { script: readCountScript, args: [] }),
			'window 1 initial count',
			timeoutMs,
			pollIntervalMs
		);

		const createdWindow = await webdriver(driverUrl, 'POST', `/session/${sessionId}/window/new`, { type: 'window' });
		const window2 = createdWindow?.handle;
		assert.ok(typeof window2 === 'string' && window2.length > 0, 'WebDriver did not return a handle for window 2');

		await webdriver(driverUrl, 'POST', `/session/${sessionId}/window`, { handle: window2 });
		await webdriver(driverUrl, 'POST', `/session/${sessionId}/url`, { url: origin });
		const window2Before = await pollUntil(
			() => webdriver(driverUrl, 'POST', `/session/${sessionId}/execute/sync`, { script: readCountScript, args: [] }),
			'window 2 initial count',
			timeoutMs,
			pollIntervalMs
		);
		assert.equal(window2Before, before, 'window 2 should show the same initial count as window 1');

		await webdriver(driverUrl, 'POST', `/session/${sessionId}/window`, { handle: window1 });
		const buttonRef = await pollUntil(
			() => webdriver(driverUrl, 'POST', `/session/${sessionId}/execute/sync`, { script: findIncrementButtonScript, args: [] }),
			'enabled increment button in window 1',
			timeoutMs,
			pollIntervalMs
		);
		const elementId = buttonRef?.[W3C_ELEMENT_KEY];
		assert.ok(typeof elementId === 'string' && elementId.length > 0, 'Increment button did not resolve to a W3C element reference');
		await webdriver(driverUrl, 'POST', `/session/${sessionId}/element/${encodeURIComponent(elementId)}/click`, {});

		const expected = before + 1;
		await pollUntil(async () => {
			const count = await webdriver(driverUrl, 'POST', `/session/${sessionId}/execute/sync`, { script: readCountScript, args: [] });
			return count === expected ? true : null;
		}, `window 1 count to reach ${expected}`, timeoutMs, pollIntervalMs);

		await webdriver(driverUrl, 'POST', `/session/${sessionId}/window`, { handle: window2 });
		await pollUntil(async () => {
			const count = await webdriver(driverUrl, 'POST', `/session/${sessionId}/execute/sync`, { script: readCountScript, args: [] });
			return count === expected ? true : null;
		}, `window 2 count to reach ${expected}`, timeoutMs, pollIntervalMs);

		return { before, after: expected };
	} finally {
		try {
			await webdriver(driverUrl, 'DELETE', `/session/${sessionId}`);
		} catch { /* best-effort teardown */ }
	}
}

if (isScriptEntry(import.meta.url)) {
	const externalDriver = process.env.SAFARIDRIVER_URL;
	if (!externalDriver && process.platform !== 'darwin') {
		console.error('Safari smoke test requires macOS with safaridriver (or SAFARIDRIVER_URL).');
		process.exit(1);
	}
	const app = await startCounterApp();
	let driverProc = null;
	try {
		let driverUrl = externalDriver;
		if (!driverUrl) {
			const port = await freePort();
			driverUrl = `http://127.0.0.1:${port}`;
			driverProc = spawn('/usr/bin/safaridriver', ['-p', String(port)], { stdio: 'inherit' });
			// Always attach an error listener immediately so ENOENT/EACCES never becomes uncaught.
			driverProc.on('error', () => {});
			await waitForDriverReady(driverUrl, { driverProc });
		}
		const result = await runSafariSmoke({ origin: app.origin, driverUrl });
		console.log(`safari-smoke: counter updated from ${result.before} to ${result.after} across two real Safari windows`);
	} finally {
		await stopChildProcess(driverProc);
		await app.close();
	}
}
