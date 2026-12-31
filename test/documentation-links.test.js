import { describe, expect, it } from 'vitest';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { anchorsOf, checkLink, linksOf } from '../scripts/check-links.js';
import { createServer } from 'node:http';
import { crawlExternalLinks, crawlUrl, looksLikeSoft404 } from '../scripts/check-external-links.js';
import { execFileSync, spawnSync, removeFixture, PROCESS_TEST_TIMEOUT } from './process-fixtures.js';

describe('documentation link gates', () => {
	it('matches GitHub punctuation, Unicode and colliding duplicate slugs', () => {
		const anchors = anchorsOf('## A & B\n## A & B\n## A--B-1\n## A & B\n## Cafe\u0301 and _code_\n<a id="compatibility-old"></a>\n```md\n## Hidden\n```');
		expect([...anchors]).toEqual(['a--b', 'a--b-1', 'a--b-1-1', 'a--b-2', 'cafe\u0301-and-code', 'compatibility-old']);
	});
	it('collects rendered Markdown and HTML links but ignores code examples', () => {
		expect(linksOf('[a](#first) [b][ref]\n\n[ref]: target.md\n<a href="#old">old</a>\n`[fake](#no)`\n```md\n[no](#no)\n```').map((entry) => entry.target)).toEqual(['#first', 'target.md', '#old']);
	});
	it('rejects missing anchors and unpackaged local targets', () => {
		const docs = new Map([['README.md', { anchors: new Set(['valid']) }]]);
		expect(checkLink('README.md', '#valid', docs)).toBeNull();
		expect(checkLink('README.md', '#missing', docs)).toContain('no heading');
		expect(checkLink('README.md', 'test/documentation-links.test.js', docs, {
			packagedDocs: new Set(['README.md']), packagedFiles: new Set(['README.md'])
		})).toContain('target omitted from package');
	});
	it('requires the public dev guide URL in the package README only', () => {
		const repo = 'https://github.com/lanteanio/svelte-realtime/';
		const guide = 'docs/first-run.md';
		const docs = new Map();
		for (const target of [guide, './' + guide, '/docs/first-run.md', 'docs%2Ffirst-run.md',
			repo + 'blob/main/' + guide, repo + 'tree/dev/' + guide, repo + guide,
			repo.replace('https:', '') + 'blob/dev/' + guide,
			repo.replace('https:', 'http:') + 'blob/dev/' + guide,
			repo.replace('github.com', 'raw.githubusercontent.com') + 'dev/' + guide,
			repo + 'blob/dev/docs/../README.md']) {
			expect(checkLink('README.md', target, docs), target).toContain('blob/dev/docs/');
		}
		const canonical = repo + 'blob/dev/' + guide;
		expect(checkLink('README.md', canonical, docs)).toBeNull();
		expect(checkLink('README.md', canonical + '#missing', new Map([[guide, { anchors: new Set() }]]))).toContain('no heading');
		expect(checkLink('CONTRIBUTING.md', guide, docs)).toBeNull();
		expect(checkLink('README.md', canonical.replace('svelte-realtime', 'svelte-adapter-uws'), docs)).toBeNull();
		expect(checkLink('README.md', canonical, docs, {
			packagedDocs: new Set(['README.md']), packagedFiles: new Set(['README.md'])
		})).toContain('target omitted from package');
	});
	it('reports redirects, soft 404s and hard failures separately from successful pages', async () => {
		const fetchImpl = async (url) => {
			const pathname = new URL(url).pathname;
			if (pathname === '/redirect') return new Response(null, { status: 302, headers: { location: '/ok' } });
			if (pathname === '/soft') return new Response('<title>Page not found</title>', { headers: { 'content-type': 'text/html' } });
			return new Response('<title>Guide</title>', { status: pathname === '/bad' ? 404 : 200 });
		};
		const check = (path) => crawlUrl('https://example.com/' + path, { fetchImpl });
		expect((await check('ok')).ok).toBe(true);
		expect((await check('redirect')).kind).toBe('redirect');
		expect((await check('soft')).kind).toBe('soft-404');
		expect((await check('bad')).kind).toBe('http-error');
		expect(looksLikeSoft404('<h1>Guide to HTTP 404 responses</h1>')).toBe(false);
	});
	it('paces requests to one site and fails on a rate limit or a missing page', async () => {
		const times = [];
		const site = createServer((req, res) => {
			times.push(Date.now());
			res.writeHead(req.url === '/busy' ? 429 : req.url === '/gone' ? 404 : 200);
			res.end();
		});
		await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
		try {
			const root = 'http://127.0.0.1:' + site.address().port;
			const results = await crawlExternalLinks(['/busy', '/gone', '/ok'].map(path => root + path), { allowPrivate: true });
			expect(results.map(r => [r.ok, r.kind])).toEqual([[false, 'rate-limited'], [false, 'http-error'], [true, 'ok']]);
			expect(times).toHaveLength(3);
			expect(times[2] - times[0]).toBeGreaterThan(1000);
		} finally {
			await new Promise(resolve => site.close(resolve));
		}
	}, 10000);
	it('checks a list of commits on GitHub by its feed', async () => {
		const fetchImpl = async url => new Response('', { status: !url.endsWith('.atom') ? 429 : url.includes('/main') ? 200 : 404 });
		const check = path => crawlUrl('https://github.com/owner/repo/' + path, { fetchImpl });
		expect((await check('commits/main')).ok).toBe(true);
		expect(await check('commits/gone')).toMatchObject({ ok: false, kind: 'http-error', url: 'https://github.com/owner/repo/commits/gone' });
		expect(await check('tree/main')).toMatchObject({ ok: false, kind: 'rate-limited' });
	});
	it('accepts a GitHub sign-in wall only in front of a public repository', async () => {
		const signIn = (url) => new Response(null, { status: 302, headers: { location: 'https://github.com/login?return_to=' + encodeURIComponent(url) } });
		const fetchImpl = async (url) => {
			const { pathname } = new URL(url);
			if (pathname === '/login') return new Response('<title>Sign in</title>', { headers: { 'content-type': 'text/html' } });
			if (pathname.endsWith('/new')) return signIn(url);
			if (pathname === '/owner/repo/elsewhere') return new Response(null, { status: 302, headers: { location: 'https://github.com/login?return_to=https%3A%2F%2Fgithub.com%2Fother' } });
			return new Response('<title>Repo</title>', { status: pathname.startsWith('/owner/gone') ? 404 : 200 });
		};
		const check = (path) => crawlUrl('https://github.com/' + path, { fetchImpl });
		expect(await check('owner/repo/issues/new')).toMatchObject({ ok: true, kind: 'sign-in' });
		expect(await check('owner/gone/issues/new')).toMatchObject({ ok: false, kind: 'http-error' });
		expect(await check('owner/repo/elsewhere')).toMatchObject({ ok: false, kind: 'redirect' });
	});
	it('does not follow a GitHub sign-in wall that is not in front of a repository', async () => {
		let requests = 0;
		const fetchImpl = async (url) => {
			if (++requests > 20) throw new Error('crawl did not stop');
			const { pathname } = new URL(url);
			if (pathname === '/login') return new Response('<title>Sign in</title>', { headers: { 'content-type': 'text/html' } });
			if (pathname === '/orgs/acme') return new Response('<title>acme</title>', { headers: { 'content-type': 'text/html' } });
			return new Response(null, { status: 302, headers: { location: 'https://github.com/login?return_to=' + encodeURIComponent(url) } });
		};
		const check = async (path) => {
			requests = 0;
			const result = await crawlUrl('https://github.com/' + path, { fetchImpl });
			return { ...result, requests };
		};
		expect(await check('settings/tokens')).toMatchObject({ ok: false, kind: 'redirect', requests: 2 });
		expect(await check('orgs/acme/teams')).toMatchObject({ ok: false, kind: 'redirect', requests: 2 });
		expect(await check('owner/repo')).toMatchObject({ ok: false, kind: 'redirect', requests: 2 });
	});
	it('checks the named Git tree, even when main and the index have different headings', () => {
		const prefix = '.documentation-links-';
		const cwd = mkdtempSync(join(import.meta.dirname, prefix));
		const options = { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] };
		const git = (...args) => execFileSync('git', args, options).trim();
		const repo = 'https://github.com/lanteanio/svelte-realtime/blob/';
		function check(text) {
			writeFileSync(join(cwd, 'README.md'), '## Development\n' + text);
			git('add', 'README.md');
			return spawnSync(process.execPath, ['scripts/check-links.js'], options);
		}
		try {
			mkdirSync(join(cwd, 'scripts'));
			for (const script of ['check-links.js', 'script-entry.js']) {
				copyFileSync(new URL('../scripts/' + script, import.meta.url), join(cwd, 'scripts', script));
			}
			writeFileSync(join(cwd, 'package.json'), JSON.stringify({ type: 'module', files: ['README.md'] }));
			git('init', '--quiet', '--initial-branch=dev');
			const main = '[stable](' + repo + 'main/README.md#stable)';
			const dev = '[current](' + repo + 'dev/README.md#development)';
			const missing = check(main + ' ' + dev);
			expect(missing.status, missing.stderr).toBe(0);
			expect(missing.stdout).toContain('main source paths and anchors unchecked');
			expect(check('[dead](' + repo + 'dev/absent.md)').stderr).toContain('absent from the staged tree');
			writeFileSync(join(cwd, 'untracked.txt'), 'untracked');
			expect(check('[dead](untracked.txt)').stderr).toContain('not tracked');
			// Give the remote-tracking ref a real tree without a commit or network.
			writeFileSync(join(cwd, 'README.md'), '## Stable\n');
			git('add', 'README.md');
			git('update-ref', 'refs/remotes/origin/main', git('write-tree'));
			const ok = check(main + ' ' + dev + ' [lines](' + repo + 'main/README.md#L1-L3)');
			expect(ok.status, ok.stderr).toBe(0);
			expect(ok.stdout).toContain('origin/main');
			const bad = check([
				'[dead](' + repo + 'main/absent.md)',
				'[missing](' + repo + 'main/README.md#development)',
				'[wrong](' + repo + 'dev/README.md#stable)',
				'[malformed](' + repo + 'main/README.md#%FF)'
			].join('\n'));
			expect(bad.status).toBe(1);
			expect(bad.stderr).toContain('absent from the published main tree');
			expect(bad.stderr).toContain('no source heading produces #development in main/README.md');
			expect(bad.stderr).toContain('no source heading produces #stable in dev/README.md');
			expect(bad.stderr).toContain('malformed source anchor');
			// A promotion on main checks newly staged content before it is pushed.
			git('symbolic-ref', 'HEAD', 'refs/heads/main');
			const promoted = check('[new](' + repo + 'main/README.md#development)');
			expect(promoted.status, promoted.stderr).toBe(0);
			expect(promoted.stdout).toContain('staged main');
		} finally { removeFixture(cwd, prefix, import.meta.dirname); }
	}, PROCESS_TEST_TIMEOUT);
});
