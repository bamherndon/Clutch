import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { GetFunctionUrlConfigCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { findResourceByLogicalIdFragment } from './stack-outputs';

/**
 * Resolve a Lambda's physical function name from the stack, by the CDK
 * construct id it was given (`Receiver`, `Dispatcher` in
 * `WebhookPipeline` — see heartland-webhooks-infrastructure's
 * `src/constructs/webhook-pipeline.ts`).
 *
 * Neither function name is a `CfnOutput` today, so this walks the stack's
 * resources instead of its outputs. Still stack-derived, never hand-typed.
 */
export async function functionNameFor(
  stackName: string,
  constructId: 'Receiver' | 'Dispatcher',
  client: CloudFormationClient = new CloudFormationClient({})
): Promise<string> {
  const resource = await findResourceByLogicalIdFragment(
    stackName,
    'AWS::Lambda::Function',
    constructId,
    client
  );
  if (!resource.PhysicalResourceId) {
    throw new Error(
      `Resource ${resource.LogicalResourceId} in stack "${stackName}" has no ` +
        'physical id yet — is the stack still deploying?'
    );
  }
  return resource.PhysicalResourceId;
}

/** `/aws/lambda/<functionName>` — the one log group naming rule Lambda has. */
export function logGroupNameForFunction(functionName: string): string {
  return `/aws/lambda/${functionName}`;
}

/**
 * The receiver's raw Function URL — the one that must be unreachable when
 * CloudFront is in front of it (test 7). Not a `CfnOutput` either: the
 * registered `WebhookUrl*` outputs are deliberately the CloudFront URL, and
 * exposing the origin URL as an output would be a strange thing to invite
 * people to copy.
 */
export async function receiverFunctionUrl(
  stackName: string,
  cfnClient: CloudFormationClient = new CloudFormationClient({}),
  lambdaClient: LambdaClient = new LambdaClient({})
): Promise<string> {
  const functionName = await functionNameFor(stackName, 'Receiver', cfnClient);
  const response = await lambdaClient.send(
    new GetFunctionUrlConfigCommand({ FunctionName: functionName })
  );
  if (!response.FunctionUrl) {
    throw new Error(
      `Lambda ${functionName} has no Function URL configured. Is ` +
        '`edge.enabled` false, or is this not the receiver?'
    );
  }
  return response.FunctionUrl;
}
