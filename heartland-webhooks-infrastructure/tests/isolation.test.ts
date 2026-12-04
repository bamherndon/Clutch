import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';

import { ClutchEnvironment, WebhookPipelineStack } from '../src';
import { inlineSource } from './helpers';

/**
 * Cross-environment isolation assertions for #45.
 *
 * Every other suite in this package tests one environment's stack by itself.
 * This file is the one that matters for the risk #45 names as unique to a
 * single account: with no account boundary, nothing but code review stops a
 * copy-pasted grant or a wildcard ARN from letting a live role touch a shadow
 * resource, or the reverse — and the failure would be silent. So these tests
 * build *both* environments in one `App`, the way `createApp` really does,
 * and check the synthesized templates against each other rather than each
 * one alone.
 *
 * What is asserted here, and what is not:
 *
 * - No role in either stack is granted anything on a resource whose ARN or
 *   name carries the other environment's identity.
 * - No `Resource: "*"` on an `sqs:` or `secretsmanager:` grant, in either
 *   stack — a wildcard today is a cross-environment hole the moment the
 *   second stack exists, whether or not anything currently resolves through
 *   it.
 * - Neither stack has a CloudFormation stack dependency on the other, and
 *   neither template contains an `Fn::ImportValue` — the only mechanism CDK
 *   has for one stack's resources to reach into another's, and this app
 *   never uses it.
 * - The two environments' secrets, alarms, and Web ACL all land on different
 *   physical names.
 *
 * What this does **not** assert: that the account could not be a shared
 * blast radius for something outside CloudFormation's model entirely — a
 * human with console access, or a role created outside this stack. Synth-time
 * assertions can only reach what CDK renders.
 */

function buildBothEnvironments(): {
  app: App;
  live: WebhookPipelineStack;
  shadow: WebhookPipelineStack;
  liveTemplate: Template;
  shadowTemplate: Template;
} {
  const app = new App();
  const common = {
    tenantIds: ['bamherndon'],
    receiver: inlineSource('receiver'),
    dispatcher: inlineSource('dispatcher'),
  };

  const stacks = {} as Record<
    ClutchEnvironment,
    { stack: WebhookPipelineStack; id: string }
  >;
  for (const environment of ['live', 'shadow'] as const) {
    const id = `ClutchWebhooks${environment === 'live' ? 'Live' : 'Shadow'}`;
    stacks[environment] = {
      id,
      stack: new WebhookPipelineStack(app, id, {
        env: { account: '123456789012', region: 'us-east-1' },
        environment,
        ...common,
      }),
    };
  }

  return {
    app,
    live: stacks.live.stack,
    shadow: stacks.shadow.stack,
    liveTemplate: Template.fromStack(stacks.live.stack),
    shadowTemplate: Template.fromStack(stacks.shadow.stack),
  };
}

/** Every `Resource` an `AWS::IAM::Policy` statement in the template grants. */
function grantedResourceStrings(template: Template): string[] {
  const policies = Object.values(
    template.findResources('AWS::IAM::Policy')
  ) as { Properties: { PolicyDocument: { Statement: unknown[] } } }[];
  return policies.flatMap((policy) =>
    policy.Properties.PolicyDocument.Statement.map((statement) =>
      JSON.stringify((statement as { Resource?: unknown }).Resource)
    )
  );
}

describe('cross-environment IAM isolation', () => {
  it('grants no role in live a resource whose ARN carries "shadow"', () => {
    const { liveTemplate } = buildBothEnvironments();
    for (const resource of grantedResourceStrings(liveTemplate)) {
      expect(resource.toLowerCase()).not.toContain('shadow');
    }
  });

  it('grants no role in shadow a resource whose ARN carries "live"', () => {
    const { shadowTemplate } = buildBothEnvironments();
    for (const resource of grantedResourceStrings(shadowTemplate)) {
      // "live" is a common enough substring (e.g. "Delivery") that a naive
      // check would false-positive; every logical id in this stack is built
      // from PascalCase construct ids, so the collision this guards against
      // is the capitalized stack-name fragment, not the bare word.
      expect(resource).not.toContain('ClutchWebhooksLive');
    }
  });

  it('never grants a wildcard resource on an sqs: or secretsmanager: action', () => {
    for (const template of [
      buildBothEnvironments().liveTemplate,
      buildBothEnvironments().shadowTemplate,
    ]) {
      const policies = Object.values(
        template.findResources('AWS::IAM::Policy')
      ) as { Properties: { PolicyDocument: { Statement: unknown[] } } }[];

      for (const policy of policies) {
        for (const statement of policy.Properties.PolicyDocument.Statement) {
          const { Action, Resource } = statement as {
            Action?: unknown;
            Resource?: unknown;
          };
          const actions = (Array.isArray(Action) ? Action : [Action]).map(
            String
          );
          const touchesQueueOrSecret = actions.some(
            (action) =>
              action.startsWith('sqs:') || action.startsWith('secretsmanager:')
          );
          if (!touchesQueueOrSecret) {
            continue;
          }
          const resources = Array.isArray(Resource) ? Resource : [Resource];
          for (const resource of resources) {
            expect(resource).not.toBe('*');
          }
        }
      }
    }
  });

  it('reserves a different Heartland secret path per environment', () => {
    const { liveTemplate, shadowTemplate } = buildBothEnvironments();
    liveTemplate.hasResourceProperties('AWS::SecretsManager::Secret', {
      Name: 'clutch/live/heartland',
    });
    shadowTemplate.hasResourceProperties('AWS::SecretsManager::Secret', {
      Name: 'clutch/shadow/heartland',
    });
  });
});

