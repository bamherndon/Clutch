import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { captureFixtureIfAbsent } from '../../src/fixture-capture';

describe('captureFixtureIfAbsent', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clutch-fixture-test-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('writes a new fixture with capture metadata alongside the record', () => {
    const result = captureFixtureIfAbsent(
      'ticket',
      { id: 42, total: '19.99' },
      'GET /api/sales/tickets/42 (shadow)',
      dir
    );

    expect(result.written).toBe(true);
    const written = JSON.parse(fs.readFileSync(result.path, 'utf-8'));
    expect(written.record).toEqual({ id: 42, total: '19.99' });
    expect(written._source).toBe('GET /api/sales/tickets/42 (shadow)');
    expect(typeof written._capturedAt).toBe('string');
  });

  it('creates the fixtures directory if it does not exist yet', () => {
    const nested = path.join(dir, 'does', 'not', 'exist');
    const result = captureFixtureIfAbsent('item', { id: 1 }, 'source', nested);
    expect(fs.existsSync(result.path)).toBe(true);
  });

  it('does not overwrite an existing fixture', () => {
    const first = captureFixtureIfAbsent('ticket', { id: 1 }, 'first capture', dir);
    expect(first.written).toBe(true);

    const second = captureFixtureIfAbsent('ticket', { id: 2 }, 'second capture', dir);
    expect(second.written).toBe(false);

    const onDisk = JSON.parse(fs.readFileSync(second.path, 'utf-8'));
    expect(onDisk.record).toEqual({ id: 1 });
  });
});
