import { ExecutionContext, Type } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { TicketsController } from './tickets/tickets.controller';
import { CommentsController } from './comments/comments.controller';

/** QUI-1281 — sesiones que usan las rutas generales de soporte. */
describe.each([
  ['tickets', TicketsController],
  ['comentarios', CommentsController],
])('sesiones de soporte · %s (QUI-1281)', (_name, controller) => {
  /** Runs the guards the controller really declares. */
  const enter = (user: Record<string, unknown>): string => {
    const guards: Type<{ canActivate(c: ExecutionContext): boolean }>[] =
      Reflect.getMetadata(GUARDS_METADATA, controller) ?? [];
    const context = {
      switchToHttp: () => ({ getRequest: () => ({ user }) }),
    } as unknown as ExecutionContext;
    try {
      return guards.every((Guard) => new Guard().canActivate(context)) ? 'entra' : 'rechaza';
    } catch (error) {
      return String((error as { getStatus(): number }).getStatus());
    }
  };

  it.each(['STORE_ADMIN', 'ORG_ADMIN', 'VENDIX_ADMIN', 'API_PARTNER_ADMIN'])('%s entra', (app_type) => {
    expect(enter({ app_type, roles: ['manager'] })).toBe('entra');
  });

  it('el superadmin entra desde cualquier aplicación', () => {
    expect(enter({ app_type: 'VENDIX_LANDING', roles: ['super_admin'] })).toBe('entra');
  });

  it.each(['STORE_ECOMMERCE', 'STORE_DELIVERY', undefined])('%s responde 403', (app_type) => {
    expect(enter({ app_type, roles: ['customer'] })).toBe('403');
  });
});
