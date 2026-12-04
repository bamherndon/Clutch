// jest.config.cjs
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['**/tests/**/*.test.ts'],
  moduleFileExtensions: ['ts', 'js'],
  rootDir: '.',
  collectCoverageFrom: ['src/**/*.ts'],
  // index.ts is re-exports only. app.ts is *not* excluded: it is the file that
  // decides what gets deployed, so tests/app.test.ts drives it directly.
  coveragePathIgnorePatterns: ['<rootDir>/src/index.ts'],
  coverageDirectory: 'coverage',
  coverageReporters: ['text', 'lcov'],
  collectCoverage: true,
  // Stack synthesis is slower than a unit test; the default 5s is tight on a
  // cold ts-jest cache.
  testTimeout: 30000,
  // One worker, recycled between suites. Every suite here loads aws-cdk-lib,
  // and a single worker running all six accumulates enough retained heap to be
  // killed outright on a machine with a few gigabytes free — exit 137, a bare
  // "Killed", and no failing test to point at. Parallel workers are worse:
  // each pays the aws-cdk-lib cost again.
  //
  // workerIdleMemoryLimit is the part that actually fixes it; maxWorkers alone
  // only reduces the peak. Verified by running `npm ci && npm run build` in a
  // clean checkout, which is what CI does.
  //
  // Deliberately NOT driven by CLUTCH_JEST_WORKERS (#53). Every other
  // package's config reads that env var so scripts/test-runner.sh can raise
  // it while holding the exclusion lock; this one stays hardcoded. Measured
  // going from 1 to 2 here: peak memory rose from 3198 MiB to 3647 MiB inside
  // the cgroup — about 450 MiB for a single extra worker, versus roughly
  // 60-140 MiB per worker in core/dispatcher/logging-handler — because every
  // suite here loads aws-cdk-lib, so each worker pays that cost again. Stay
  // pinned until a measurement justifies otherwise.
  maxWorkers: 1,
  workerIdleMemoryLimit: '512MB',
};
