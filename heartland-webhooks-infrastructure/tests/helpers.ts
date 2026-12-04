import { App, Duration } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as lambda from 'aws-cdk-lib/aws-lambda';

import {
  LambdaSource,
  WebhookPipelineStack,
  WebhookPipelineStackProps,
} from '../src';

/**
 * A Lambda bundle stand-in.
 *
 * Inline code, so these tests need no build artifact from the receiver or
 * dispatcher packages — neither of which exists yet. The construct only cares
 * about the asset and the handler string, which is the point of taking them as
 * parameters.
 */
export function inlineSource(
  role: string,
  overrides: Partial<LambdaSource> = {}
): LambdaSource {
  return {
    code: lambda.Code.fromInline(
      `exports.handler = async () => ({ role: '${role}' });`
    ),
    handler: 'index.handler',
    ...overrides,
  };
}

export type TestStackProps = Partial<
  Omit<WebhookPipelineStackProps, 'receiver' | 'dispatcher'>
> & {
  receiver?: LambdaSource;
  dispatcher?: LambdaSource;
};

/**
 * A synthesized pipeline stack.
 *
 * Pinned to us-east-1 and a concrete account: the Web ACL is
 * CLOUDFRONT-scoped, and an environment-agnostic stack would skip the region
 * check these tests want exercised.
 */
export function synthPipeline(props: TestStackProps = {}): {
  stack: WebhookPipelineStack;
  template: Template;
} {
  const app = new App();
  const stack = new WebhookPipelineStack(app, 'TestStack', {
    env: { account: '123456789012', region: 'us-east-1' },
    tenantIds: ['bamherndon'],
    environment: 'live',
    ...props,
    receiver: props.receiver ?? inlineSource('receiver'),
    dispatcher:
      props.dispatcher ??
      inlineSource('dispatcher', { timeout: Duration.minutes(2) }),
  });
  return { stack, template: Template.fromStack(stack) };
}

/** The sole resource of a type, failing if there is not exactly one. */
export function onlyResource(
  template: Template,
  type: string
): Record<string, unknown> {
  const matches = template.findResources(type);
  const keys = Object.keys(matches);
  if (keys.length !== 1) {
    throw new Error(
      `Expected exactly one ${type}, found ${keys.length}: ${keys.join(', ')}`
    );
  }
  return matches[keys[0]].Properties as Record<string, unknown>;
}

/** Resources of a type, keyed by logical id. */
export function resources(
  template: Template,
  type: string
): Record<string, { Properties: Record<string, unknown> }> {
  return template.findResources(type) as Record<
    string,
    { Properties: Record<string, unknown> }
  >;
}
