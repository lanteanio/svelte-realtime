import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseViteMajor, variantsFor } from './kit-compat/matrix.mjs';
import { ssrControlExpected } from './kit-compat/ssr-control.mjs';

const runner = fileURLToPath(new URL('./kit-compat/run.mjs', import.meta.url));

async function runCli(args) {
	const child = spawn(process.execPath, [runner, ...args], {
		windowsHide: true,
		stdio: ['ignore', 'pipe', 'pipe']
	});
	let output = '';
	child.stdout.on('data', chunk => { output += chunk.toString(); });
	child.stderr.on('data', chunk => { output += chunk.toString(); });
	const [code] = await once(child, 'exit');
	return { code, output };
}

describe('Kit compatibility SSR-optimize Vite major gating', () => {
	it('parses standard and prerelease Vite versions and rejects invalid strings', () => {
		expect(parseViteMajor('5.4.21')).toBe(5);
		expect(parseViteMajor('6.4.5')).toBe(6);
		expect(parseViteMajor('6.0.0-beta.1')).toBe(6);
		expect(parseViteMajor('10.2.0')).toBe(10);
		expect(() => parseViteMajor('')).toThrow(/Cannot parse installed Vite version/);
		expect(() => parseViteMajor('0.0.1')).toThrow(/Cannot parse installed Vite version/);
		expect(() => parseViteMajor('invalid')).toThrow(/Cannot parse installed Vite version/);
	});

	it('omits --ssr-optimize for Kit 2 fixtures running Vite 5 and includes it for Vite 6+', () => {
		const peerVite5 = variantsFor({ kit: '2', vite: 'locked', viteMajor: 5, platform: 'linux' });
		expect(peerVite5.some(v => v.args.includes('--ssr-optimize'))).toBe(false);
		expect(peerVite5.map(v => [v.mode, ...v.args])).toEqual([
			['production'],
			['dev', '--hmr'],
			['dev', '--no-devtools']
		]);

		for (const viteMajor of [6, 7, 8]) {
			const variants = variantsFor({ kit: '2', vite: 'locked', viteMajor, platform: 'linux' });
			expect(variants.some(v => v.args.includes('--ssr-optimize'))).toBe(true);
		}

		const lockedVite5 = variantsFor({ kit: '2', vite: '5', viteMajor: 5, platform: 'linux' });
		expect(lockedVite5.map(v => [v.mode, ...v.args])).toEqual([
			['production'],
			['dev', '--hmr']
		]);

		const kit3 = variantsFor({ kit: '3', vite: 'locked', viteMajor: 8, platform: 'linux' });
		expect(kit3.some(v => v.args.includes('--ssr-optimize'))).toBe(false);
	});

	it('expects the plain SSR control to render on Vite 6.4+ and 8+, and leaves 6.0 to 6.3 and 7 to the probe', () => {
		for (const version of ['6.4.0', '6.4.5', '6.4.6', '8.0.0', '8.1.2']) expect(ssrControlExpected(version), version).toBe(true);
		for (const version of ['6.0.0', '6.3.9', '7.0.0', '7.3.8']) expect(ssrControlExpected(version), version).toBe(false);
	});

	it('rejects --ssr-optimize immediately when --vite 5 is passed', async () => {
		const res = await runCli(['--kit', '2', '--vite', '5', '--mode', 'dev', '--ssr-optimize']);
		expect(res.code).not.toBe(0);
		expect(res.output).toMatch(/--ssr-optimize requires Kit 2 in dev mode on Vite 6 or newer/);
	});

	it('rejects --ssr-optimize immediately when a custom --fixture installs Vite 5', async () => {
		const dir = await mkdtemp(path.join(tmpdir(), 'kit-compat-vite5-gate-'));
		try {
			await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'synthetic-vite5', type: 'module' }));
			await mkdir(path.join(dir, 'node_modules', 'vite'), { recursive: true });
			await writeFile(path.join(dir, 'node_modules', 'vite', 'package.json'), JSON.stringify({ name: 'vite', version: '5.4.21' }));
			const res = await runCli(['--kit', '2', '--fixture', dir, '--mode', 'dev', '--ssr-optimize']);
			expect(res.code).not.toBe(0);
			expect(res.output).toMatch(/--ssr-optimize requires Vite 6 or newer; fixture installs Vite 5\.4\.21/);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});