describe('no cross-stack reference exists between the two environments', () => {
  it('has no CloudFormation stack dependency either way', () => {
    // CDK only creates a stack dependency when one stack's resource is
    // consumed by another's. This app never passes a construct from one
    // environment's stack into the other's, so this has to be empty — and
    // asserting it directly means a future change that accidentally wires
    // them together fails here rather than being discovered as a surprising
    // deploy ordering.
    const { live, shadow } = buildBothEnvironments();
    expect(live.dependencies).toHaveLength(0);
    expect(shadow.dependencies).toHaveLength(0);
  });

  it('contains no Fn::ImportValue in either template', () => {
    // The only mechanism CDK has for one stack to read another's resource
    // identity. Its absence is a stronger statement than "no dependency
    // listed" — it means no exported value was ever produced to import.
    const { liveTemplate, shadowTemplate } = buildBothEnvironments();
    expect(JSON.stringify(liveTemplate.toJSON())).not.toContain(
      'Fn::ImportValue'
    );
    expect(JSON.stringify(shadowTemplate.toJSON())).not.toContain(
      'Fn::ImportValue'
    );
  });
});

describe('physical names differ between environments', () => {
  it('tags every resource with its own environment', () => {
    const { live, shadow } = buildBothEnvironments();
    expect(live.tags.tagValues()['clutch:environment']).toBe('live');
    expect(shadow.tags.tagValues()['clutch:environment']).toBe('shadow');
  });

  it('names the Web ACL after its own stack', () => {
    const { liveTemplate, shadowTemplate } = buildBothEnvironments();
    liveTemplate.hasResourceProperties('AWS::WAFv2::WebACL', {
      Name: 'ClutchWebhooksLive-receiver',
    });
    shadowTemplate.hasResourceProperties('AWS::WAFv2::WebACL', {
      Name: 'ClutchWebhooksShadow-receiver',
    });
  });

  it('names every alarm after its own stack', () => {
    const { liveTemplate, shadowTemplate } = buildBothEnvironments();
    const names = (template: Template): string[] =>
      Object.values(template.findResources('AWS::CloudWatch::Alarm')).map(
        (alarm) => String((alarm as { Properties: { AlarmName: string } }).Properties.AlarmName)
      );

    const liveNames = names(liveTemplate);
    const shadowNames = names(shadowTemplate);
    expect(liveNames.length).toBeGreaterThan(0);
    expect(liveNames.every((name) => name.startsWith('ClutchWebhooksLive-'))).toBe(
      true
    );
    expect(
      shadowNames.every((name) => name.startsWith('ClutchWebhooksShadow-'))
    ).toBe(true);
    expect(liveNames.some((name) => shadowNames.includes(name))).toBe(false);
  });

  it('builds a distinct webhook URL for the same tenant and event', () => {
    const { live, shadow } = buildBothEnvironments();
    expect(live.pipeline.endpoints[0].url).not.toBe(
      shadow.pipeline.endpoints[0].url
    );
  });
});

describe('two stacks sharing a stack-id namespace do not collide', () => {
  it('refuses to add two stacks with the same id to one app', () => {
    // Not an #45-specific guard — this is CDK's own behavior — but worth
    // pinning down, because it is the mechanism `createApp`'s
    // assertDistinctStackNames leans on existing at all: two constructs
    // cannot share an id under the same parent.
    const app = new App();
    new Stack(app, 'Dup');
    expect(() => new Stack(app, 'Dup')).toThrow();
  });
});
