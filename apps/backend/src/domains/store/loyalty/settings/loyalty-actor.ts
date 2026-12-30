import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';

/** Quién pide el cambio y desde qué tienda. */
export interface LoyaltyActor {
  user_id: number;
  store_id: number;
  organization_id: number;
  is_super_admin: boolean;
}

export function loyaltyActor(): LoyaltyActor {
  const context = RequestContextService.getContext();
  if (!context?.store_id || !context.organization_id || !context.user_id) {
    throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
  }
  return {
    user_id: context.user_id,
    store_id: context.store_id,
    organization_id: context.organization_id,
    is_super_admin: context.is_super_admin,
  };
}
