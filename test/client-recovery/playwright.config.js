import { defineConfig } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { playwrightUseOptions } from '../helpers/playwright-browser.js';

export default defineConfig({
	testDir: '.',
	testMatch: '*.spec.js',
	globalSetup: './fixture.js',
	workers: 1,
	retries: 0,
	timeout: 30000,
	outputDir: resolve(import.meta.dirname, '../../test-results/client-gaps', randomUUID()),
	use: playwrightUseOptions(),
	projects: [{ name: 'client-recovery-production' }]
});
