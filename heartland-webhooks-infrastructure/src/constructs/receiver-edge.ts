import { Stack, Token } from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import { Construct } from 'constructs';

/**
 * CloudFront + WAF in front of the receiver's Function URL.
 *
 * This is the *primary* defence against a flood, and reserved concurrency on
 * the receiver is the backstop — not the other way round. The reasoning is in
 * issue #19 and worth restating because it inverts the obvious ordering:
 *
 * A reserved-concurrency cap rejects whoever is over the line with a 429, and
 * it cannot tell who that is. Heartland disables endpoints that keep failing
 * (`heartland-webhooks-core/design/adr/0002-always-200.md`), so a flood from
 * anywhere that pushed the receiver into throttling would start 429ing
 * *Heartland* — converting a denial of service into a disabled webhook, which
 * outlasts the attack and needs a human to undo. A per-IP rate limit
 * discriminates where a concurrency cap cannot: the flooding IP is blocked and
 * Heartland's requests are unaffected.
 *
 * CloudFront is here only because WAF cannot attach to a Lambda Function URL
 * directly. It is a WAF mount point, which is why caching is disabled.
 */

/** WAF's floor for a rate-based rule. */
const MIN_WAF_RATE_LIMIT = 100;

/** Windows WAF accepts for a rate-based rule, in seconds. */
const WAF_EVALUATION_WINDOWS = [60, 120, 300, 600];

export interface ReceiverEdgeProps {
  /**
   * The receiver's Function URL.
   *
   * Must be `AWS_IAM`-authenticated: origin access control signs CloudFront's
   * requests, and a Function URL left on `NONE` stays reachable directly,
   * which would make the WAF rule a suggestion. CDK enforces this pairing too;
   * this construct says so earlier and with a reason.
   */
  functionUrl: lambda.IFunctionUrl;

  /**
   * Sign CloudFront→Lambda with origin access control. Default true.
   *
   * Turning it off is the only way to have CloudFront in front of a Function
   * URL that is *also* publicly callable, which is what a migration window
   * needs — the old Function URL stays registered with Heartland while the
   * CloudFront URL is registered and verified. It is a real hole for as long
   * as it is set: anyone can post past the WAF rule to the Function URL.
   */
  signRequests?: boolean;

  /**
   * Requests per IP per evaluation window before WAF blocks. Default 300.
   *
   * 300 in five minutes is one per second sustained, which is orders of
   * magnitude above anything a store's webhook traffic produces and still well
   * under what would trouble the receiver.
   */
  rateLimit?: number;

  /** Evaluation window in seconds: 60, 120, 300, or 600. Default 300. */
  rateLimitWindow?: number;

  /** Description on the distribution. */
  comment?: string;

  /**
   * Name of the Web ACL. Defaults to `<stackName>-receiver`.
   *
   * Explicit because CloudWatch keys WAF metrics by ACL name — see
   * {@link ReceiverEdge.metricBlockedRequests}.
   */
  webAclName?: string;
}

export class ReceiverEdge extends Construct {
  readonly distribution: cloudfront.Distribution;
  readonly webAcl: wafv2.CfnWebACL;
  readonly webAclName: string;
  readonly rateLimit: number;

  /** The host webhook URLs are built against. */
  readonly domainName: string;

