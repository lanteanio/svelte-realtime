import { afterEach, describe, expect, it } from 'vitest';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync, PROCESS_TEST_TIMEOUT, removeFixture } from './process-fixtures.js';

const repository = fileURLToPath(new URL('../', import.meta.url));
let temporary;
afterEach(() => {
	if (!temporary) return;
	removeFixture(temporary, 'realtime-script-entry-');
	temporary = null;
});

function fixture() {
	temporary = mkdtempSync(join(tmpdir(), 'realtime-script-entry-'));
	const actual = join(temporary, 'actual'), linked = join(temporary, 'linked');
	for (const dir of ['scripts', 'src', 'docs']) mkdirSync(join(actual, dir), { recursive: true });
	writeFileSync(join(actual, 'package.json'), '{"type":"module"}\n');
	writeFileSync(join(actual, 'src/error-registry.js'), [
		'export const REALTIME_ERROR_REGISTRY = [];',
		'export const REALTIME_ERROR_IDS = {};',
		'export const realtimeErrorLink = entry => entry.help;'
	].join('\n'));
	symlinkSync(join(repository, 'node_modules'), join(actual, 'node_modules'), 'junction');
	writeFileSync(join(actual, 'src/example.js'), "throw new LiveError('UNDOCUMENTED', 'Guidance missing');\n");
	writeFileSync(join(actual, 'scripts/error-guidance.js'), 'export const CODE_GUIDANCE = {}; export const EVENT_GUIDANCE = {};\n');
	cpSync(join(repository, 'scripts/generate-error-reference.js'), join(actual, 'scripts/generate-error-reference.js'));
	cpSync(join(repository, 'scripts/runtime-error-inventory.js'), join(actual, 'scripts/runtime-error-inventory.js'));
	const helper = join(repository, 'scripts/script-entry.js');
	if (existsSync(helper)) cpSync(helper, join(actual, 'scripts/script-entry.js'));
	symlinkSync(actual, linked, 'junction');
	return { actual, linked };
}

describe('script entry guards', () => {
	it('checks runtime sources without comparing or rewriting local or sibling documentation', () => {
		const { actual, linked } = fixture();
		const doc = join(actual, 'docs/errors.md');
		writeFileSync(doc, '# Local edits\n');
		mkdirSync(join(temporary, 'svelte-adapter-uws'));
		writeFileSync(join(actual, 'src/example.js'), "console.warn('Updated warning');\n");
		const result = spawnSync(process.execPath, [join(linked, 'scripts/generate-error-reference.js'), '--check'], { encoding: 'utf8', windowsHide: true });
		expect(result.error).toBeUndefined();
		expect(result.status, result.stderr).toBe(0);
		expect(readFileSync(doc, 'utf8')).toBe('# Local edits\n');
	}, PROCESS_TEST_TIMEOUT);

	it('refreshes an outdated error page and leaves a current one alone', () => {
		const { actual, linked } = fixture();
		const doc = join(actual, 'docs/errors.md');
		writeFileSync(doc, '# Outdated\n');
		writeFileSync(join(actual, 'src/example.js'), "console.warn('Updated warning');\n");
		const write = () => spawnSync(process.execPath, [join(linked, 'scripts/generate-error-reference.js'), '--write'], { encoding: 'utf8', windowsHide: true });
		const first = write();
		expect(first.status, first.stderr).toBe(0);
		expect(first.stdout).toContain('docs/errors.md refreshed');
		const page = readFileSync(doc, 'utf8');
		expect(page).toContain('Updated warning');

		// A checkout with CRLF line endings is current as well.
		writeFileSync(doc, page.replaceAll('\n', '\r\n'));
		const second = write();
		expect(second.status, second.stderr).toBe(0);
		expect(second.stdout).toBe('');
		expect(readFileSync(doc, 'utf8')).toBe(page.replaceAll('\n', '\r\n'));
	}, PROCESS_TEST_TIMEOUT);

	it('refreshes the error page as part of the package checks', () => {
		const { scripts } = JSON.parse(readFileSync(join(repository, 'package.json'), 'utf8'));
		expect(scripts['generate:errors']).toBe('node scripts/generate-error-reference.js --write');
		for (const name of ['check', 'verify:docs']) expect(scripts[name].split(' && '), name).toContain('npm run generate:errors');
	});

	it.each([[], ['--preserve-symlinks-main']])('executes a failing gate through a directory link (%j)', (...flags) => {
		const { linked } = fixture();
		const result = spawnSync(process.execPath, [...flags, join(linked, 'scripts/generate-error-reference.js'), '--check'], { encoding: 'utf8', windowsHide: true });
		expect(result.error).toBeUndefined();
		expect(result.status).toBe(1);
		expect(result.stderr).toContain('runtime code UNDOCUMENTED');
	}, PROCESS_TEST_TIMEOUT);

	it('keeps an imported gate inert even when the importing entrypoint is linked', () => {
		const { actual, linked } = fixture();
		writeFileSync(join(actual, 'importer.js'), "import './scripts/generate-error-reference.js';\nconsole.log('import-only');\n");
		const result = spawnSync(process.execPath, [join(linked, 'importer.js')], { encoding: 'utf8', windowsHide: true });
		expect(result.error).toBeUndefined();
		expect(result.status).toBe(0);
		expect(result.stdout.trim()).toBe('import-only');
	}, PROCESS_TEST_TIMEOUT);

	it.runIf(process.platform === 'win32')('executes through a drive and filename case alias', () => {
		const { actual } = fixture();
		const path = join(actual.toUpperCase(), 'scripts/generate-error-reference.js');
		const result = spawnSync(process.execPath, [path, '--check'], { encoding: 'utf8', windowsHide: true });
		expect(result.error).toBeUndefined();
		expect(result.status).toBe(1);
		expect(result.stderr).toContain('runtime code UNDOCUMENTED');
	}, PROCESS_TEST_TIMEOUT);
});
