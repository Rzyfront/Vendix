import { Reflector } from '@nestjs/core';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { ROLES_KEY } from '../../auth/decorators/roles.decorator';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { UserRole } from '../../auth/enums/user-role.enum';
import { VexEnabledGuard } from './guards/vex-enabled.guard';
import { VexController } from './vex.controller';

/**
 * FV0 · TV0.4 (R2 · RV0.3, DT-53) — «Solo dueño y administrador, como hoy.»
 *
 * Vex fiscal no abre Vex a ningún rol nuevo: el controlador sigue con
 * `@Roles(OWNER, ADMIN)` + `VexEnabledGuard`, ningún handler lo sobrescribe
 * con un `@Roles` propio, y un contador sin rol de dueño o administrador (aunque
 * tenga todos los permisos contables) o un vendedor reciben 403, igual que hoy.
 */
describe('VexController · acceso sin ampliar (TV0.4)', () => {
  const reflector = new Reflector();
  const guard = new RolesGuard(reflector);
  const handlerNames = Object.getOwnPropertyNames(VexController.prototype).filter(
    (name) =>
      name !== 'constructor' &&
      typeof (VexController.prototype as any)[name] === 'function',
  );

  function contextFor(handlerName: string, user: unknown) {
    return {
      getHandler: () => (VexController.prototype as any)[handlerName],
      getClass: () => VexController,
      switchToHttp: () => ({ getRequest: () => ({ user }) }),
    } as any;
  }

  const routedHandlers = handlerNames.filter((name) =>
    Reflect.getMetadata('path', (VexController.prototype as any)[name]) !== undefined,
  );

  it('el controlador exige exactamente dueño o administrador', () => {
    expect(Reflect.getMetadata(ROLES_KEY, VexController)).toEqual([
      UserRole.OWNER,
      UserRole.ADMIN,
    ]);
  });

  it('el controlador mantiene RolesGuard y VexEnabledGuard', () => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, VexController);
    expect(guards).toEqual(expect.arrayContaining([RolesGuard, VexEnabledGuard]));
  });

  it('ningún handler declara un @Roles propio (nada amplía el acceso)', () => {
    expect(routedHandlers.length).toBeGreaterThan(10);
    const widened = routedHandlers.filter(
      (name) =>
        Reflect.getMetadata(ROLES_KEY, (VexController.prototype as any)[name]) !==
        undefined,
    );
    expect(widened).toEqual([]);
  });

  it.each([
    ['dueño', [UserRole.OWNER]],
    ['administrador', [UserRole.ADMIN]],
  ])('%s entra a todos los endpoints de Vex', (_label, roles) => {
    for (const name of routedHandlers) {
      expect(guard.canActivate(contextFor(name, { roles }))).toBe(true);
    }
  });

  it.each([
    [
      'contador sin rol de dueño ni administrador (con permisos contables)',
      {
        roles: [UserRole.EMPLOYEE],
        permissions: [
          'store:accounting:entries:create',
          'store:accounting:entries:read',
          'store:invoicing:send',
        ],
      },
    ],
    ['vendedor', { roles: [UserRole.STAFF] }],
    ['gerente', { roles: [UserRole.MANAGER] }],
    ['sin roles', { roles: [] }],
  ])('%s → 403 en todos los endpoints de Vex, como hoy', (_label, user) => {
    for (const name of routedHandlers) {
      let status: number | undefined;
      try {
        guard.canActivate(contextFor(name, user));
      } catch (error: any) {
        status = error?.getStatus?.();
      }
      expect({ handler: name, status }).toEqual({ handler: name, status: 403 });
    }
  });
});
