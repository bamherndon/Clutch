import { Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';

import { createApp } from '../src/app';

/**
 * The CDK entry point.
 *
 * Covered because it is the file that decides what actually gets deployed, and
 * `cdk synth` is the only other thing that exercises it.
 */

const ALLOW_PLACEHOLDER = { allowPlaceholderCode: true };

function stackIn(
  context: Record<string, unknown>,
  id = 'ClutchWebhooks'
): Stack {
  const app = createApp(context);
  const stack = app.node.children.find((child) => child.node.id === id);
  if (!stack) {
    throw new Error(
      `No stack named ${id}; found ` +
        app.node.children.map((child) => child.node.id).join(', ')
    );
  }
  return stack as Stack;
}

describe('createApp', () => {
  it('refuses to build a stack with no Lambda bundle', () => {
    // The receiver entry point (#30) and the dispatcher (#17) do not exist
    // yet. Refusing by default is what stops a `cdk deploy` putting a stub in
    // front of Heartland and answering 200 to every webhook.
    expect(() => createApp()).toThrow(/No receiver bundle/);
    expect(() => createApp({})).toThrow(/pass -c receiverAssetPath/);
  });

  it('accepts the context flag as the string the CLI passes', () => {
    // `-c allowPlaceholderCode=true` arrives as a string, not a boolean.
    expect(() =>
      createApp({ allowPlaceholderCode: 'true' })
    ).not.toThrow();
  });

  it('synthesizes the whole pipeline with placeholder code', () => {
    const template = Template.fromStack(stackIn(ALLOW_PLACEHOLDER));

    template.resourceCountIs('AWS::SQS::Queue', 3);
    template.resourceCountIs('AWS::Lambda::Function', 2);
    template.resourceCountIs('AWS::WAFv2::WebACL', 1);
    template.resourceCountIs('AWS::CloudFront::Distribution', 1);
    template.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
      BatchSize: 1,
    });
  });

  it('defaults to us-east-1, where a CloudFront-scoped Web ACL can exist', () => {
    expect(stackIn(ALLOW_PLACEHOLDER).region).toBe('us-east-1');
  });

  it('takes tenants and a stack name from context', () => {
    const outputs = Template.fromStack(
      stackIn(
        {
          ...ALLOW_PLACEHOLDER,
          tenantIds: 'bamherndon,other-store',
          stackName: 'ClutchWebhooksTest',
        },
        'ClutchWebhooksTest'
      )
    ).findOutputs('*');

    expect(Object.keys(outputs)).toEqual(
      expect.arrayContaining([
        'WebhookUrlBamherndonTransaction',
        'WebhookUrlOtherStoreItem',
      ])
    );
  });

  it('accepts a context list as an array too', () => {
    const outputs = Template.fromStack(
      stackIn({ ...ALLOW_PLACEHOLDER, tenantIds: ['other-store'] })
    ).findOutputs('*');
    expect(Object.keys(outputs)).toContain('WebhookUrlOtherStoreTransaction');
  });

  it('narrows to a single event when asked', () => {
    const outputs = Object.keys(
      Template.fromStack(
        stackIn({ ...ALLOW_PLACEHOLDER, events: 'item' })
      ).findOutputs('*')
    );

    expect(outputs).toContain('WebhookUrlBamherndonItem');
    expect(outputs).not.toContain('WebhookUrlBamherndonTransaction');
  });

  it('uses a real asset path when one is given', () => {
    // Any directory will do as an asset; the point is that the context value
    // is read rather than ignored once a bundle exists.
    const template = Template.fromStack(
      stackIn({
        receiverAssetPath: 'tests',
        receiverHandler: 'receiver.handler',
        dispatcherAssetPath: 'tests',
        dispatcherHandler: 'dispatcher.handler',
      })
    );

    template.hasResourceProperties('AWS::Lambda::Function', {
      Handler: 'receiver.handler',
    });
    template.hasResourceProperties('AWS::Lambda::Function', {
      Handler: 'dispatcher.handler',
    });
  });
});
