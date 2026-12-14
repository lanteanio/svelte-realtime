import { chromium, firefox, webkit } from '@playwright/test';

const SUPPORTED = new Set(['chromium', 'firefox', 'webkit', 'msedge']);
const FIREFOX_MUTE_PREFS = Object.freeze({ 'media.volume_scale': '0.0' });

/**
 * Resolve the browser requested via `E2E_BROWSER`.
 * Defaults to `chromium`; supports `chromium`, `firefox`, `webkit`, and `msedge`.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {'chromium' | 'firefox' | 'webkit' | 'msedge'}
 */
export function selectedBrowser(env = process.env) {
	const raw = env?.E2E_BROWSER;
	const value = raw === undefined || raw === '' ? 'chromium' : String(raw).trim().toLowerCase();
	if (!SUPPORTED.has(value)) {
		throw new Error(`Unsupported E2E_BROWSER='${raw}'. Expected one of: chromium, firefox, webkit, msedge.`);
	}
	return /** @type {'chromium' | 'firefox' | 'webkit' | 'msedge'} */ (value);
}

/**
 * Build the Playwright `use` configuration for the selected browser.
 * Firefox starts muted (`media.volume_scale = '0.0'`) so test runs produce no sound.
 * Edge runs via Playwright's Chromium `msedge` channel.
 *
 * @param {Record<string, string | undefined>} [env]
 */
export function playwrightUseOptions(env = process.env) {
	const target = selectedBrowser(env);
	if (target === 'firefox') {
		return {
			headless: true,
			browserName: 'firefox',
			launchOptions: { firefoxUserPrefs: { ...FIREFOX_MUTE_PREFS } }
		};
	}
	if (target === 'webkit') {
		return { headless: true, browserName: 'webkit' };
	}
	if (target === 'msedge') {
		return { headless: true, browserName: 'chromium', channel: 'msedge' };
	}
	return { headless: true, browserName: 'chromium' };
}

/**
 * Launch the selected browser directly for standalone `*.browser.js` tests.
 *
 * @param {Record<string, any>} [overrides]
 * @param {Record<string, string | undefined>} [env]
 */
export async function launchSelectedBrowser(overrides = {}, env = process.env) {
	const target = selectedBrowser(env);
	const options = { headless: true, ...overrides };
	if (target === 'firefox') {
		return firefox.launch({
			...options,
			firefoxUserPrefs: { ...FIREFOX_MUTE_PREFS, ...(overrides.firefoxUserPrefs || {}) }
		});
	}
	if (target === 'webkit') {
		return webkit.launch(options);
	}
	if (target === 'msedge') {
		return chromium.launch({ ...options, channel: 'msedge' });
	}
	return chromium.launch(options);
}
