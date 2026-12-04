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
  // A fixed small count, not a fraction. `'50%'` was the first attempt and it
  // is the wrong shape: it scales with cores, and the machines that have many
  // cores are not reliably the ones with memory to match. On a 12-core laptop
  // it meant six workers plus a parent, and a system-wide OOM followed with
  // eight node processes holding 6.5 GB of 7.8 GB — the kernel then killed a
  // browser, because the OOM killer picks the most killable process rather
  // than the one responsible.
  //
  // Two is enough to overlap I/O-bound suites and small enough that the whole
  // repo's builds stay bounded when something else is running. These suites
  // are fast; the time this costs is not worth the failure it prevents.
  //
  // Driven by CLUTCH_JEST_WORKERS rather than hardcoded, with 2 kept as the
  // default: a bare, unqueued `npm test` is the unsafe path (nothing stops
  // it running alongside another agent's build) and must stay conservative.
  // scripts/test-runner.sh sets the env var higher only because it holds the
  // exclusion lock first — see issue #53 and CLAUDE.md. Raising the literal
  // `2` here instead would raise it for the unqueued path too.
  maxWorkers: Number(process.env.CLUTCH_JEST_WORKERS) || 2,
  workerIdleMemoryLimit: '512MB',
};
