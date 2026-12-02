import { Stack, StackProps } from 'aws-cdk-lib';
import { Construct } from 'constructs';

import {
  WebhookPipeline,
  WebhookPipelineProps,
} from '../constructs/webhook-pipeline';

export interface WebhookPipelineStackProps
  extends StackProps,
    WebhookPipelineProps {}

/**
 * One stack holding the whole pipeline.
 *
 * Thin on purpose: everything interesting is in {@link WebhookPipeline}, so a
 * second deployment — a non-production instance for the Heartland probe in
 * #12, say — is a second stack and not a second copy of the wiring.
 */
export class WebhookPipelineStack extends Stack {
  readonly pipeline: WebhookPipeline;

  constructor(
    scope: Construct,
    id: string,
    props: WebhookPipelineStackProps
  ) {
    super(scope, id, props);
    this.pipeline = new WebhookPipeline(this, 'Pipeline', props);
  }
}
