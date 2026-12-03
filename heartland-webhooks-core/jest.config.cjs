// jest.config.cjs
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['**/tests/**/*.test.ts'],
  moduleFileExtensions: ['ts', 'js'],
  rootDir: '.',
  collectCoverageFrom: ['src/**/*.ts'],
  coveragePathIgnorePatterns: ['<rootDir>/src/index.ts'],
  coverageDirectory: 'coverage',
  coverageReporters: ['text', 'lcov'],
  collectCoverage: true,
  // Bound the worker pool and recycle workers that grow.
  //
  // Jest defaults to one worker per core less one, and each worker holds its own
  // ts-jest compiler. That is sized for cores rather than for memory, which is
  // the wrong constraint here: a 12-core machine with 8 GB spawns eleven
  // compilers, and several package builds running at once — the normal state
  // when more than one agent is working the repo — exhausts memory and takes
  // the machine into swap. `workerIdleMemoryLimit` is the part that prevents an
  // outright OOM kill (exit 137, a bare "Killed", no failing test to point at);
  // `maxWorkers` reduces the peak that gets there.
  //
  // A fraction rather than a count so CI's smaller runners scale down instead
  // of oversubscribing. The infrastructure package pins 1 instead, because
  // every suite there loads aws-cdk-lib.
  maxWorkers: '50%',
  workerIdleMemoryLimit: '512MB',
};
