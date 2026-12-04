import { MissingStackOutputError } from '../../src/shadow/stack-outputs';
import {
  coreDeadLetterQueueUrl,
  handlerDeadLetterQueueUrl,
  heartlandSecretArn,
  webhookUrl,
  workQueueUrl,
} from '../../src/shadow/resource-names';

describe('resource-names', () => {
  // The URL value carries /<tenantId>/<event>/<environment> as of #51 — the
  // trailing environment segment core's fromPathSegment(0) resolver never
  // sees — but the *output key* this package looks up was not renamed, so
  // that is the only thing worth asserting on the value here.
  const outputs = {
    WorkQueueUrl: 'https://sqs.example/work',
    CoreDeadLetterQueueUrl: 'https://sqs.example/core-dlq',
    HandlerDeadLetterQueueUrl: 'https://sqs.example/handler-dlq',
    HeartlandSecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:clutch/shadow/heartland-abc123',
    WebhookUrlBamherndonTransaction: 'https://edge.example/bamherndon/transaction/shadow',
  };

  it('reads the three queue URLs straight off the outputs', () => {
    expect(workQueueUrl(outputs)).toBe(outputs.WorkQueueUrl);
    expect(coreDeadLetterQueueUrl(outputs)).toBe(outputs.CoreDeadLetterQueueUrl);
    expect(handlerDeadLetterQueueUrl(outputs)).toBe(outputs.HandlerDeadLetterQueueUrl);
  });

  it('reads the Heartland secret ARN straight off the outputs', () => {
    expect(heartlandSecretArn(outputs)).toBe(outputs.HeartlandSecretArn);
  });

  it('reconstructs the webhook URL output key from tenant id and event', () => {
    expect(webhookUrl(outputs, 'bamherndon', 'transaction')).toBe(
      'https://edge.example/bamherndon/transaction/shadow'
    );
  });

  it('fails loudly, listing available outputs, when the expected key is not there', () => {
    expect(() => webhookUrl(outputs, 'someone-else', 'item')).toThrow(
      MissingStackOutputError
    );
  });

  it('hyphenated tenant ids map through tenantLogicalId, not through the raw id', () => {
    const withHyphen = {
      ...outputs,
      WebhookUrlBricksAndMinifigsHerndonItem: 'https://edge.example/bricks-and-minifigs-herndon/item/shadow',
    };
    expect(webhookUrl(withHyphen, 'bricks-and-minifigs-herndon', 'item')).toBe(
      'https://edge.example/bricks-and-minifigs-herndon/item/shadow'
    );
  });
});
