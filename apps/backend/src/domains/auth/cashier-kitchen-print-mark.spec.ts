import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { VendixHttpException } from 'src/common/errors';
import { seedPermissionsAndRoles } from '../../../prisma/seeds/permissions-roles.seed';
import { fakeSeedClient } from '../../testing/fake-seed-client';
import { PermissionsGuard } from './guards/permissions.guard';

// El controlador se importa solo para leer los `@Permissions` REALES de sus
// handlers; sus servicios no hacen falta (y arrastrarían Prisma).
jest.mock('../store/kitchen-fire/kitchen-fire.service', () => ({
  KitchenFireService: class {},
}));
jest.mock('../store/notifications/notifications-sse.service', () => ({
  NotificationsSseService: class {},
}));

import { KitchenFireController } from '../store/kitchen-fire/kitchen-fire.controller';

/**
 * QUI-1358 — como cajero de un restaurante con cocina híbrida, quiero imprimir
 * la comanda desde el resumen de la venta y que quede registrada, para que
 * cocina reciba la hoja de corrección si después se cancelan unidades.
 */
describe('rol cashier — marca de comanda impresa (print-mark)', () => {
  const guard = new PermissionsGuard(new Reflector());
  let fake: ReturnType<typeof fakeSeedClient>;

  beforeAll(async () => {
    fake = fakeSeedClient();
    await seedPermissionsAndRoles(fake.client as never);
  });

  const attempt = (role: string, handler: keyof KitchenFireController) => {
    const user = {
      roles: [role],
      // Coinciden solo por nombre: el path no es el de la ruta.
      permissions: fake.permissionNamesOf(role).map((name) => ({
        name,
        path: '/api/unrelated',
        method: 'GET',
        status: 'active',
      })),
    };
    const url = '/api/store/kitchen-fire';
    return guard.canActivate({
      getHandler: () => KitchenFireController.prototype[handler],
      getClass: () => KitchenFireController,
      switchToHttp: () => ({
        getRequest: () => ({ user, method: 'POST', route: { path: url }, url }),
      }),
    } as unknown as ExecutionContext);
  };

  it('el cajero registra la comanda que imprimió sin 403', () => {
    expect(attempt('cashier', 'markTicketPrinted')).toBe(true);
  });

  it.each(['claimTicketPrint', 'startTicket', 'cancelTicket'] as const)(
    'el cajero sigue sin poder operar cocina (%s)',
    (handler) => {
      expect(() => attempt('cashier', handler)).toThrow(VendixHttpException);
    },
  );
});
