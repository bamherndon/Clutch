// jest.unit.config.cjs
//
// The only jest config `npm run build` ever touches (via `test:unit`). It is
// scoped to tests/unit by directory, not by convention, so a new file under
// tests/integration can never be picked up by accident — see the README for
// why that distinction is load-bearing for CI.
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['<rootDir>/tests/unit/**/*.test.ts'],
  moduleFileExtensions: ['ts', 'js'],
  rootDir: '.',
  collectCoverageFrom: ['src/**/*.ts'],
  coverageDirectory: 'coverage',
  coverageReporters: ['text', 'lcov'],
  collectCoverage: true,
  // Fixed worker pool, matching every other package's config (#50, #52,
  // recorded in CLAUDE.md). A fraction like `'50%'` scales with core count,
  // not with available memory, and that mismatch is what took a 12-core/8GB
  // machine into a system-wide OOM kill. `2` is the default instead.
  // This is the one jest config `npm run build` ever runs for this package,
  // so it needs the same cap every other package's does — do not raise the
  // default.
  //
  // Driven by CLUTCH_JEST_WORKERS (#53): a bare, unqueued `npm run test:unit`
  // keeps the conservative default, and scripts/test-runner.sh raises the
  // env var only while holding the exclusion lock.
  maxWorkers: Number(process.env.CLUTCH_JEST_WORKERS) || 2,
  workerIdleMemoryLimit: '512MB',
};
