import {
  CLUTCH_ENVIRONMENT_ENV,
  CLUTCH_ENVIRONMENTS,
  environmentLogicalId,
  heartlandSecretPath,
  requireClutchEnvironment,
} from '../src';

describe('requireClutchEnvironment', () => {
  it('accepts both known environments', () => {
    expect(requireClutchEnvironment('live')).toBe('live');
    expect(requireClutchEnvironment('shadow')).toBe('shadow');
  });

  it('refuses anything else', () => {
    expect(() =>
      requireClutchEnvironment('staging' as 'live')
    ).toThrow(/Invalid Clutch environment/);
  });

  it('names the two known environments in the error', () => {
    expect(() => requireClutchEnvironment('staging' as 'live')).toThrow(
      /live, shadow/
    );
  });
});

describe('CLUTCH_ENVIRONMENTS', () => {
  it('is exactly live and shadow, in the order createApp builds them', () => {
    expect(CLUTCH_ENVIRONMENTS).toEqual(['live', 'shadow']);
  });
});

describe('environmentLogicalId', () => {
  it('capitalizes for use in a stack id', () => {
    expect(environmentLogicalId('live')).toBe('Live');
    expect(environmentLogicalId('shadow')).toBe('Shadow');
  });
});

describe('heartlandSecretPath', () => {
  it('puts the environment in the path', () => {
    expect(heartlandSecretPath('live')).toBe('clutch/live/heartland');
    expect(heartlandSecretPath('shadow')).toBe('clutch/shadow/heartland');
  });

  it('never produces the same path for both environments', () => {
    // The structural guard against "shadow config accidentally naming a
    // live tenant" (#45): the path differs by construction, not by whoever
    // configures each deployment remembering to type it differently.
    expect(heartlandSecretPath('live')).not.toBe(heartlandSecretPath('shadow'));
  });

  it('refuses an unknown environment', () => {
    expect(() => heartlandSecretPath('staging' as 'live')).toThrow(
      /Invalid Clutch environment/
    );
  });
});

describe('CLUTCH_ENVIRONMENT_ENV', () => {
  it('is the env var name every Lambda in the pipeline receives', () => {
    expect(CLUTCH_ENVIRONMENT_ENV).toBe('CLUTCH_ENVIRONMENT');
  });
});
