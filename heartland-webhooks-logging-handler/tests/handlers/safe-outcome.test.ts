import { safeOutcome } from '../../src/handlers/safe-outcome';
import { RecordingLogger } from '../helpers/recording-logger';

describe('safeOutcome', () => {
  it('returns the body result unchanged on success', () => {
    const logger = new RecordingLogger();

    const outcome = safeOutcome(logger, 'doing a thing', () => ({
      ok: true,
      details: { fine: true },
    }));

    expect(outcome).toEqual({ ok: true, details: { fine: true } });
    expect(logger.lines).toHaveLength(0);
  });

  it('catches a throw from body and reports a failure outcome instead of propagating', () => {
    const logger = new RecordingLogger();

    const outcome = safeOutcome(logger, 'doing a risky thing', () => {
      throw new Error('boom');
    });

    expect(outcome.ok).toBe(false);
    expect(logger.find('failed while doing a risky thing')).toBeDefined();
  });

  it('still returns a failure outcome even if logging the failure itself throws', () => {
    const logger = new RecordingLogger();
    jest.spyOn(logger, 'error').mockImplementation(() => {
      throw new Error('logger is also broken');
    });

    expect(() =>
      safeOutcome(logger, 'doing a thing', () => {
        throw new Error('boom');
      })
    ).not.toThrow();
  });
});
