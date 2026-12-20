import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

if (!process.env.REDIS_URL?.trim()) throw new Error('REDIS_URL is required for the Redis tests');

// Include new tests before they are staged. A grep miss must fail rather
// than starting Vitest without filters and running an unrelated suite.
const files = execFileSync('git', [
	'grep', '-lz', '--untracked', '-w', 'REDIS_URL', '--', 'test/*.test.js'
], { encoding: 'utf8' }).split('\0').filter(Boolean);

const vitest = fileURLToPath(new URL('../node_modules/vitest/vitest.mjs', import.meta.url));
const run = spawnSync(process.execPath, [vitest, 'run', ...files], { stdio: 'inherit' });
if (run.error) throw run.error;
process.exitCode = run.status ?? 1;
