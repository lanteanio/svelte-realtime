import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import semver from 'semver';
import { installedCut } from '../../scripts/realtime-siblings.js';

/**
 * Whether the installed adapter is newer than a published version, for tests
 * of behavior that only later releases have. A local cut of its dev head still
 * carries the last version and counts as newer.
 * @param {string} published
 */
export function adapterNewerThan(published) {
	const { version } = JSON.parse(readFileSync(fileURLToPath(import.meta.resolve('svelte-adapter-uws/package.json')), 'utf8'));
	return semver.gt(version, published) || installedCut(fileURLToPath(new URL('../..', import.meta.url))) !== null;
}
