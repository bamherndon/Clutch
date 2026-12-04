import { Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';

import { createApp } from '../src/app';
import { WebhookPipelineStack } from '../src';

/**
 * The CDK entry point.
 *
 * Covered because it is the file that decides what actually gets deployed, and
 * `cdk synth` is the only other thing that exercises it.
 *
 * Since #45, `createApp` always builds two stacks — `live` and `shadow` — so
 * most tests here work with both, and `stackIn` defaults to the live one.
 */

const ALLOW_PLACEHOLDER = { allowPlaceholderCode: true };

function stackIn(
  context: Record<string, unknown>,
  id = 'ClutchWebhooksLive'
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

function stacksIn(context: Record<string, unknown>): Stack[] {
  const app = createApp(context);
  return ['ClutchWebhooksLive', 'ClutchWebhooksShadow'].map((id) => {
    const stack = app.node.children.find((child) => child.node.id === id);
    if (!stack) {
      throw new Error(`No stack named ${id}`);
    }
    return stack as Stack;
  });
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

  it('builds exactly two stacks: live and shadow', () => {
    const app = createApp(ALLOW_PLACEHOLDER);
    const stackIds = app.node.children
      .filter((child) => child instanceof Stack)
      .map((child) => child.node.id);
    expect(stackIds.sort()).toEqual(
      ['ClutchWebhooksLive', 'ClutchWebhooksShadow'].sort()
    );
  });

  it('synthesizes the whole pipeline with placeholder code, per environment', () => {
    for (const stack of stacksIn(ALLOW_PLACEHOLDER)) {
      const template = Template.fromStack(stack);
      template.resourceCountIs('AWS::SQS::Queue', 3);
      template.resourceCountIs('AWS::Lambda::Function', 2);
      template.resourceCountIs('AWS::WAFv2::WebACL', 1);
      template.resourceCountIs('AWS::CloudFront::Distribution', 1);
      template.resourceCountIs('AWS::SecretsManager::Secret', 1);
      template.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
        BatchSize: 1,
      });
    }
  });

  it('gives each stack its own environment and Heartland secret path', () => {
    const [live, shadow] = stacksIn(ALLOW_PLACEHOLDER);
    Template.fromStack(live).hasResourceProperties(
      'AWS::SecretsManager::Secret',
      { Name: 'clutch/live/heartland' }
    );
    Template.fromStack(shadow).hasResourceProperties(
      'AWS::SecretsManager::Secret',
      { Name: 'clutch/shadow/heartland' }
    );
  });

  it('defaults to us-east-1, where a CloudFront-scoped Web ACL can exist', () => {
    for (const stack of stacksIn(ALLOW_PLACEHOLDER)) {
      expect(stack.region).toBe('us-east-1');
    }
  });

  it('resolves both environments to the ambient account by default', () => {
    const [live, shadow] = stacksIn(ALLOW_PLACEHOLDER);
    expect(live.account).toBe(shadow.account);
  });

  it('resolves each environment to its own account when given one, and ' +
    'both stacks still synthesize', () => {
    // The seam #45 asked for: moving shadow to its own account is a context
    // value, not a refactor. If both stacks keep synthesizing when the
    // accounts differ, nothing in this app secretly assumed they were the
    // same.
    const [live, shadow] = stacksIn({
      ...ALLOW_PLACEHOLDER,
      liveAccountId: '111111111111',
      shadowAccountId: '222222222222',
    });

    expect(live.account).toBe('111111111111');
    expect(shadow.account).toBe('222222222222');
    expect(() => Template.fromStack(live)).not.toThrow();
    expect(() => Template.fromStack(shadow)).not.toThrow();
  });

  it('refuses two environments configured to the same stack name', () => {
    expect(() =>
      createApp({
        ...ALLOW_PLACEHOLDER,
        liveStackName: 'SameName',
        shadowStackName: 'SameName',
      })
    ).toThrow(/would both deploy as stack/);
  });

  it('accepts distinct stack name overrides', () => {
    const app = createApp({
      ...ALLOW_PLACEHOLDER,
      liveStackName: 'ClutchLiveCustom',
      shadowStackName: 'ClutchShadowCustom',
    });
    const stackIds = app.node.children
      .filter((child) => child instanceof Stack)
      .map((child) => child.node.id);
    expect(stackIds.sort()).toEqual(
      ['ClutchLiveCustom', 'ClutchShadowCustom'].sort()
    );
  });

  it('takes tenants from context, applied to both environments', () => {
    const [live, shadow] = stacksIn({
      ...ALLOW_PLACEHOLDER,
      tenantIds: 'bamherndon,other-store',
    });

    for (const stack of [live, shadow]) {
      const outputs = Template.fromStack(stack).findOutputs('*');
      expect(Object.keys(outputs)).toEqual(
        expect.arrayContaining([
          'WebhookUrlBamherndonTransaction',
          'WebhookUrlOtherStoreItem',
        ])
      );
    }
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

  it('uses a real asset path when one is given, for both environments', () => {
    // Any directory will do as an asset; the point is that the context value
    // is read rather than ignored once a bundle exists, and that both stacks
    // get it — #45 is explicit that the two environments share handler code.
    for (const stack of stacksIn({
      receiverAssetPath: 'tests',
      receiverHandler: 'receiver.handler',
      dispatcherAssetPath: 'tests',
      dispatcherHandler: 'dispatcher.handler',
    })) {
      const template = Template.fromStack(stack);
      template.hasResourceProperties('AWS::Lambda::Function', {
        Handler: 'receiver.handler',
      });
      template.hasResourceProperties('AWS::Lambda::Function', {
        Handler: 'dispatcher.handler',
      });
    }
  });

  it('gives each environment\'s webhook URL a distinct environment segment', () => {
    const [live, shadow] = stacksIn(ALLOW_PLACEHOLDER) as WebhookPipelineStack[];
    expect(live.pipeline.endpoints[0].url).toMatch(/\/live$/);
    expect(shadow.pipeline.endpoints[0].url).toMatch(/\/shadow$/);
  });
});
