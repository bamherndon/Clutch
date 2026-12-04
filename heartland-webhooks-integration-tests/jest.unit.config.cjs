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
  // Bounded worker pool, for the reason spelled out in core's config (#50,
  // recorded in CLAUDE.md): jest sizes its pool by cores while the binding
  // constraint is memory, and each worker carries its own ts-jest compiler.
  // This is the one jest config `npm run build` ever runs for this package,
  // so it needs the same cap every other package's does.
  maxWorkers: '50%',
  workerIdleMemoryLimit: '512MB',
};
