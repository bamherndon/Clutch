import { App, Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as lambda from 'aws-cdk-lib/aws-lambda';

import { ReceiverEdge, ReceiverEdgeProps } from '../src';
import { synthPipeline } from './helpers';

function synthEdge(
  props: Partial<ReceiverEdgeProps> = {},
  region = 'us-east-1'
): Template {
  const stack = new Stack(new App(), 'EdgeStack', {
    env: { account: '123456789012', region },
  });
  const fn = new lambda.Function(stack, 'Receiver', {
    runtime: lambda.Runtime.NODEJS_22_X,
    handler: 'index.handler',
    code: lambda.Code.fromInline('exports.handler = async () => ({});'),
  });
  const functionUrl = fn.addFunctionUrl({
    authType:
      props.signRequests === false
        ? lambda.FunctionUrlAuthType.NONE
        : lambda.FunctionUrlAuthType.AWS_IAM,
  });

  new ReceiverEdge(stack, 'Edge', { functionUrl, ...props });
  return Template.fromStack(stack);
}

describe('per-IP rate limiting is the primary defence', () => {
  it('blocks per source IP rather than globally', () => {
    // The whole point of preferring this to reserved concurrency: a
    // concurrency cap 429s whoever is over the line, Heartland included, and
    // Heartland disables endpoints that keep failing. A per-IP rule blocks the
    // flooder and leaves Heartland's requests alone.
    const template = synthEdge();
    template.hasResourceProperties('AWS::WAFv2::WebACL', {
      Scope: 'CLOUDFRONT',
      DefaultAction: { Allow: {} },
      Rules: Match.arrayWith([
        Match.objectLike({
          Action: { Block: {} },
          Statement: {
            RateBasedStatement: {
              AggregateKeyType: 'IP',
              EvaluationWindowSec: 300,
              Limit: 300,
            },
          },
        }),
      ]),
    });
  });

  it('allows by default, because Heartland\'s source IPs are not known', () => {
    const template = synthEdge();
    template.hasResourceProperties('AWS::WAFv2::WebACL', {
      DefaultAction: { Allow: {} },
    });
  });

  it('honours a custom limit and window', () => {
    const template = synthEdge({ rateLimit: 1000, rateLimitWindow: 60 });
    template.hasResourceProperties('AWS::WAFv2::WebACL', {
      Rules: Match.arrayWith([
        Match.objectLike({
          Statement: {
            RateBasedStatement: { Limit: 1000, EvaluationWindowSec: 60 },
          },
        }),
      ]),
    });
  });

  it('refuses a limit below the WAF floor', () => {
    expect(() => synthEdge({ rateLimit: 50 })).toThrow(/at least 100/);
  });

  it('refuses an evaluation window WAF does not accept', () => {
    expect(() => synthEdge({ rateLimitWindow: 90 })).toThrow(
      /rateLimitWindow must be one of/
    );
  });

  it('names the Web ACL so the metric dimension is knowable at synth', () => {
    const template = synthEdge();
    template.hasResourceProperties('AWS::WAFv2::WebACL', {
      Name: 'EdgeStack-receiver',
      VisibilityConfig: Match.objectLike({
        CloudWatchMetricsEnabled: true,
        MetricName: 'EdgeStack-receiver',
      }),
    });
  });
});

describe('CloudFront is a WAF mount point, not a cache', () => {
  it('attaches the Web ACL to the distribution', () => {
    // WAF cannot attach to a Function URL directly. That is the only reason
    // CloudFront is in this architecture.
    const template = synthEdge();
    template.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        WebACLId: Match.anyValue(),
      }),
    });
  });

  it('caches nothing and allows every method', () => {
    const template = synthEdge();
    const distribution = Object.values(
      template.findResources('AWS::CloudFront::Distribution')
    )[0].Properties.DistributionConfig as {
      DefaultCacheBehavior: Record<string, unknown>;
    };

    // CachingDisabled's managed policy id. A cached webhook response would be
    // a correctness bug, not a performance win.
    expect(distribution.DefaultCacheBehavior.CachePolicyId).toBe(
      '4135ea2d-6df8-44a3-9df3-4b5a84be39ad'
    );
    expect(distribution.DefaultCacheBehavior.AllowedMethods).toEqual(
      expect.arrayContaining(['POST'])
    );
    expect(distribution.DefaultCacheBehavior.ViewerProtocolPolicy).toBe(
      'https-only'
    );
  });

  it('signs requests to the origin so the Function URL can require IAM', () => {
    const template = synthEdge();
    template.resourceCountIs('AWS::CloudFront::OriginAccessControl', 1);
    template.hasResourceProperties('AWS::CloudFront::OriginAccessControl', {
      OriginAccessControlConfig: Match.objectLike({
        OriginAccessControlOriginType: 'lambda',
        SigningBehavior: 'always',
        SigningProtocol: 'sigv4',
      }),
    });
  });

  it('leaves the origin unsigned only when explicitly asked', () => {
    const template = synthEdge({ signRequests: false });
    template.resourceCountIs('AWS::CloudFront::OriginAccessControl', 0);
  });
});

describe('the migration escape hatch', () => {
  it('leaves the Function URL public and unsigned, and says so', () => {
    const { stack, template } = synthPipeline({
      allowDirectFunctionUrlAccess: true,
    });

    template.hasResourceProperties('AWS::Lambda::Url', { AuthType: 'NONE' });
    template.resourceCountIs('AWS::CloudFront::OriginAccessControl', 0);
    template.resourceCountIs('AWS::CloudFront::Distribution', 1);

    const warnings = stack.pipeline.node.metadata
      .map((entry) => String(entry.data))
      .join(' ');
    expect(warnings).toContain('bypassed');
  });
});

describe('the us-east-1 requirement', () => {
  it('refuses another region with the reason', () => {
    // A CLOUDFRONT-scoped Web ACL is a global resource that only exists in
    // us-east-1. Without this check the failure is an opaque WAF validation
    // error several minutes into a deploy.
    expect(() => synthEdge({}, 'us-west-2')).toThrow(/must be deployed in us-east-1/);
  });

  it('skips the check for an environment-agnostic stack', () => {
    const stack = new Stack(new App(), 'AgnosticStack');
    const fn = new lambda.Function(stack, 'Receiver', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => ({});'),
    });
    const functionUrl = fn.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.AWS_IAM,
    });

    expect(() => new ReceiverEdge(stack, 'Edge', { functionUrl })).not.toThrow();
  });
});
