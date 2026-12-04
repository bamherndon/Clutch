import { App, Annotations, Duration } from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';

import {
  CLUTCH_ENVIRONMENTS,
  ClutchEnvironment,
  environmentLogicalId,
} from './clutch-environment';
import { LambdaSource } from './constructs/webhook-pipeline';
import { WebhookPipelineStack } from './stacks/webhook-pipeline-stack';
import { WebhookEvent, WEBHOOK_EVENTS } from './webhook-url';

/**
 * The CDK app.
 *
 * It lives in `src/` rather than the conventional `bin/` so that one
 * `tsconfig.json` with `rootDir: src` typechecks everything the package
 * ships — including the entry point, which is the file most likely to break a
 * deploy and least likely to be covered by a test.
 *
 * [#45](https://github.com/bamherndon/Clutch/issues/45) made this build *two*
 * stacks, `live` and `shadow`, both in the account `CDK_DEFAULT_ACCOUNT`
 * resolves to today — see
 * `design/adr/0001-two-environments-one-account.md` in this package for why
 * that is one stack per environment rather than one stack with two of
 * everything, and for the account-resolution seam that keeps moving `shadow`
 * to its own account a configuration change.
 *
 * Neither Lambda bundle exists yet: the receiver's entry point is #30 and the
 * dispatcher is #17. Their asset paths are therefore context values, and
 * synthesizing without them requires `-c allowPlaceholderCode=true` so that
 * `cdk synth` works today while `cdk deploy` refuses to put a stub in front of
 * Heartland by accident. Both stacks share one bundle — #45 is explicit that
 * the two environments must not differ in handler code, only in isolation.
 */

const DEFAULT_REGION = 'us-east-1';

/**
 * @param context overrides for `cdk.json`/`-c` context, so a test can drive
 * the entry point the way the CLI does without going through argv.
 */
export function createApp(context?: Record<string, unknown>): App {
  const app = new App(context ? { context } : undefined);

  const tenantIds = listContext(app, 'tenantIds') ?? ['bamherndon'];
  const events = (listContext(app, 'events') as WebhookEvent[] | undefined) ??
    WEBHOOK_EVENTS;

  const stackNames = CLUTCH_ENVIRONMENTS.map((environment) =>
    stackNameFor(app, environment)
  );
  assertDistinctStackNames(CLUTCH_ENVIRONMENTS, stackNames);

  CLUTCH_ENVIRONMENTS.forEach((environment, index) => {
    new WebhookPipelineStack(app, stackNames[index], {
      env: {
        // Resolved per environment, with both falling back to the same
        // ambient account today. Moving `shadow` is then `-c
        // shadowAccountId=<id>` — a context value, not a code change.
        account: accountFor(app, environment) ?? process.env.CDK_DEFAULT_ACCOUNT,
        // Pinned rather than inherited: the Web ACL is CLOUDFRONT-scoped and
        // only exists in us-east-1 (see ReceiverEdge). Same region for both
        // environments — nothing in #45 asks for that to vary.
        region: process.env.CDK_DEFAULT_REGION ?? DEFAULT_REGION,
      },
      description:
        `Clutch Heartland webhook pipeline (${environment}): receiver, ` +
        'work queue, two DLQs, dispatcher, and the CloudFront/WAF edge',
      environment,
      tenantIds,
      events,
      // Built fresh per stack, not shared: a `lambda.Code` asset can only be
      // bound to one stack, so `lambdaSource` is called once per environment
      // even though both resolve the same context values and read the same
      // files on disk. #45 is explicit that live and shadow run identical
      // handler code — this is "identical", not "shared the same object".
      receiver: lambdaSource(app, 'receiver', {
        defaultHandler: 'receiver.handler',
        timeout: Duration.seconds(10),
      }),
      dispatcher: lambdaSource(app, 'dispatcher', {
        defaultHandler: 'dispatcher.handler',
        timeout: Duration.minutes(2),
      }),
    });
  });

  return app;
}

/**
 * The stack id/name for one environment: `ClutchWebhooksLive`,
 * `ClutchWebhooksShadow`, or a `-c liveStackName=…` / `-c shadowStackName=…`
 * override.
 */
function stackNameFor(app: App, environment: ClutchEnvironment): string {
  const override = app.node.tryGetContext(`${environment}StackName`) as
    | string
    | undefined;
  return override ?? `ClutchWebhooks${environmentLogicalId(environment)}`;
}

