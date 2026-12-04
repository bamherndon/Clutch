import { Stack, StackProps, Tags } from 'aws-cdk-lib';
import { Construct } from 'constructs';

import {
  WebhookPipeline,
  WebhookPipelineProps,
} from '../constructs/webhook-pipeline';

export interface WebhookPipelineStackProps
  extends StackProps,
    WebhookPipelineProps {}

/**
 * One stack holding one environment's whole pipeline.
 *
 * Thin on purpose: everything interesting is in {@link WebhookPipeline}, so a
 * second deployment — `shadow`, the non-production instance #45 introduces —
 * is a second stack and not a second copy of the wiring. `createApp`
 * instantiates this class once per environment (`live`, `shadow`);
 * `env.account` is resolved per environment too, so moving `shadow` into its own account
 * later is a context-value change here, not a restructuring of this class
 * (see `design/adr/0001-two-environments-one-account.md` in this package).
 *
 * Tagging every resource with its environment is cheap insurance beyond the
 * physical-name isolation `WebhookPipeline` already provides: a tag is
 * visible in the console on every resource in the stack without having to
 * read its name, and it is a condition key an IAM policy could key off later
 * if the account ever needs a belt-and-suspenders restriction alongside the
 * per-resource grants.
 */
export class WebhookPipelineStack extends Stack {
  readonly pipeline: WebhookPipeline;

  constructor(
    scope: Construct,
    id: string,
    props: WebhookPipelineStackProps
  ) {
    super(scope, id, props);
    Tags.of(this).add('clutch:environment', props.environment);
    this.pipeline = new WebhookPipeline(this, 'Pipeline', props);
  }
}
