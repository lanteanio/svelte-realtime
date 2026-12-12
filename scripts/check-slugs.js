#!/usr/bin/env node
// Optional cross-project check against the docs site's own redirect map.
// node scripts/check-slugs.js <path to config/short-urls.json> [--verbose]
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { dirname, resolve, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const verbose = process.argv.includes('--verbose');

// Published doc surfaces: the src tree plus the two shipped markdown docs.
// (package.json `files` ships exactly src, README.md, MIGRATION.md.)
const SRC_ROOT = 'src';
const EXTRA_FILES = ['README.md', 'MIGRATION.md'];

// Path segments that are never published runtime/doc source.
const SKIP_SEGMENTS = new Set([
	'node_modules', 'test', 'tests', '__tests__', 'bench', 'benchmarks', 'scripts',
	'fixture', 'fixtures', '.svelte-kit', 'dist', 'build', 'coverage', 'examples',
	'example', 'docs', '.git'
]);

// First path segment after the host: a `#anchor` or `/subpath` is not part of
// the slug (svti.me/smooth#hit-detection registers as `smooth`).
const SLUG_RE = /svti\.me\/([a-zA-Z0-9_-]+)/g;

/** Recursively collect scannable files under `dir` (root-relative, slash paths). */
function walk(dir, out) {
	for (const name of readdirSync(dir)) {
		if (SKIP_SEGMENTS.has(name)) continue;
		const abs = join(dir, name);
		if (statSync(abs).isDirectory()) walk(abs, out);
		else out.push(relative(root, abs).split(/[\\/]/).join('/'));
	}
}

/** Every svti.me reference in one file: { rel, line, slug }. */
function scanFile(rel) {
	const refs = [];
	const lines = readFileSync(join(root, rel), 'utf8').split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		SLUG_RE.lastIndex = 0;
		let m;
		while ((m = SLUG_RE.exec(lines[i])) !== null) refs.push({ rel, line: i + 1, slug: m[1] });
	}
	return refs;
}

const files = [];
walk(join(root, SRC_ROOT), files);
for (const f of EXTRA_FILES) if (existsSync(join(root, f))) files.push(f);
files.sort();

const refs = [];
for (const rel of files) refs.push(...scanFile(rel));

const file = process.argv.slice(2).find(arg => !arg.startsWith('--'));
if (!file) throw new Error('Provide the path to the docs site config/short-urls.json');
const known = new Set(Object.keys(JSON.parse(readFileSync(file, 'utf8'))));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
console.log(`check-slugs: ${pkg.name}@${pkg.version}`);
console.log(`  ${files.length} file(s) scanned, ${refs.length} svti.me reference(s), ${known.size} registered slug(s).`);

const referenced = new Set(refs.map((r) => r.slug));

const unregistered = [...referenced].filter((s) => !known.has(s)).sort();
if (unregistered.length) {
	console.error(`\ncheck-slugs FAILED (${unregistered.length} unregistered slug(s)):`);
	for (const slug of unregistered) {
		const sites = refs.filter((r) => r.slug === slug);
		console.error(`  x svti.me/${slug}  (${sites.length} reference(s))`);
		const show = verbose ? sites : sites.slice(0, 3);
		for (const s of show) console.error(`      ${s.rel}:${s.line}`);
		if (!verbose && sites.length > 3) console.error(`      ... +${sites.length - 3} more (--verbose)`);
	}
	console.error(`  Create the redirect in the docs site or correct the short link.`);
	process.exit(1);
}

console.log(`  OK - every referenced slug is registered.`);
