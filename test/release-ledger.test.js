import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { recordedSource, verifyReleaseSource } from '../scripts/verify-release-source.js';

const recordedManifest = readFileSync(new URL('../docs/release-manifest.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

it('refuses ambiguous source commits and unknown checkout methods', () => {
	const row = recordedManifest.split('\n').find(line => line.includes('| 0.5.13 |') && line.includes('| git-archive-pack |'));
	expect(() => recordedSource(recordedManifest.replace(row, row + '\n' + row), '0.5.13')).toThrow('Duplicate');
	expect(() => recordedSource(recordedManifest.replace(row, row.replace('git-archive-pack', 'guess')), '0.5.13')).toThrow('Unknown source');
	expect(() => recordedSource(recordedManifest.replace(row, row.replace(/[a-f0-9]{40}/, 'dev')), '0.5.13')).toThrow('Invalid source');
});

it('repacks the reconstructed 0.5.13 source to its recorded artifact', () => {
	const repository = fileURLToPath(new URL('..', import.meta.url));
	const verified = verifyReleaseSource(repository, recordedManifest, '0.5.13');
	expect(verified.errors).toEqual([]);
	expect(verified.shasum).toBe('e530eb8dfa3b4b9caffd49ca2ab3a4a464fb27e5');
	const wrong = verifyReleaseSource(repository, recordedManifest, '0.5.13', '1a4b7482cf0aafa7bfb1f6694a415ae48a062dae');
	expect(wrong.errors.join('\n')).toContain('packs version 0.5.14, not 0.5.13');
}, 120000);