/**
 * Refuse to synthesize if two environments would deploy under the same stack
 * name.
 *
 * `CLUTCH_ENVIRONMENTS` is always `['live', 'shadow']`, so this cannot fire
 * through the defaults — it exists for the override path. In one account the
 * two stacks share a CloudFormation namespace
 * ([#45](https://github.com/bamherndon/Clutch/issues/45)), so two `-c
 * …StackName` overrides colliding is a deploy-time conflict waiting to
 * happen; this turns it into an immediate, loud synth-time failure instead.
 */
function assertDistinctStackNames(
  environments: readonly ClutchEnvironment[],
  names: readonly string[]
): void {
  const owners = new Map<string, ClutchEnvironment>();
  environments.forEach((environment, index) => {
    const name = names[index];
    const owner = owners.get(name);
    if (owner) {
      throw new Error(
        `${owner} and ${environment} would both deploy as stack ` +
          `${JSON.stringify(name)}. In one account the two stacks share a ` +
          'CloudFormation namespace, so this app refuses to produce a name ' +
          'collision. Pass distinct -c liveStackName/-c shadowStackName ' +
          'overrides.'
      );
    }
    owners.set(name, environment);
  });
}

/**
 * The AWS account one environment deploys to, from context — not from
 * `CDK_DEFAULT_ACCOUNT` directly, so each environment has its own seam to
 * override.
 *
 * Both environments fall back to the same ambient account today
 * (`createApp`'s caller does `accountFor(app, environment) ??
 * process.env.CDK_DEFAULT_ACCOUNT`), which is the one-account decision #45
 * made. Moving `shadow` to its own account later is `-c
 * shadowAccountId=<id>`, nothing else — see
 * `design/adr/0001-two-environments-one-account.md`.
 */
function accountFor(
  app: App,
  environment: ClutchEnvironment
): string | undefined {
  return app.node.tryGetContext(`${environment}AccountId`) as
    | string
    | undefined;
}

function listContext(app: App, key: string): string[] | undefined {
  const value = app.node.tryGetContext(key);
  if (value === undefined || value === null) {
    return undefined;
  }
  if (Array.isArray(value)) {
    return value as string[];
  }
  return String(value)
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/**
 * Resolve a Lambda bundle from context, or refuse.
 *
 * `-c receiverAssetPath=../some/dist` is the real path. Without it, a
 * placeholder is allowed only when explicitly asked for, and it is code that
 * throws: a receiver that answers 500 is visible immediately, while one that
 * answers 200 and drops the event is exactly the failure this whole
 * architecture exists to end.
 *
 * Resolved once and shared by both environments' stacks: #45 is explicit that
 * `live` and `shadow` run the same handler code, so there is exactly one
 * bundle to resolve, not one per environment.
 */
function lambdaSource(
  app: App,
  role: 'receiver' | 'dispatcher',
  defaults: { defaultHandler: string; timeout: Duration }
): LambdaSource {
  const assetPath = app.node.tryGetContext(`${role}AssetPath`) as
    | string
    | undefined;

  if (assetPath) {
    return {
      code: lambda.Code.fromAsset(assetPath),
      handler:
        (app.node.tryGetContext(`${role}Handler`) as string | undefined) ??
        defaults.defaultHandler,
      timeout: defaults.timeout,
    };
  }

  // `-c key=true` on the command line arrives as the string "true"; the same
  // key in cdk.json arrives as a boolean. Accept both.
  const allowPlaceholder = app.node.tryGetContext('allowPlaceholderCode');
  if (allowPlaceholder !== true && allowPlaceholder !== 'true') {
    throw new Error(
      `No ${role} bundle: pass -c ${role}AssetPath=<dir> (and optionally ` +
        `-c ${role}Handler=<handler>). The ${role} Lambda is not written ` +
        'yet — #30 owns the receiver entry point and #17 the dispatcher. To ' +
        'synthesize the stack shape without real code, pass ' +
        '-c allowPlaceholderCode=true; it is refused by default so a deploy ' +
        'cannot put a stub in front of Heartland.'
    );
  }

  Annotations.of(app).addWarning(
    `Using placeholder code for the ${role} Lambda. This stack synthesizes ` +
      'but must not be deployed.'
  );

  return {
    code: lambda.Code.fromInline(
      'exports.handler = async () => {\n' +
        `  throw new Error('Clutch ${role}: placeholder code, not deployed');\n` +
        '};\n'
    ),
    handler: 'index.handler',
    timeout: defaults.timeout,
    description: `PLACEHOLDER — the real ${role} bundle was not supplied`,
  };
}

if (require.main === module) {
  createApp();
}
