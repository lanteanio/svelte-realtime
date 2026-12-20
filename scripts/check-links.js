#!/usr/bin/env node
// Validate documentation links against local anchors and tracked source routes.
import { isScriptEntry } from './script-entry.js';
import { readFileSync, existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, resolve, join, posix, relative as pathRelative, sep, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import MarkdownIt from 'markdown-it';
import GithubSlugger, { slug } from 'github-slugger';
import { parseFragment } from 'parse5';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const verbose = process.argv.includes('--verbose');
const markdown = new MarkdownIt({ html: true });

function git(args) {
	return execFileSync('git', ['-C', root, ...args], {
		encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024,
		env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
		stdio: ['ignore', 'pipe', 'ignore']
	});
}

/**
 * Whether this checkout has a usable git context: the binary exists AND the
 * repository it answers for is THIS one - the same guard trackedMarkdown
 * applies, because a ZIP-extracted copy nested inside some other repository
 * gets confident answers about the wrong tree. Without a usable context the
 * same-repo route validation is skipped (and said so in the summary) rather
 * than crashing or answering from a foreign repo.
 */
let gitUsableCache = null;
export function gitUsable() {
	if (gitUsableCache === null) {
		try {
			const top = git(['rev-parse', '--show-toplevel']).trim();
			gitUsableCache = resolve(top).toLowerCase() === root.toLowerCase();
		} catch {
			gitUsableCache = false;
		}
	}
	return gitUsableCache;
}

/**
 * The file list of the STAGED tree (the git index) - what the public dev
 * branch holds once the staged state is committed and pushed. Deliberately
 * not the working directory: an unstaged file cannot green a link it will
 * not accompany, while a staged doc and its staged target travel in the same
 * commit or not at all (so verify-before-commit still works).
 * @returns {Set<string> | null} null without a usable git context
 */
let stagedTreeCache;
export function stagedTree() {
	if (stagedTreeCache === undefined) {
		stagedTreeCache = gitUsable() ? new Set(git(['ls-files', '--cached', '-z']).split('\0').filter(Boolean)) : null;
	}
	return stagedTreeCache;
}

/** Whether a tree's file list contains `path` as a file or as a directory. */
export function treeContains(paths, path) {
	if (path === '') return true;
	if (paths.has(path)) return true;
	const prefix = path + '/';
	for (const candidate of paths) {
		if (candidate.startsWith(prefix)) return true;
	}
	return false;
}

// Prefer the remote-tracking ref. A local main branch also works offline
// in a checkout with no origin. Never substitute dev for an absent main.
function mainSource() {
	if (!gitUsable()) return null;
	let head;
	try { head = git(['symbolic-ref', '--short', '-q', 'HEAD']).trim(); }
	catch (error) {
		if (error.status !== 1) throw error;
		head = 'HEAD'; // detached checkout
	}
	if (head === 'main') return { name: 'staged main', revision: '', paths: stagedTree() };
	for (const [name, ref] of [['origin/main', 'refs/remotes/origin/main'], ['local main', 'refs/heads/main']]) {
		let revision;
		try { revision = git(['rev-parse', '--verify', '--quiet', ref]).trim(); }
		catch (error) {
			if (error.status === 1) continue;
			throw error;
		}
		if (head === 'HEAD' && git(['rev-parse', 'HEAD']).trim() === revision) {
			return { name: 'staged main', revision: '', paths: stagedTree() };
		}
		try {
			const paths = new Set(git(['ls-tree', '-r', '-z', '--name-only', revision]).split('\0').filter(Boolean));
			return { name, revision, paths };
		} catch {
			throw new Error(`Cannot read ${name} tree ${revision.slice(0, 7)}. Fetch the missing Git objects and rerun.`);
		}
	}
	return null;
}

let mainTree;
function publishedTree() {
	if (mainTree === undefined) mainTree = mainSource();
	return mainTree;
}

const REPOSITORY_DOCS = [
	'CHANGELOG.md',
	'CONTRIBUTING.md',
	'bench',
	'docs/release-manifest.md',
	'docs/releasing.md',
	'SECURITY.md'
];

function addFilesBeneath(relative, files) {
	const absolute = join(root, relative);
	if (!existsSync(absolute)) return;
	const stat = statSync(absolute);
	if (stat.isFile()) {
		files.add(relative.split('\\').join('/'));
		return;
	}
	if (!stat.isDirectory()) return;
	for (const entry of readdirSync(absolute)) addFilesBeneath(join(relative, entry), files);
}

function trackedMarkdown() {
	return [...(stagedTree() ?? [])].filter(path => path.endsWith('.md'));
}

/**
 * Every Markdown document owned by this checkout or included in the package.
 * The package-file walk is also the fallback when the checker runs without a
 * Git worktree.
 *
 * @returns {string[]}
 */
export function documentationFiles() {
	const files = new Set(trackedMarkdown());
	for (const relative of REPOSITORY_DOCS) addFilesBeneath(relative, files);
	for (const relative of packageFiles()) {
		if (relative.toLowerCase().endsWith('.md')) files.add(relative);
	}
	return [...files].sort();
}

/** Every file the package allowlist includes, with exact repository casing. */
export function packageFiles() {
	const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
	const files = new Set(['package.json']);
	for (const relative of pkg.files || []) addFilesBeneath(relative, files);
	return [...files].sort();
}

const rootRealpath = realpathSync(root);

function ownedPathStatus(relativePath) {
	if (posix.isAbsolute(relativePath) || relativePath === '..' || relativePath.startsWith('../')) {
		return 'outside';
	}
	let cursor = root;
	for (const segment of relativePath.split('/').filter(Boolean)) {
		if (!existsSync(cursor) || !statSync(cursor).isDirectory()) return 'missing';
		if (!readdirSync(cursor).includes(segment)) return 'missing';
		cursor = join(cursor, segment);
	}
	if (!existsSync(cursor)) return 'missing';
	const escaped = pathRelative(rootRealpath, realpathSync(cursor));
	if (escaped === '..' || escaped.startsWith('..' + sep) || isAbsolute(escaped)) return 'outside';
	return 'owned';
}

function packageContains(relativePath, packagedFiles) {
	const target = relativePath.replace(/\/$/, '');
	if (packagedFiles.has(target)) return true;
	for (const file of packagedFiles) {
		if (file.startsWith(target + '/')) return true;
	}
	return false;
}

/**
 * GitHub's heading slug: strip inline markdown, lowercase, delete everything
 * that is not a letter, digit, space, hyphen or underscore, then turn spaces
 * into hyphens. Repeated slugs get `-1`, `-2`, ... in document order.
 *
 * @param {string} heading heading text, without the leading `#`s
 * @returns {string}
 */
function inlineText(tokens = []) {
	let result = '';
	for (const token of tokens) {
		if (token.type === 'text' || token.type === 'code_inline') result += token.content;
		else if (token.type === 'softbreak' || token.type === 'hardbreak') result += ' ';
		else if (token.type === 'image') result += inlineText(token.children || []) || token.content;
		else if (token.children) result += inlineText(token.children);
	}
	return result;
}

function renderedInlineText(source) {
	const tokens = markdown.parseInline(source, {});
	return tokens.map((token) => inlineText(token.children || [])).join('');
}

export function slugify(heading) {
	return slug(renderedInlineText(heading.replace(/[ \t]+#+[ \t]*$/, '')));
}

/**
 * Every anchor one document defines: its headings' slugs plus any explicit
 * `<a name>` / `<a id>`. Fenced code blocks are skipped, so a `# comment` line
 * inside a shell example is not read as a heading.
 *
 * @param {string} text
 * @returns {Set<string>}
 */
export function headingsOf(text) {
	const headings = [];
	const seen = new GithubSlugger();
	const tokens = markdown.parse(text, {});
	for (let index = 0; index < tokens.length; index++) {
		if (tokens[index].type !== 'heading_open' || tokens[index + 1]?.type !== 'inline') continue;
		const title = renderedInlineText(tokens[index + 1].content);
		headings.push({ title, level: Number(tokens[index].tag.slice(1)), anchor: seen.slug(title) });
	}
	return headings;
}

export function anchorsOf(text) {
	const anchors = new Set(headingsOf(text).map((heading) => heading.anchor));
	const rendered = parseFragment(markdown.render(text));
	function visit(node) {
		if (node.tagName === 'a') {
			for (const attribute of node.attrs || []) {
				if (attribute.name === 'name' || attribute.name === 'id') anchors.add(attribute.value);
			}
		}
		for (const child of node.childNodes || []) visit(child);
	}
	visit(rendered);
	return anchors;
}

/**
 * Every markdown link target in a document, with its line number. Inline code
 * spans are excluded: `[x](#y)` written as an EXAMPLE of a link is not one.
 *
 * @param {string} text
 * @returns {{ line: number, target: string }[]}
 */
export function linksOf(text) {
	const links = [];

	function htmlTargets(source, firstLine) {
		const targets = [];
		const rendered = parseFragment(source, { sourceCodeLocationInfo: true });
		function visit(node) {
			const tag = node.tagName?.toLowerCase();
			const attributeName = tag === 'a' ? 'href' : tag === 'img' ? 'src' : null;
			if (attributeName) {
				const attribute = node.attrs?.find((candidate) => candidate.name.toLowerCase() === attributeName);
				if (attribute) targets.push({
					line: firstLine + (node.sourceCodeLocation?.startLine || 1) - 1,
					target: attribute.value
				});
			}
			for (const child of node.childNodes || []) visit(child);
		}
		visit(rendered);
		return targets;
	}

	function inlineTargets(tokens, firstLine) {
		const targets = [];
		let line = firstLine;
		for (const token of tokens || []) {
			if (token.type === 'softbreak' || token.type === 'hardbreak') {
				line++;
				continue;
			}
			if (token.type === 'link_open') {
				const target = token.attrGet('href');
				if (target !== null) targets.push({ line, target });
			} else if (token.type === 'image') {
				const target = token.attrGet('src');
				if (target !== null) targets.push({ line, target });
			} else if (token.type === 'html_inline') {
				targets.push(...htmlTargets(token.content, line));
			}
		}
		return targets;
	}

	for (const token of markdown.parse(text, {})) {
		const line = (token.map?.[0] ?? 0) + 1;
		const targets = token.type === 'inline'
			? inlineTargets(token.children, line)
			: token.type === 'html_block' ? htmlTargets(token.content, line) : [];
		links.push(...targets);
	}
	return links;
}

/** Documents that exist, read once. */
function loadDocs() {
	/** @type {Map<string, { text: string, anchors: Set<string> }>} */
	const docs = new Map();
	for (const rel of documentationFiles()) {
		const abs = join(root, rel);
		if (!existsSync(abs)) continue;
		const text = readFileSync(abs, 'utf8');
		docs.set(rel, { text, anchors: anchorsOf(text) });
	}
	return docs;
}

const sourceAnchors = new Map();
function checkSourceLink(ref, path, target) {
	const tree = ref === 'main' ? publishedTree() : { paths: stagedTree(), revision: '' };
	if (tree?.paths && !treeContains(tree.paths, path)) {
		const name = tree.revision ? 'published main tree' : 'staged tree (the git index)';
		return `same-repo source link names a path absent from the ${name}: ${target}`;
	}
	const fragment = new URL(target).hash.slice(1);
	if (!fragment || !/\.md$/i.test(path) || /^L\d+(?:-L\d+)?$/.test(fragment)) return null;
	let decoded;
	try { decoded = decodeURIComponent(fragment); } catch { return 'malformed source anchor'; }
	if (!tree?.paths) return null; // No usable ref. The CLI reports this explicitly.
	// An empty revision selects the index. Read only linked Markdown blobs.
	const object = tree.revision + ':' + path;
	if (!sourceAnchors.has(object)) {
		try { sourceAnchors.set(object, anchorsOf(git(['show', object]))); }
		catch { return `cannot read Markdown source for ${ref}/${path}`; }
	}
	return sourceAnchors.get(object).has(decoded) ? null : `no source heading produces #${decoded} in ${ref}/${path}`;
}

const guideRoot = 'https://github.com/lanteanio/svelte-realtime/blob/dev/';

/**
 * Resolve one link against the document it appears in.
 * @param {string} rel
 * @param {string} target
 * @param {Map<string, { anchors: Set<string> }>} docs
 * @param {{ packagedDocs?: Set<string>, packagedFiles?: Set<string> }} [options]
 */
export function checkLink(rel, target, docs, options = {}) {
	// npm displays this file outside a checkout. Require a branch that
	// publishes the guides, but still check the local file, package and anchor.
	const readme = rel === 'README.md';
	const guide = readme && target.startsWith(guideRoot + 'docs/');
	const styleError = 'README guide links must use ' + guideRoot + 'docs/: ' + target;
	if (guide) target = target.slice(guideRoot.length);
	else if (readme && /^(?:https?:)?\/\//i.test(target)) {
		try {
			const url = new URL(target, guideRoot);
			if (['github.com', 'www.github.com', 'raw.githubusercontent.com'].includes(url.hostname) &&
				/^\/lanteanio\/svelte-realtime\/(?:.*\/)?docs\//i.test(decodeURIComponent(url.pathname))) return styleError;
		} catch { return `malformed URL: ${target}`; }
	}
	// A single-slash scheme typo (https:/example.com) parses as a relative
	// path in a browser but matches the scheme regex below, so it would be
	// waved through as external while being dead in both worlds.
	if (/^https?:\/(?!\/)/i.test(target)) {
		return `malformed scheme (single slash) in link: ${target}`;
	}
	// Validate the named Git tree, even when the working directory differs.
	const sameRepo = /^https:\/\/github\.com\/lanteanio\/svelte-realtime\/(blob|tree|raw)\/([^/#?]+)(?:\/([^#?]*))?/i.exec(target);
	if (sameRepo) {
		const [, , ref, blobPath = ''] = sameRepo;
		if (ref !== 'main' && ref !== 'dev') {
			return `same-repo source link must name the published main tree or this line's dev branch, not ${ref}: ${target}`;
		}
		let decoded;
		try { decoded = decodeURIComponent(blobPath.replace(/\/+$/, '')); }
		catch { return `malformed percent escape in path: ${target}`; }
		return checkSourceLink(ref, decoded, target);
	}
	if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')) return null; // external or mailto
	if (target.startsWith('#')) {
		let anchor;
		try { anchor = decodeURIComponent(target.slice(1)); }
		catch { return `malformed percent escape in anchor: ${target}`; }
		const doc = docs.get(rel);
		return doc && doc.anchors.has(anchor) ? null : `no heading in ${rel} produces #${anchor}`;
	}

	const hashAt = target.indexOf('#');
	const route = hashAt === -1 ? target : target.slice(0, hashAt);
	const anchor = hashAt === -1 ? undefined : target.slice(hashAt + 1);
	const queryAt = route.indexOf('?');
	const encodedPath = queryAt === -1 ? route : route.slice(0, queryAt);
	if (encodedPath === '') return null;
	let decodedPath;
	try { decodedPath = decodeURIComponent(encodedPath); }
	catch { return `malformed percent escape in path: ${encodedPath}`; }
	const resolved = posix.normalize(posix.join(posix.dirname(rel.split('\\').join('/')), decodedPath));
	if (readme && (guide !== resolved.startsWith('docs/') || (guide && resolved !== decodedPath))) return styleError;
	const status = ownedPathStatus(resolved);
	if (status === 'outside') return `path leaves repository: ${resolved}`;
	if (status === 'missing') return `no such file with exact case: ${resolved}`;
	const staged = stagedTree();
	if (staged && !treeContains(staged, resolved)) return `target is not tracked in the git index: ${resolved}`;
	if (options.packagedDocs?.has(rel) && options.packagedFiles && !packageContains(resolved, options.packagedFiles)) {
		return `target omitted from package: ${resolved}`;
	}
	if (anchor === undefined) return null;

	// A cross-document anchor is only checkable when the target is one of the
	// documents this gate reads; anything else resolves as a plain file link.
	const doc = docs.get(resolved);
	if (!doc) return null;
	let decodedAnchor;
	try { decodedAnchor = decodeURIComponent(anchor); }
	catch { return `malformed percent escape in anchor: ${anchor}`; }
	return doc.anchors.has(decodedAnchor) ? null : `no heading in ${resolved} produces #${anchor}`;
}

function main() {
	const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
	const docs = loadDocs();
	const packagedFiles = new Set(packageFiles());
	const packagedDocs = new Set([...packagedFiles].filter((relative) => relative.toLowerCase().endsWith('.md')));
	console.log(`check-links: ${pkg.name}@${pkg.version}`);

	const source = publishedTree();
	if (!gitUsable()) {
		console.log('  no usable git context: same-repo source routes unchecked here.');
	} else if (!source) {
		console.log('  no origin/main or local main ref: main source paths and anchors unchecked. Fetch main to check them.');
	} else {
		console.log('  main source links use ' + source.name + (source.revision ? ' @' + source.revision.slice(0, 7) : '') + '.');
	}

	let total = 0;
	const broken = [];
	for (const [rel, doc] of docs) {
		for (const { line, target } of linksOf(doc.text)) {
			total++;
			const failure = checkLink(rel, target, docs, { packagedDocs, packagedFiles });
			if (failure) broken.push({ rel, line, target, failure });
			else if (verbose) console.log(`  ok ${rel}:${line} -> ${target}`);
		}
	}

	const headings = [...docs.values()].reduce((n, d) => n + d.anchors.size, 0);
	console.log(`  ${docs.size} document(s), ${packagedDocs.size} packaged, ${headings} anchor(s), ${total} internal link(s) checked.`);

	if (broken.length) {
		console.error(`\ncheck-links FAILED (${broken.length} dead link(s)):`);
		for (const b of broken) console.error(`  x ${b.rel}:${b.line}  ${b.target}  - ${b.failure}`);
		console.error(`  Fix the link or the heading it points at. External links are not fetched.`);
		process.exit(1);
	}

	console.log(`  OK - every internal link resolves.`);
}

// Importable for its own test suite; only the CLI invocation reads the docs.
if (isScriptEntry(import.meta.url)) {
	try { main(); }
	catch (error) { console.error('check-links FAILED: ' + error.message); process.exitCode = 1; }
}
