import { HeartlandApiClient, TenantContext } from 'heartland-webhooks-core';
import { RecordingLogger } from './recording-logger';

/**
 * A `TenantContext` for a package whose handlers never call Heartland back.
 * `heartland` is a stand-in object — the point of this package is reading
 * what the dispatcher already fetched, so no test should ever invoke it.
 */
export function makeContext(
  tenantId: string = 'bamherndon',
  logger: RecordingLogger = new RecordingLogger()
): TenantContext {
  return {
    tenantId,
    baseUrl: `https://${tenantId}.retail.heartland.us`,
    heartland: { marker: 'unused' } as unknown as HeartlandApiClient,
    logger,
  };
}
