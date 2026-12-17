import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { VendixHttpException, ErrorCodes } from '../../common/errors';

/** Admin panels that use the general support routes. */
const SUPPORT_APP_TYPES: readonly string[] = [
  'STORE_ADMIN',
  'ORG_ADMIN',
  'VENDIX_ADMIN',
  'API_PARTNER_ADMIN',
];

/** Admin panel session, or a Vendix super admin from any app. */
@Injectable()
export class SupportSessionGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const { user } = context.switchToHttp().getRequest();
    if (
      user?.roles?.includes('super_admin') ||
      SUPPORT_APP_TYPES.includes(user?.app_type)
    ) {
      return true;
    }
    throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
  }
}
