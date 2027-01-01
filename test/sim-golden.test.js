// DST golden-set regression gate (buildSimGoldens / checkSimGoldens). The unit
// block drives the pure comparator with synthetic swarm results (no full sim);
// the integration block runs BOTH real deterministic swarms over their committed
// corpora and asserts every fingerprint still matches HEAD (the actual gate),
// plus a portability re-run.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildSimGoldens, checkSimGoldens, runLiveSimSwarm, runSmoothSimSwarm } from '../src/sim.js';

const digest = (over = {}) => ({ violations: 0, fatals: 0, uncaught: 0, violationCategories: [], faulted: false, ...over });

function mkRun(seed, fingerprint, over = {}) {
	return { seed: String(seed), ok: true, faulted: false, fingerprint, violations: 0, fatals: 0, uncaught: 0, violationCategories: [], reproduced: null, ...over };
}
function mkSwarm(runs, summaryOver = {}) {
	return { summary: { faultMode: 'off', gitCommit: null, ...summaryOver }, runs };
}
function mkGolden(entries, over = {}) {
	return { schemaVersion: 1, gitCommit: null, recordedAt: null, swarm: { faultMode: 'off' }, entries, ...over };
}

describe('checkSimGoldens', () => {
	const baseEntries = [
		{ seed: '1', weight: 1, fingerprint: 'aaaaaaaa', digest: digest() },
		{ seed: '2', weight: 1, fingerprint: 'bbbbbbbb', digest: digest() },
		{ seed: '10', weight: 1, fingerprint: 'cccccccc', digest: digest() }
	];

	it('passes with driftWeight 0 when every fingerprint matches', () => {
		const report = checkSimGoldens(mkGolden(baseEntries), mkSwarm([mkRun('1', 'aaaaaaaa'), mkRun('2', 'bbbbbbbb'), mkRun('10', 'cccccccc')]));
		expect(report.ok).toBe(true);
		expect(report.driftWeight).toBe(0);
		expect(report.counts).toEqual({ changed: 0, missing: 0, added: 0, matched: 3 });
	});

	it('passes a clean new seed and fails on one with a violation, a fatal, an uncaught error or another replay', () => {
		const golden = mkGolden([{ seed: '1', weight: 1, fingerprint: 'aaaaaaaa', digest: digest({ violations: 1, violationCategories: ['known'] }) }]);
		const known = mkRun('1', 'aaaaaaaa', { ok: false, violations: 1, violationCategories: ['known'] });
		expect(checkSimGoldens(golden, mkSwarm([known, mkRun('2', 'b')]))).toMatchObject({ ok: true, newFailures: [], counts: { added: 1 } });
		for (const failure of [{ violations: 1, violationCategories: ['new'] }, { fatals: 1 }, { uncaught: 1 }, { reproduced: false }]) {
			const report = checkSimGoldens(golden, mkSwarm([known, mkRun('2', 'b', { ok: false, ...failure })]));
			expect(report).toMatchObject({ ok: false, driftWeight: 0, drifts: [], counts: { matched: 1, added: 1 } });
			expect(report.newFailures).toEqual([{ seed: '2', violations: 0, fatals: 0, uncaught: 0, violationCategories: [], reproduced: null, ...failure }]);
		}
	});

	it('counts a known seed whose replay gave another outcome as drift', () => {
		const runs = (over) => mkSwarm([mkRun('1', 'aaaaaaaa', over), mkRun('2', 'bbbbbbbb'), mkRun('10', 'cccccccc')]);
		const report = checkSimGoldens(mkGolden(baseEntries), runs({ ok: false, reproduced: false }));
		expect(report).toMatchObject({ ok: false, driftWeight: 1, counts: { changed: 1, matched: 2 } });
		expect(report.drifts).toMatchObject([{ seed: '1', kind: 'unreproduced', actual: { fingerprint: 'aaaaaaaa' } }]);
		expect(checkSimGoldens(mkGolden(baseEntries), runs({ reproduced: true })).ok).toBe(true);
	});

	it('looks at every run of a seed', () => {
		const golden = mkGolden([{ seed: '1', weight: 1, fingerprint: 'aaaaaaaa', digest: digest() }]);
		expect(checkSimGoldens(golden, mkSwarm([mkRun('1', 'DIFFERENT'), mkRun('1', 'aaaaaaaa')]))).toMatchObject({ ok: false, counts: { changed: 1 } });
		expect(checkSimGoldens(golden, mkSwarm([mkRun('1', 'aaaaaaaa'), mkRun('1', 'aaaaaaaa')])).ok).toBe(true);
	});

	it('does not pass when there is nothing to compare', () => {
		for (const runs of [[], [mkRun('1', 'aaaaaaaa')]]) {
			const report = checkSimGoldens(mkGolden([]), mkSwarm(runs));
			expect(report.ok).toBe(false);
			expect(report.configMismatch).toContain('no seeds');
		}
	});

	it('does not let a negative weight pay for another drift', () => {
		const golden = mkGolden([{ seed: '1', weight: -1, fingerprint: 'a', digest: digest() }, { seed: '2', weight: 1, fingerprint: 'b', digest: digest() }]);
		expect(checkSimGoldens(golden, mkSwarm([mkRun('1', 'x'), mkRun('2', 'y')]))).toMatchObject({ ok: false, driftWeight: 1 });
	});

	it('fails when a weight-1 seed drifts, carrying both fingerprints for triage', () => {
		const report = checkSimGoldens(mkGolden(baseEntries), mkSwarm([mkRun('1', 'aaaaaaaa'), mkRun('2', 'DIFFERENT'), mkRun('10', 'cccccccc')]));
		expect(report.ok).toBe(false);
		expect(report.driftWeight).toBe(1);
		expect(report.drifts[0]).toMatchObject({ seed: '2', kind: 'changed' });
		expect(report.drifts[0].golden.fingerprint).toBe('bbbbbbbb');
		expect(report.drifts[0].actual.fingerprint).toBe('DIFFERENT');
	});

	it('a weight-0 (watch-list) seed drifting is reported but never gates', () => {
		const golden = mkGolden([
			{ seed: '1', weight: 1, fingerprint: 'aaaaaaaa', digest: digest() },
			{ seed: '2', weight: 0, fingerprint: 'bbbbbbbb', digest: digest() }
		]);
		const report = checkSimGoldens(golden, mkSwarm([mkRun('1', 'aaaaaaaa'), mkRun('2', 'DRIFTED')]));
		expect(report.ok).toBe(true);
		expect(report.driftWeight).toBe(0);
		expect(report.drifts).toHaveLength(1);
	});

	it('tolerates drift up to maxDriftWeight and fails above it', () => {
		const golden = mkGolden([
			{ seed: '1', weight: 2, fingerprint: 'aaaaaaaa', digest: digest() },
			{ seed: '2', weight: 3, fingerprint: 'bbbbbbbb', digest: digest() }
		]);
		const swarm = mkSwarm([mkRun('1', 'X'), mkRun('2', 'bbbbbbbb')]);
		expect(checkSimGoldens(golden, swarm, { maxDriftWeight: 2 }).ok).toBe(true);
		expect(checkSimGoldens(golden, swarm, { maxDriftWeight: 1 }).ok).toBe(false);
	});

	it('classifies a seed absent from the run as missing (gates), an extra run seed as added (never gates)', () => {
		const report = checkSimGoldens(mkGolden(baseEntries), mkSwarm([mkRun('1', 'aaaaaaaa'), mkRun('10', 'cccccccc'), mkRun('99', 'zzzz')]));
		expect(report.ok).toBe(false);
		expect(report.counts.missing).toBe(1);
		expect(report.counts.added).toBe(1);
		expect(report.drifts.find((d) => d.seed === '2')).toMatchObject({ kind: 'missing', actual: null });
	});

	it('fails on a swarm-config mismatch (incomparable fingerprints)', () => {
		const report = checkSimGoldens(
			mkGolden(baseEntries, { swarm: { faultMode: 'off' } }),
			mkSwarm([mkRun('1', 'aaaaaaaa'), mkRun('2', 'bbbbbbbb'), mkRun('10', 'cccccccc')], { faultMode: 'random' })
		);
		expect(report.ok).toBe(false);
		expect(report.configMismatch).toMatch(/fault mode differs/);
	});
});

