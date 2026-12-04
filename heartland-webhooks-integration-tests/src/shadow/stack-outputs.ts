import {
  CloudFormationClient,
  DescribeStacksCommand,
  ListStackResourcesCommand,
  StackResourceSummary,
} from '@aws-sdk/client-cloudformation';

/** A stack's `Outputs`, flattened to the one shape every caller wants. */
export type StackOutputs = Record<string, string>;

/** A stack's own CloudFormation tags, flattened the same way. */
export type StackTags = Record<string, string>;

export interface DescribedStack {
  outputs: StackOutputs;
  tags: StackTags;
}

/**
 * Read a deployed stack's outputs *and* its own CloudFormation tags, in one
 * `DescribeStacks` call.
 *
 * This is the one AWS call that matters most in this package: everything
 * else — which queue, which log group, whether we are even allowed to be
 * here — is derived from what this returns, never from a value a human typed
 * into an env var or a test file. The tags matter as much as the outputs:
 * `WebhookPipelineStack` applies `Tags.of(this).add('clutch:environment', …)`
 * (heartland-webhooks-infrastructure/src/stacks/webhook-pipeline-stack.ts),
 * which is a stack-level CloudFormation tag, not an output — #45/#51 never
 * added an `Environment` output, so the shadow guard reads this instead.
 */
export async function describeStack(
  name: string,
  client: CloudFormationClient = new CloudFormationClient({})
): Promise<DescribedStack> {
  const response = await client.send(
    new DescribeStacksCommand({ StackName: name })
  );

  const stacks = response.Stacks ?? [];
  if (stacks.length === 0) {
    throw new StackNotFoundError(name);
  }

  const outputs: StackOutputs = {};
  for (const output of stacks[0].Outputs ?? []) {
    if (output.OutputKey && output.OutputValue !== undefined) {
      outputs[output.OutputKey] = output.OutputValue;
    }
  }

  const tags: StackTags = {};
  for (const tag of stacks[0].Tags ?? []) {
    if (tag.Key && tag.Value !== undefined) {
      tags[tag.Key] = tag.Value;
    }
  }

  return { outputs, tags };
}

/**
 * Just the outputs, for the (common) case a caller does not also need tags.
 * Thin wrapper over {@link describeStack} — still one API call either way.
 */
export async function fetchStackOutputs(
  name: string,
  client: CloudFormationClient = new CloudFormationClient({})
): Promise<StackOutputs> {
  return (await describeStack(name, client)).outputs;
}

/**
 * Read an output, or fail with a message that names exactly what is missing
 * and what is there instead — the failure mode this whole package is built
 * to make legible rather than a raw AWS SDK error or, worse, a hang.
 */
export function requireOutput(
  outputs: StackOutputs,
  key: string,
  why: string
): string {
  const value = outputs[key];
  if (value === undefined) {
    const available = Object.keys(outputs).sort().join(', ') || '(none)';
    throw new MissingStackOutputError(
      `Stack output "${key}" is missing (${why}). Available outputs: ${available}. ` +
        'If this output genuinely does not exist yet, the infrastructure ' +
        'stack needs to add it — this package does not create outputs, only ' +
        'reads them.'
    );
  }
  return value;
}

/**
 * Find a resource's physical id by matching a fragment of its logical id —
 * the CDK construct id, before CloudFormation's hash suffix.
 *
 * Used for the things that have no `CfnOutput` today, like the dispatcher's
 * Lambda function name (needed to derive its CloudWatch log group). Still
 * "ask the stack", never a hardcoded ARN — it is just asking a different part
 * of the stack than `Outputs`.
 */
export async function findResourceByLogicalIdFragment(
  stackName: string,
  resourceType: string,
  logicalIdFragment: string,
  client: CloudFormationClient = new CloudFormationClient({})
): Promise<StackResourceSummary> {
  let nextToken: string | undefined;
  const matches: StackResourceSummary[] = [];

  do {
    const response = await client.send(
      new ListStackResourcesCommand({
        StackName: stackName,
        NextToken: nextToken,
      })
    );
    for (const resource of response.StackResourceSummaries ?? []) {
      if (
        resource.ResourceType === resourceType &&
        resource.LogicalResourceId?.includes(logicalIdFragment)
      ) {
        matches.push(resource);
      }
    }
    nextToken = response.NextToken;
  } while (nextToken);

  if (matches.length === 0) {
    throw new MissingStackOutputError(
      `No ${resourceType} resource with logical id containing ` +
        `"${logicalIdFragment}" found in stack "${stackName}". The construct ` +
        'this package expects to find may have been renamed, or the stack ' +
        'is not the one this suite thinks it is.'
    );
  }
  if (matches.length > 1) {
    throw new MissingStackOutputError(
      `${matches.length} ${resourceType} resources with logical id ` +
        `containing "${logicalIdFragment}" found in stack "${stackName}"; ` +
        'expected exactly one. Narrow the fragment.'
    );
  }
  return matches[0];
}

export class StackNotFoundError extends Error {
  constructor(name: string) {
    super(
      `No CloudFormation stack named "${name}" exists in this account/region. ` +
        'Either it has not been deployed, or CLUTCH_STACK_NAME / AWS_REGION ' +
        'point somewhere else. This is a hard failure, not a hang: there is ' +
        'nothing to poll for here.'
    );
    this.name = 'StackNotFoundError';
  }
}

export class MissingStackOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MissingStackOutputError';
  }
}
