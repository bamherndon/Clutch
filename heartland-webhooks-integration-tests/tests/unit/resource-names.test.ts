import { MissingStackOutputError } from '../../src/shadow/stack-outputs';
import {
  coreDeadLetterQueueUrl,
  handlerDeadLetterQueueUrl,
  webhookUrl,
  workQueueUrl,
} from '../../src/shadow/resource-names';

describe('resource-names', () => {
  const outputs = {
    WorkQueueUrl: 'https://sqs.example/work',
    CoreDeadLetterQueueUrl: 'https://sqs.example/core-dlq',
    HandlerDeadLetterQueueUrl: 'https://sqs.example/handler-dlq',
    WebhookUrlBamherndonTransaction: 'https://edge.example/bamherndon/transaction',
  };

  it('reads the three queue URLs straight off the outputs', () => {
    expect(workQueueUrl(outputs)).toBe(outputs.WorkQueueUrl);
    expect(coreDeadLetterQueueUrl(outputs)).toBe(outputs.CoreDeadLetterQueueUrl);
    expect(handlerDeadLetterQueueUrl(outputs)).toBe(outputs.HandlerDeadLetterQueueUrl);
  });

  it('reconstructs the webhook URL output key from tenant id and event', () => {
    expect(webhookUrl(outputs, 'bamherndon', 'transaction')).toBe(
      'https://edge.example/bamherndon/transaction'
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
      WebhookUrlBricksAndMinifigsHerndonItem: 'https://edge.example/bricks-and-minifigs-herndon/item',
    };
    expect(webhookUrl(withHyphen, 'bricks-and-minifigs-herndon', 'item')).toBe(
      'https://edge.example/bricks-and-minifigs-herndon/item'
    );
  });
});