describe('buildSimGoldens', () => {
	it('projects a swarm into a numeric-sorted corpus that round-trips through checkSimGoldens', () => {
		const swarm = mkSwarm([mkRun('10', 'ffff', { faulted: true }), mkRun('2', 'eeee'), mkRun('1', 'dddd')], { gitCommit: 'abc123' });
		const corpus = buildSimGoldens(swarm, { swarm: { faultMode: 'off' }, recordedAt: '2026-01-01T00:00:00.000Z' });
		expect(corpus.schemaVersion).toBe(1);
		expect(corpus.gitCommit).toBe('abc123');
		expect(corpus.entries.map((e) => e.seed)).toEqual(['1', '2', '10']);
		expect(checkSimGoldens(corpus, swarm).ok).toBe(true);
	});

	it('honors per-seed weight overrides', () => {
		const corpus = buildSimGoldens(mkSwarm([mkRun('1', 'aaaa'), mkRun('2', 'bbbb')]), { weights: { 2: 0 } });
		expect(corpus.entries.find((e) => e.seed === '2').weight).toBe(0);
		expect(corpus.entries.find((e) => e.seed === '1').weight).toBe(1);
	});

	it('sorts numeric seeds before non-numeric seeds and orders drifts by weight then seed', () => {
		const swarm = mkSwarm([mkRun('beta', '1111'), mkRun('10', '2222'), mkRun('alpha', '3333'), mkRun('2', '4444')]);
		const corpus = buildSimGoldens(swarm, { weights: { alpha: 3, 2: 1, beta: 1, 10: 2 } });
		expect(corpus.entries.map((e) => e.seed)).toEqual(['2', '10', 'alpha', 'beta']);
		const drifted = checkSimGoldens(corpus, mkSwarm([mkRun('beta', 'xxxx'), mkRun('10', 'yyyy'), mkRun('alpha', 'zzzz'), mkRun('2', 'wwww')]));
		expect(drifted.ok).toBe(false);
		expect(drifted.drifts.map((d) => d.seed)).toEqual(['alpha', '10', '2', 'beta']);
	});
});

