import 'reflect-metadata';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { PaymentNoticeSourcesController } from './payment-notice-sources.controller';

describe('PaymentNoticeSourcesController (QUI-1467)', () => {
  it.each([
    ['list', 'store:payments:view'],
    ['held', 'store:payments:view'],
    ['waiting', 'store:payments:view'],
    ['create', 'store:payments:validate'],
    ['update', 'store:payments:validate'],
    ['remove', 'store:payments:validate'],
    ['assign', 'store:payments:validate'],
    ['discardHeld', 'store:payments:validate'],
  ] as const)('%s requires %s', (method, permission) => {
    expect(Reflect.getMetadata(GUARDS_METADATA, PaymentNoticeSourcesController)).toContain(PermissionsGuard);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, PaymentNoticeSourcesController.prototype[method])).toEqual([permission]);
  });
});
