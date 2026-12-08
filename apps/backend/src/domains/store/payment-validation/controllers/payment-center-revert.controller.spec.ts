import 'reflect-metadata';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';
import { ROLES_KEY } from '../../../auth/decorators/roles.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { RolesGuard } from '../../../auth/guards/roles.guard';
import { PaymentCenterRevertController } from './payment-center-revert.controller';
import { PaymentCenterLookupController } from './payment-center-lookup.controller';

/** QUI-1197 E7 — «Revertir validación» is for owners and admins with the validate permission only. */
describe('PaymentCenterRevertController guards (QUI-1197 E7)', () => {
  const handler = PaymentCenterRevertController.prototype.revert;

  it('requires the permissions guard at class level and the roles guard on the handler', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, PaymentCenterRevertController)).toContain(PermissionsGuard);
    expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toContain(RolesGuard);
  });

  it('requires store:payments:validate and the owner/admin roles', () => {
    expect(Reflect.getMetadata(PERMISSIONS_KEY, handler)).toEqual(['store:payments:validate']);
    expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual(['owner', 'admin', 'OWNER', 'ADMIN']);
  });

  it('bank accounts lookup only needs the view permission (E10)', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, PaymentCenterLookupController)).toContain(PermissionsGuard);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, PaymentCenterLookupController.prototype.bankAccounts)).toEqual([
      'store:payments:view',
    ]);
  });
});
