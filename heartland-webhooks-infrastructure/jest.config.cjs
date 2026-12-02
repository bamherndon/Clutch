// jest.config.cjs
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['**/tests/**/*.test.ts'],
  moduleFileExtensions: ['ts', 'js'],
  rootDir: '.',
  collectCoverageFrom: ['src/**/*.ts'],
  // app.ts is the CDK CLI entry point; `npm run synth` is what exercises it.
  coveragePathIgnorePatterns: ['<rootDir>/src/index.ts', '<rootDir>/src/app.ts'],
  coverageDirectory: 'coverage',
  coverageReporters: ['text', 'lcov'],
  collectCoverage: true,
  // Stack synthesis is slower than a unit test; the default 5s is tight on a
  // cold ts-jest cache.
  testTimeout: 30000,
  // One worker on purpose. Every suite here loads aws-cdk-lib, which is large
  // enough that parallel workers exhaust memory on a modest machine and on
  // CI's default runner — the failure mode is a bare "Killed" with no failing
  // test, which is an expensive thing to debug twice.
  maxWorkers: 1,
};
