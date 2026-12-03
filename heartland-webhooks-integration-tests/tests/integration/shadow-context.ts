import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { cloudFormationClient } from '../../src/aws-clients';
import { stackName } from '../../src/config';
import { resolveShadowOutputs } from '../../src/shadow/guard';
import { StackOutputs } from '../../src/shadow/stack-outputs';

/**
 * Every integration test file calls this in `beforeAll`, and nothing else
 * in the file touches AWS before it resolves. That ordering is the shadow
 * guard in practice: `resolveShadowOutputs` throws (failing every test in
 * the file) before a queue is purged, a message is sent, or a credential is
 * touched, if the resolved stack is not shadow — or does not exist, or
 * `CLUTCH_STACK_NAME` was never set at all.
 */
export interface ShadowContext {
  outputs: StackOutputs;
  stackName: string;
  cfn: CloudFormationClient;
}

export async function connectToShadow(): Promise<ShadowContext> {
  const name = stackName();
  const cfn = cloudFormationClient();
  const outputs = await resolveShadowOutputs(name, cfn);
  return { outputs, stackName: name, cfn };
}
