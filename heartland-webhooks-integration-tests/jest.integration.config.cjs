// jest.integration.config.cjs
//
// Only reachable through `npm run test:integration`, never through `build`.
// Real network calls to AWS and to Heartland take real time, so the default
// jest timeout is raised well past it — the per-test poll timeouts in
// src/polling.ts are the ones that should fire first and explain themselves;
// this is just a backstop against a hang.
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['<rootDir>/tests/integration/**/*.test.ts'],
  moduleFileExtensions: ['ts', 'js'],
  rootDir: '.',
  testTimeout: 120_000,
  collectCoverage: false,
};
