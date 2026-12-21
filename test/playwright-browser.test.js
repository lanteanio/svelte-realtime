import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chromium, firefox, webkit } from '@playwright/test';
import { selectedBrowser, playwrightUseOptions, launchSelectedBrowser } from './helpers/playwright-browser.js';
import { runSafariSmoke, waitForDriverReady } from '../scripts/safari-smoke.mjs';

afterEach(() => {
	vi.restoreAllMocks();
});

describe('E2E_BROWSER selection helper', () => {
	it('defaults to chromium and supports firefox, webkit, and msedge', () => {
		expect(selectedBrowser({})).toBe('chromium');
		expect(selectedBrowser({ E2E_BROWSER: '' })).toBe('chromium');
		expect(selectedBrowser({ E2E_BROWSER: 'chromium' })).toBe('chromium');
		expect(selectedBrowser({ E2E_BROWSER: 'Firefox' })).toBe('firefox');
		expect(selectedBrowser({ E2E_BROWSER: 'webkit' })).toBe('webkit');
		expect(selectedBrowser({ E2E_BROWSER: 'msedge' })).toBe('msedge');
		expect(() => selectedBrowser({ E2E_BROWSER: 'safari' })).toThrow(/Unsupported E2E_BROWSER/);
	});

	it('builds silent Firefox prefs and Edge channel options', () => {
		expect(playwrightUseOptions({})).toEqual({ headless: true, browserName: 'chromium' });
		expect(playwrightUseOptions({ E2E_BROWSER: 'firefox' })).toEqual({
			headless: true,
			browserName: 'firefox',
			launchOptions: { firefoxUserPrefs: { 'media.volume_scale': '0.0' } }
		});
		expect(playwrightUseOptions({ E2E_BROWSER: 'webkit' })).toEqual({
			headless: true,
			browserName: 'webkit'
		});
		expect(playwrightUseOptions({ E2E_BROWSER: 'msedge' })).toEqual({
			headless: true,
			browserName: 'chromium',
			channel: 'msedge'
		});
	});

	it('launches the requested engine with silent Firefox prefs merged over overrides', async () => {
		const fakeBrowser = { close: vi.fn() };
		const crSpy = vi.spyOn(chromium, 'launch').mockResolvedValue(/** @type {any} */ (fakeBrowser));
		const ffSpy = vi.spyOn(firefox, 'launch').mockResolvedValue(/** @type {any} */ (fakeBrowser));
		const wkSpy = vi.spyOn(webkit, 'launch').mockResolvedValue(/** @type {any} */ (fakeBrowser));

		await launchSelectedBrowser({}, {});
		expect(crSpy).toHaveBeenLastCalledWith({ headless: true });

		await launchSelectedBrowser({ firefoxUserPrefs: { 'network.dns.disableIPv6': true } }, { E2E_BROWSER: 'firefox' });
		expect(ffSpy).toHaveBeenLastCalledWith({
			headless: true,
			firefoxUserPrefs: { 'media.volume_scale': '0.0', 'network.dns.disableIPv6': true }
		});

		await launchSelectedBrowser({}, { E2E_BROWSER: 'webkit' });
		expect(wkSpy).toHaveBeenLastCalledWith({ headless: true });

		await launchSelectedBrowser({}, { E2E_BROWSER: 'msedge' });
		expect(crSpy).toHaveBeenLastCalledWith({ headless: true, channel: 'msedge' });
	});

	it.each(['e2e', 'client-recovery', 'chaos'])('stops the %s suite on a misspelled browser', suite => {
		const path = file => fileURLToPath(new URL(file, import.meta.url));
		const result = spawnSync(process.execPath, [path('../node_modules/@playwright/test/cli.js'), 'test', '--list', '--config', path(suite + '/playwright.config.js')], {
			encoding: 'utf8', timeout: 30000, windowsHide: true, env: { ...process.env, E2E_BROWSER: 'firefoxx' }
		});
		expect(result.stdout + result.stderr).toContain("Unsupported E2E_BROWSER='firefoxx'");
		expect(result.status).toBe(1);
	}, 40000);
});

describe('Safari W3C WebDriver smoke runner', () => {
	it('fails fast when safaridriver exits before becoming ready', async () => {
		const proc = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
		setTimeout(() => {
			proc.exitCode = 1;
			proc.emit('exit', 1, null);
		}, 20);
		await expect(
			waitForDriverReady('http://127.0.0.1:1', { timeoutMs: 5000, pollIntervalMs: 10, driverProc: /** @type {any} */ (proc) })
		).rejects.toThrow(/exited before becoming ready \(code=1/);
	});

	it('drives two windows through one WebDriver session, clicks increment, and verifies both windows update', async () => {
		const calls = [];
		let count = 0;
		let activeWindow = 'win-1';
		const visitedUrls = new Map();
		const sessionId = 'safari-session-1';
		let deleted = false;

		const server = createServer((req, res) => {
			let raw = '';
			req.on('data', chunk => { raw += chunk; });
			req.on('end', () => {
				const body = raw ? JSON.parse(raw) : undefined;
				calls.push({ method: req.method, url: req.url, body });
				res.setHeader('content-type', 'application/json');

				if (req.method === 'POST' && req.url === '/session') {
					res.end(JSON.stringify({ value: { sessionId, capabilities: { browserName: 'safari' } } }));
					return;
				}
				if (req.method === 'GET' && req.url === `/session/${sessionId}/window`) {
					res.end(JSON.stringify({ value: activeWindow }));
					return;
				}
				if (req.method === 'POST' && req.url === `/session/${sessionId}/window/new`) {
					res.end(JSON.stringify({ value: { handle: 'win-2', type: 'window' } }));
					return;
				}
				if (req.method === 'POST' && req.url === `/session/${sessionId}/window`) {
					activeWindow = body.handle;
					res.end(JSON.stringify({ value: null }));
					return;
				}
				if (req.method === 'POST' && req.url === `/session/${sessionId}/url`) {
					visitedUrls.set(activeWindow, body.url);
					res.end(JSON.stringify({ value: null }));
					return;
				}
				if (req.method === 'POST' && req.url === `/session/${sessionId}/execute/sync`) {
					if (body.script.includes('Increase count by one')) {
						res.end(JSON.stringify({ value: { 'element-6066-11e4-a52e-4f735466cecf': 'btn-inc' } }));
					} else {
						res.end(JSON.stringify({ value: count }));
					}
					return;
				}
				if (req.method === 'POST' && req.url === `/session/${sessionId}/element/btn-inc/click`) {
					count += 1;
					res.end(JSON.stringify({ value: null }));
					return;
				}
				if (req.method === 'DELETE' && req.url === `/session/${sessionId}`) {
					deleted = true;
					res.end(JSON.stringify({ value: null }));
					return;
				}
				res.writeHead(404).end(JSON.stringify({ value: { error: 'unknown command', message: req.url } }));
			});
		});

		await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
		const { port } = server.address();
		try {
			const result = await runSafariSmoke({
				origin: 'http://127.0.0.1:43210',
				driverUrl: `http://127.0.0.1:${port}/`,
				timeoutMs: 2000,
				pollIntervalMs: 10
			});
			expect(result).toEqual({ before: 0, after: 1 });
			expect(visitedUrls.get('win-1')).toBe('http://127.0.0.1:43210');
			expect(visitedUrls.get('win-2')).toBe('http://127.0.0.1:43210');
			expect(deleted).toBe(true);
			expect(calls.some(c => c.method === 'POST' && c.url === `/session/${sessionId}/element/btn-inc/click`)).toBe(true);
		} finally {
			await new Promise(resolve => server.close(resolve));
		}
	});
});
