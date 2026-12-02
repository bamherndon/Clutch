// jest.config.cjs
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['**/tests/**/*.test.ts'],
  moduleFileExtensions: ['ts', 'js'],
  rootDir: '.',
  // Resolve the core package to its source rather than its build output, so
  // `npm test` works in a clean checkout where `dist/` does not exist yet. It
  // is the package's own entrypoint either way — not a deep import — and `tsc`
  // still typechecks this package against core's published `.d.ts`.
  moduleNameMapper: {
    '^heartland-webhooks-core$':
      '<rootDir>/../heartland-webhooks-core/src/index.ts',
  },
  collectCoverageFrom: ['src/**/*.ts'],
  coveragePathIgnorePatterns: ['<rootDir>/src/index.ts'],
  coverageDirectory: 'coverage',
  coverageReporters: ['text', 'lcov'],
  collectCoverage: true,
};
