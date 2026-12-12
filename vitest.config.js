import { defineConfig } from 'vitest/config';

// The full CI unit run measures the entire source tree. The standalone
// simulation report measures only the simulation modules.
const fullCoverage = process.env.REALTIME_UNIT_COVERAGE === '1' && process.env.npm_lifecycle_event !== 'test:coverage:sim';

export default defineConfig({
	test: {
		include: ['test/**/*.test.js'],
		fileParallelism: false,
		isolate: true,
		reporters: ['verbose'],
		coverage: {
			enabled: fullCoverage,
			provider: 'v8',
			include: ['src/**/*.js'],
			reportsDirectory: 'coverage/unit',
			reportOnFailure: true,
			reporter: ['text', 'json-summary', 'lcov'],
			thresholds: fullCoverage ? {
				lines: 80,
				statements: 78,
				functions: 77,
				branches: 76
			} : undefined
		},
		// Load the adapter through Vite so vi.resetModules() gives each test a
		// fresh client. An externalized copy is shared by every test in a file,
		// and since a closed connection no longer reopens on store access, one
		// test's close() would leave the next test a dead client.
		server: { deps: { inline: ['svelte-adapter-uws'] } }
	}
});
