import { MissingConfigError, region, shadowTransactionFixture, stackName } from '../../src/config';

const ENV_KEYS = [
  'CLUTCH_STACK_NAME',
  'AWS_REGION',
  'AWS_DEFAULT_REGION',
  'SHADOW_TENANT_ID',
  'SHADOW_TRANSACTION_RECORD_ID',
];

describe('config', () => {
  const original: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = original[key];
      }
    }
  });

  describe('stackName', () => {
    it('throws a clear, named error rather than a default when CLUTCH_STACK_NAME is unset', () => {
      expect(() => stackName()).toThrow(MissingConfigError);
      expect(() => stackName()).toThrow(/CLUTCH_STACK_NAME/);
    });

    it('returns the value when set', () => {
      process.env.CLUTCH_STACK_NAME = 'ClutchWebhooksShadow';
      expect(stackName()).toBe('ClutchWebhooksShadow');
    });
  });

  describe('region', () => {
    it('defaults to us-east-1, matching the CDK app default', () => {
      expect(region()).toBe('us-east-1');
    });

    it('prefers AWS_REGION over the default', () => {
      process.env.AWS_REGION = 'us-west-2';
      expect(region()).toBe('us-west-2');
    });
  });

  describe('shadowTransactionFixture', () => {
    it('requires both the tenant id and a numeric record id', () => {
      expect(() => shadowTransactionFixture()).toThrow(MissingConfigError);

      process.env.SHADOW_TENANT_ID = 'bamherndon';
      expect(() => shadowTransactionFixture()).toThrow(/SHADOW_TRANSACTION_RECORD_ID/);

      process.env.SHADOW_TRANSACTION_RECORD_ID = 'not-a-number';
      expect(() => shadowTransactionFixture()).toThrow(/non-integer/);

      process.env.SHADOW_TRANSACTION_RECORD_ID = '4821';
      expect(shadowTransactionFixture()).toEqual({
        tenantId: 'bamherndon',
        recordId: 4821,
      });
    });
  });
});
