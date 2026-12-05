import { CanActivate, Injectable } from '@nestjs/common';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';

/**
 * R2 / F9-R10: the consolidated view is seen only from the organization
 * panel (`organization/accounting/consolidation`). From a store it is never
 * computed nor shown: every `store/accounting/consolidation/*` route answers
 * 403, so a store never reads a sibling store's adjustments, intercompany
 * transactions, eliminations or export.
 */
@Injectable()
export class ConsolidationOrgOnlyGuard implements CanActivate {
  canActivate(): boolean {
    throw new VendixHttpException(ErrorCodes.CONSOLIDATION_ORG_ONLY);
  }
}