// The real gate: run each committed corpus's config through its deterministic
// swarm and assert every fingerprint still matches HEAD. If this fails, either
// a real regression landed or an intentional behavior change needs re-blessing
// (`npm run sim:golden -- --update`).
describe('DST golden corpora match HEAD', () => {
	const CORPORA = [
		{ url: new URL('./dst-goldens/live-dispatch.golden.json', import.meta.url), run: runLiveSimSwarm, hasFaultProfile: true },
		{ url: new URL('./dst-goldens/smooth-lagcomp.golden.json', import.meta.url), run: runSmoothSimSwarm, hasFaultProfile: false }
	];

	for (const { url, run, hasFaultProfile } of CORPORA) {
		const corpus = JSON.parse(readFileSync(url, 'utf8'));
		const name = url.pathname.split('/').pop();

		it(`${name}: every committed fingerprint reproduces at HEAD`, async () => {
			const swarm = corpus.swarm || {};
			const result = await run({
				seeds: corpus.entries.map((e) => e.seed),
				faultMode: swarm.faultMode,
				faultProbability: swarm.faultProbability,
				...(hasFaultProfile && swarm.faultProfile !== undefined && { faultProfile: swarm.faultProfile }),
				base: swarm.base
			});
			const report = checkSimGoldens(corpus, result);
			if (!report.ok) {
				const detail = report.configMismatch || report.drifts.slice(0, 5).map((d) => `${d.seed}:${d.kind}`).join(', ');
				throw new Error(`${name} drifted (driftWeight ${report.driftWeight}): ${detail}. Re-bless with \`npm run sim:golden -- --update\` if intentional.`);
			}
			expect(report.counts.matched).toBe(corpus.entries.length);
		}, 60000);
	}

	it('smooth-lagcomp: two swarms produce byte-identical fingerprints (portability)', async () => {
		const corpus = JSON.parse(readFileSync(CORPORA[1].url, 'utf8'));
		const swarm = corpus.swarm || {};
		const cfg = {
			seeds: corpus.entries.slice(0, 12).map((e) => e.seed),
			faultMode: swarm.faultMode,
			faultProbability: swarm.faultProbability,
			base: swarm.base
		};
		const a = await runSmoothSimSwarm(cfg);
		const b = await runSmoothSimSwarm(cfg);
		expect(a.runs.map((r) => r.fingerprint)).toEqual(b.runs.map((r) => r.fingerprint));
	}, 60000);
});