  constructor(scope: Construct, id: string, props: ReceiverEdgeProps) {
    super(scope, id);

    requireUsEast1(this);

    this.webAclName =
      props.webAclName ?? `${Stack.of(this).stackName}-receiver`;

    this.rateLimit = props.rateLimit ?? 300;
    const window = props.rateLimitWindow ?? 300;

    if (this.rateLimit < MIN_WAF_RATE_LIMIT) {
      throw new Error(
        `rateLimit must be at least ${MIN_WAF_RATE_LIMIT}; WAF rejects a ` +
          `lower limit on a rate-based rule. Got ${this.rateLimit}.`
      );
    }
    if (!WAF_EVALUATION_WINDOWS.includes(window)) {
      throw new Error(
        `rateLimitWindow must be one of ${WAF_EVALUATION_WINDOWS.join(', ')} ` +
          `seconds; got ${window}.`
      );
    }

    this.webAcl = new wafv2.CfnWebACL(this, 'WebAcl', {
      name: this.webAclName,
      // CLOUDFRONT scope is a global resource and only exists in us-east-1.
      scope: 'CLOUDFRONT',
      // Allow by default. This is a rate limiter, not an allowlist: we do not
      // know Heartland's source addresses and must not need to.
      defaultAction: { allow: {} },
      description:
        'Per-IP rate limiting for the Clutch Heartland webhook receiver',
      visibilityConfig: {
        cloudWatchMetricsEnabled: true,
        // Same string as the ACL name so the `WebACL` metric dimension is the
        // one `metricBlockedRequests()` builds against under either of WAF's
        // two documented readings of this field.
        metricName: this.webAclName,
        sampledRequestsEnabled: true,
      },
      rules: [
        {
          name: 'PerIpRateLimit',
          priority: 0,
          action: { block: {} },
          statement: {
            rateBasedStatement: {
              limit: this.rateLimit,
              evaluationWindowSec: window,
              aggregateKeyType: 'IP',
            },
          },
          visibilityConfig: {
            cloudWatchMetricsEnabled: true,
            metricName: 'ClutchReceiverPerIpRateLimit',
            sampledRequestsEnabled: true,
          },
        },
      ],
    });

    this.distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment:
        props.comment ??
        'Clutch Heartland webhook receiver (WAF per-IP rate limiting)',
      webAclId: this.webAcl.attrArn,
      defaultBehavior: {
        // Origin access control signs CloudFront→Lambda with SigV4, so the
        // Function URL can require AWS_IAM and the WAF rule cannot be
        // sidestepped by posting to the Function URL directly. Unsigned is
        // the migration shape, and leaves that bypass open.
        origin:
          props.signRequests === false
            ? new origins.FunctionUrlOrigin(props.functionUrl)
            : origins.FunctionUrlOrigin.withOriginAccessControl(
                props.functionUrl
              ),
        // Webhooks are POSTs.
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        // Nothing here is cacheable, and a cached webhook response would be a
        // correctness bug rather than a performance win.
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        // Forward everything the receiver's envelope logging and tenant
        // resolution might read. Host is excluded because the origin is the
        // Function URL's own host; forwarding the viewer's would break SigV4.
        originRequestPolicy:
          cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
      },
      // Price class is irrelevant for a webhook endpoint; the cheapest set of
      // edge locations is fine.
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      // No `minimumProtocolVersion`: it only takes effect with a custom
      // certificate, and the default CloudFront certificate pins its own
      // policy. Setting it here would be a comforting no-op.
    });

    this.domainName = this.distribution.distributionDomainName;
  }

  /**
   * Requests WAF blocked, summed.
   *
   * `Region` is the literal string `Global` for a CLOUDFRONT-scoped ACL, not a
   * region id — and `WebACL` is the ACL's *name*, which is why this construct
   * names the Web ACL explicitly instead of letting CloudFormation generate
   * one. An auto-generated name is unknown at synthesis time, so the alarm
   * would be built against a dimension that never receives a datapoint: an
   * alarm permanently in INSUFFICIENT_DATA, which reads like "no attacks".
   */
  metricBlockedRequests(): cloudwatch.Metric {
    return new cloudwatch.Metric({
      namespace: 'AWS/WAFV2',
      metricName: 'BlockedRequests',
      dimensionsMap: {
        WebACL: this.webAclName,
        Rule: 'ALL',
        Region: 'Global',
      },
      statistic: 'Sum',
    });
  }
}

/**
 * A CLOUDFRONT-scoped Web ACL is a global resource that only exists in
 * us-east-1, so the whole stack has to live there.
 *
 * Checked at synthesis with a message naming the cause, because the
 * CloudFormation error for this is an opaque WAF validation failure several
 * minutes into a deploy. Skipped when the region is a token — an
 * environment-agnostic stack has no region to check.
 */
function requireUsEast1(scope: Construct): void {
  const { region } = Stack.of(scope);
  if (Token.isUnresolved(region)) {
    return;
  }
  if (region !== 'us-east-1') {
    throw new Error(
      `ReceiverEdge must be deployed in us-east-1, not ${region}: a ` +
        'CLOUDFRONT-scoped WAF Web ACL is a global resource and can only be ' +
        'created there. Deploy this stack in us-east-1, or split the Web ACL ' +
        'into its own us-east-1 stack and pass its ARN in.'
    );
  }
}
