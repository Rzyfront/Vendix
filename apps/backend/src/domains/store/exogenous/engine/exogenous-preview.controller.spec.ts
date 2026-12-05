import { readFileSync } from 'fs';
import { join } from 'path';
import { ParseIntPipe } from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { ExogenousPreviewController } from './exogenous-preview.controller';
import { OrgExogenousPreviewController } from '../../../organization/exogenous/org-exogenous-preview.controller';
import {
  hasPermissionsGuard,
  routeHandlerPermissions,
} from '../../../../testing/controller-permissions';

/**
 * FF2 · TF2.3 (RF2.3, RF3.1 · A3 · DT-85): la vista previa exige su permiso
 * propio, sembrado por seed, y solo tiene rutas de lectura.
 */
const SEED = readFileSync(
  join(__dirname, '../../../../../prisma/seeds/permissions-roles.seed.ts'),
  'utf8',
);

describe.each([
  ['tienda', ExogenousPreviewController, 'store:'],
  ['organización', OrgExogenousPreviewController, 'organization:'],
])('Vista previa de exógena desde la %s — guardas y permisos', (_label, controller, prefix) => {
  const routes = routeHandlerPermissions(controller);

  it('la clase lleva PermissionsGuard', () => {
    expect(hasPermissionsGuard(controller)).toBe(true);
  });

  it('solo rutas GET, todas con el permiso de vista previa', () => {
    expect(Object.fromEntries(routes.map((r) => [r.route, r.permissions]))).toEqual({
      'GET :year/:format_code': [`${prefix}exogenous:preview`],
      'GET :year/:format_code/cell': [`${prefix}exogenous:preview`],
      'GET :year/:format_code/export': [`${prefix}exogenous:preview`],
    });
  });

  it('el permiso existe en el seed', () => {
    expect(SEED).toContain(`name: '${prefix}exogenous:preview'`);
  });

  it('el año pasa por ParseIntPipe', () => {
    for (const { handler } of routes) {
      const args = Object.values(
        Reflect.getMetadata(ROUTE_ARGS_METADATA, controller, handler) ?? {},
      ) as Array<{ data?: string; pipes?: unknown[] }>;
      expect(args.find((a) => a.data === 'year')?.pipes).toEqual([ParseIntPipe]);
    }
  });
});
