import * as fs from 'fs';
import * as path from 'path';

/**
 * Turn a one-time observation of a real Heartland response into a permanent
 * fixture in `heartland-webhooks-core`'s tests — the actual payoff of this
 * whole package (see the issue: "that is how a one-time observation becomes
 * a permanent regression test").
 *
 * This is a *mechanism*, not something this PR runs: nothing is deployed
 * yet, so no shadow stack exists to observe, and this package does not
 * modify `heartland-webhooks-core` as part of landing. The first successful
 * `npm run test:integration` run against a real shadow environment is what
 * actually writes the file — see the PR description.
 *
 * Writes once, not every run: if a fixture already exists, a later run
 * leaves it alone and says so, rather than silently overwriting a file a
 * human may have since trimmed or annotated by hand. Delete the file to
 * force a re-capture.
 */

const CORE_FIXTURES_DIR = path.resolve(
  __dirname,
  '..',
  '..',
  'heartland-webhooks-core',
  'tests',
  'fixtures'
);

export interface CapturedFixture {
  _capturedAt: string;
  _source: string;
  _note: string;
  record: unknown;
}

export interface CaptureResult {
  path: string;
  written: boolean;
  reason: string;
}

/**
 * @param name file stem, e.g. `ticket` or `inventory-item` — becomes
 * `<name>.sample.json`.
 * @param source where the record came from, e.g.
 * `GET /api/sales/tickets/4821 (shadow)`.
 */
export function captureFixtureIfAbsent(
  name: string,
  record: unknown,
  source: string,
  fixturesDir: string = CORE_FIXTURES_DIR
): CaptureResult {
  const filePath = path.join(fixturesDir, `${name}.sample.json`);

  if (fs.existsSync(filePath)) {
    return {
      path: filePath,
      written: false,
      reason: 'fixture already exists; leaving it alone',
    };
  }

  const payload: CapturedFixture = {
    _capturedAt: new Date().toISOString(),
    _source: source,
    _note:
      'Captured by heartland-webhooks-integration-tests from a real ' +
      'Heartland response. This is ground truth, not a hand-written ' +
      'fixture — the PR that lands the first real capture should add a ' +
      'short README in heartland-webhooks-core/tests/fixtures/ recording ' +
      'its provenance, since this package does not modify core.',
    record,
  };

  fs.mkdirSync(fixturesDir, { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8');

  return { path: filePath, written: true, reason: 'captured' };
}
