// jest.config.cjs
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['**/tests/**/*.test.ts'],
  moduleFileExtensions: ['ts', 'js'],
  rootDir: '.',
  // No moduleNameMapper for `heartland-webhooks-core`, for the same reason the
  // dispatcher has none: pointing the runtime at core's source while `tsc`
  // still read its `dist/*.d.ts` would exercise one version of core and
  // typecheck against another. The root build builds core first anyway.
  collectCoverageFrom: ['src/**/*.ts'],
  coveragePathIgnorePatterns: ['<rootDir>/src/index.ts'],
  coverageDirectory: 'coverage',
  coverageReporters: ['text', 'lcov'],
  collectCoverage: true,
  // Bounded worker pool, for the reason spelled out in core's config: a fixed
  // count, because core count does not predict available memory.
  //
  // Driven by CLUTCH_JEST_WORKERS with 2 as the default, matching every
  // other package: the default is what a bare, unqueued `npm test` gets, and
  // it has to stay conservative. scripts/test-runner.sh raises the env var
  // only while holding the exclusion lock. See issue #53 / CLAUDE.md.
  maxWorkers: Number(process.env.CLUTCH_JEST_WORKERS) || 2,
  workerIdleMemoryLimit: '512MB',
};
