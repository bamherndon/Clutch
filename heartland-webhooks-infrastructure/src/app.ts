import { App, Annotations, Duration } from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';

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
 * Neither Lambda bundle exists yet: the receiver's entry point is #30 and the
 * dispatcher is #17. Their asset paths are therefore context values, and
 * synthesizing without them requires `-c allowPlaceholderCode=true` so that
 * `cdk synth` works today while `cdk deploy` refuses to put a stub in front of
 * Heartland by accident.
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

  new WebhookPipelineStack(app, stackName(app), {
    env: {
      account: process.env.CDK_DEFAULT_ACCOUNT,
      // Pinned rather than inherited: the Web ACL is CLOUDFRONT-scoped and
      // only exists in us-east-1 (see ReceiverEdge).
      region: process.env.CDK_DEFAULT_REGION ?? DEFAULT_REGION,
    },
    description:
      'Clutch Heartland webhook pipeline: receiver, work queue, two DLQs, ' +
      'dispatcher, and the CloudFront/WAF edge',
    tenantIds,
    events,
    receiver: lambdaSource(app, 'receiver', {
      defaultHandler: 'receiver.handler',
      timeout: Duration.seconds(10),
    }),
    dispatcher: lambdaSource(app, 'dispatcher', {
      defaultHandler: 'dispatcher.handler',
      timeout: Duration.minutes(2),
    }),
  });

  return app;
}

function stackName(app: App): string {
  return (app.node.tryGetContext('stackName') as string) ?? 'ClutchWebhooks';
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
