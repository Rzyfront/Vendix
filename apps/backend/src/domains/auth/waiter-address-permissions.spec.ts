import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { VendixHttpException } from 'src/common/errors';
import { seedPermissionsAndRoles } from '../../../prisma/seeds/permissions-roles.seed';
import { fakeSeedClient } from '../../testing/fake-seed-client';
import { PermissionsGuard } from './guards/permissions.guard';

// El controlador se importa solo para leer los `@Permissions` REALES de sus
// handlers; sus servicios no hacen falta (y arrastrarían Prisma).
jest.mock('../store/addresses/addresses.service', () => ({
  AddressesService: class {},
}));
jest.mock('../store/addresses/dian-municipalities.service', () => ({
  DianMunicipalitiesService: class {},
}));
jest.mock('@common/responses/response.service', () => ({
  ResponseService: class {},
}));

import { AddressesController } from '../store/addresses/addresses.controller';

/**
 * Hotfix meseros-direcciones.
 *
 * Como mesero (rol `waiter`) en el POS de la tienda, quiero guardar una
 * preventa con domicilio y que la dirección quede en la ficha del cliente,
 * para no volver a escribirla en el próximo pedido. Antes el «Guardar» creaba
 * la orden pero `POST /store/addresses` respondía 403 y salía «No se pudo
 * guardar la dirección».
 */
const GRANTED = [
  'store:addresses:read',
  'store:addresses:create',
  'store:addresses:update',
] as const;
const MIGRATION = resolve(
  __dirname,
  '../../../prisma/migrations/20270422090000_waiter_address_permissions/migration.sql',
);

describe('rol waiter — direcciones del cliente desde el POS', () => {
  let fake: ReturnType<typeof fakeSeedClient>;
  let waiter: string[];

  beforeAll(async () => {
    fake = fakeSeedClient();
    await seedPermissionsAndRoles(fake.client as never);
    waiter = fake.permissionNamesOf('waiter');
  });

  it.each(GRANTED)('el seed da %s al waiter', (permission) => {
    expect(waiter).toContain(permission);
  });

  it('el waiter NO recibe store:addresses:delete', () => {
    expect(waiter).not.toContain('store:addresses:delete');
  });

  it('el seed vuelto a correr no revoca los permisos nuevos (re-run idempotente)', async () => {
    await seedPermissionsAndRoles(fake.client as never);
    const again = fake.permissionNamesOf('waiter');
    for (const permission of GRANTED) expect(again).toContain(permission);
    expect(again.slice().sort()).toEqual(waiter.slice().sort());
  });

  it('el resto de roles base conserva su decisión previa', () => {
    // cajero ya tenía el mismo trío; cocina sigue sin direcciones
    for (const permission of GRANTED) {
      expect(fake.permissionNamesOf('cashier')).toContain(permission);
      expect(fake.permissionNamesOf('kitchen')).not.toContain(permission);
    }
  });

  it('la migración concede lo mismo que el seed, solo a roles de sistema, solo con INSERT y es idempotente', () => {
    const raw = readFileSync(MIGRATION, 'utf8');
    expect(raw).toMatch(/^-- DATA IMPACT:/m);
    const sql = raw.replace(/--[^\n]*/g, '');
    const pairs = [...sql.matchAll(/\('(\w+)', '(store:addresses:\w+)'\)/g)].map(
      ([, role, permission]) => `${role}|${permission}`,
    );
    expect(pairs.sort()).toEqual(GRANTED.map((p) => `waiter|${p}`).sort());
    expect(sql).toContain('r."organization_id" IS NULL');
    expect(sql).toContain("SET LOCAL lock_timeout = '5s'");
    expect(sql).toMatch(
      /ON CONFLICT \("role_id", "permission_id"\) DO NOTHING;/,
    );
    expect(sql.match(/\bINSERT INTO\b/g)).toHaveLength(1);
    expect(sql).not.toMatch(/\b(DELETE|UPDATE|TRUNCATE|DROP|ALTER|CASCADE)\b/);
  });

  describe('guard real con los permisos sembrados del waiter', () => {
    const reflector = new Reflector();
    const guard = new PermissionsGuard(reflector);

    const attempt = (handlerName: keyof AddressesController, method: string) => {
      const user = {
        roles: ['waiter'],
        // Coinciden solo por nombre: el path no es el de la ruta.
        permissions: waiter.map((name) => ({
          name,
          path: '/api/unrelated',
          method: 'GET',
          status: 'active',
        })),
      };
      const context = {
        getHandler: () => AddressesController.prototype[handlerName],
        getClass: () => AddressesController,
        switchToHttp: () => ({
          getRequest: () => ({
            user,
            method,
            route: { path: '/api/store/addresses' },
            url: '/api/store/addresses',
          }),
        }),
      } as unknown as ExecutionContext;
      return guard.canActivate(context);
    };

    it('guardar la dirección nueva del cliente (POST /store/addresses) no da 403', () => {
      expect(attempt('create', 'POST')).toBe(true);
    });

    it('editar la dirección guardada (PATCH /store/addresses/:id) no da 403', () => {
      expect(attempt('update', 'PATCH')).toBe(true);
    });

    it('listar las direcciones del cliente (GET /store/addresses) no da 403', () => {
      expect(attempt('findAll', 'GET')).toBe(true);
    });

    it('borrar direcciones (DELETE /store/addresses/:id) sigue rechazado', () => {
      expect(() => attempt('remove', 'DELETE')).toThrow(VendixHttpException);
    });
  });
});
