import 'reflect-metadata';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { PaymentAssistantTestController } from './payment-assistant-test.controller';

describe('PaymentAssistantTestController (QUI-1197 F3 «Probar»)', () => {
  it('requires the validate permission behind the permissions guard', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, PaymentAssistantTestController)).toContain(PermissionsGuard);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, PaymentAssistantTestController.prototype.testResult)).toEqual([
      'store:payments:validate',
    ]);
  });
});
