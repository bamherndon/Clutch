import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SQSClient } from '@aws-sdk/client-sqs';
import { region } from './config';

/**
 * One factory per AWS SDK client this package uses, all region-aware the
 * same way and all relying on the default credential provider chain —
 * nothing here accepts a hand-typed access key. See the README for what
 * "which credentials" means operationally (an AWS profile or assumed role
 * with access to the shadow stack's resources, nothing more).
 */

export function cloudFormationClient(): CloudFormationClient {
  return new CloudFormationClient({ region: region() });
}

export function cloudWatchLogsClient(): CloudWatchLogsClient {
  return new CloudWatchLogsClient({ region: region() });
}

export function lambdaClient(): LambdaClient {
  return new LambdaClient({ region: region() });
}

export function sqsClient(): SQSClient {
  return new SQSClient({ region: region() });
}

export function secretsManagerClient(): SecretsManagerClient {
  return new SecretsManagerClient({ region: region() });
}
