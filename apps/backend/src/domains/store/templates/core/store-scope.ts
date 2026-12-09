import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';

export interface TemplatesStoreScope {
  storeId: number;
  organizationId: number;
  userId: number | null;
}

/** Store and organization of the request; templates are always per store. */
export function requireTemplatesStoreScope(): TemplatesStoreScope {
  const context = RequestContextService.getContext();
  if (!context?.store_id || !context?.organization_id) {
    throw new VendixHttpException(ErrorCodes.ROLE_SCOPE_003);
  }
  return {
    storeId: context.store_id,
    organizationId: context.organization_id,
    userId: context.user_id ?? null,
  };
}
