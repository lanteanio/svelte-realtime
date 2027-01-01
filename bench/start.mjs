// What does loading the server entry cost, and did it become dearer? Every start
// of a server pays it, and every worker thread again.
//
// Usage:
//   node bench/start.mjs                        this checkout twice (the second is noise)
//   node bench/start.mjs <folder> [<folder>]    other checkouts or installed versions against this one
//
// Seven processes each, in turn, minus what an empty one costs. With `perf` (Linux)
// the unit is a million instructions, which repeat within one percent on a busy
// machine, otherwise milliseconds of CPU time. Ends with an error when this
// checkout needs 3 percent more than the first folder.

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const here = path.resolve(import.meta.dirname, '..');
const others = process.argv.slice(2).map((folder) => path.resolve(folder));
const folders = [...(others.length ? others : [here]), here];
const perf = process.platform === 'linux' && spawnSync('perf', ['stat', '-e', 'instructions:u', 'true']).status === 0;

/** @param {string} code */
function cost(code) {
	const node = [process.execPath, '--input-type=module', '-e', code + '; process.stderr.write("\\nCPU;" + process.cpuUsage().user / 1000 + "\\n"); process.exit(0)'];
	const [command, ...args] = perf ? ['perf', 'stat', '-x', ';', '-e', 'instructions:u', ...node] : node;
	const { stderr } = spawnSync(command, args, { cwd: here, encoding: 'utf8', env: { ...process.env, NODE_ENV: 'production' } });
	const own = /^CPU;([\d.]+)/m.exec(stderr), counted = /^(\d+);.*instructions/m.exec(stderr);
	if (!own || (perf && !counted)) throw new Error(stderr);
	return perf ? Number(counted?.[1]) / 1e6 : Number(own[1]);
}
const middle = (/** @type {number[]} */ list) => list.toSorted((a, b) => a - b)[list.length >> 1];

const entries = folders.map((folder) => ['src/server.js', 'server.js'].map((name) => path.join(folder, name)).find(existsSync));
/** @type {number[][]} */
const rounds = [];
for (let i = 0; i < 7; i++) rounds.push([cost('0'), ...entries.map((entry) => cost(`await import(${JSON.stringify(pathToFileURL(/** @type {string} */ (entry)).href)})`))]);
const empty = middle(rounds.map((round) => round[0]));
const results = folders.map((folder, i) => {
	const mine = rounds.map((round) => round[i + 1] - empty);
	console.log(middle(mine).toFixed(0).padStart(6), perf ? 'million instructions' : 'ms of CPU time', `(${Math.min(...mine).toFixed(0)} to ${Math.max(...mine).toFixed(0)})`, folder);
	return middle(mine);
});
if (results[results.length - 1] > results[0] * 1.03) process.exitCode = 1;
