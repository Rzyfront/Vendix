import { readFileSync } from 'fs';
import { ParseIntPipe } from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { join } from 'path';
import { ExogenousController } from './exogenous.controller';
import {
  hasPermissionsGuard,
  routeHandlerPermissions,
} from '../../../testing/controller-permissions';

/**
 * FQ1 · TQ1.3 (I-11): los `@Permissions` de exógena no se evaluaban (faltaba `PermissionsGuard`).
 * Reflexión: cada handler lleva `PermissionsGuard` y su `@Permissions` con un
 * nombre que existe en el seed (`permissions-roles.seed.ts`).
 */
const SEED = readFileSync(
  join(__dirname, '../../../../prisma/seeds/permissions-roles.seed.ts'),
  'utf8',
);

const EXPECTED: Record<string, string[]> = {
  'GET reports': ['exogenous:read'],
  'POST reports/generate': ['exogenous:write'],
  'GET reports/:id': ['exogenous:read'],
  'GET reports/:id/lines': ['exogenous:read'],
  'GET reports/:id/download': ['exogenous:read'],
  'POST reports/:id/submit': ['exogenous:write'],
  'GET auxiliary/:year/download': ['exogenous:read'],
  'GET validate/:year': ['exogenous:read'],
  'GET stats/:year': ['exogenous:read'],
};

describe('ExogenousController — guardas y permisos (TQ1.3 (I-11))', () => {
  const routes = routeHandlerPermissions(ExogenousController);

  it('la clase lleva PermissionsGuard', () => {
    expect(hasPermissionsGuard(ExogenousController)).toBe(true);
  });

  it('cada handler HTTP declara exactamente el permiso esperado', () => {
    const actual = Object.fromEntries(routes.map((r) => [r.route, r.permissions]));
    expect(actual).toEqual(EXPECTED);
  });

  it('ningún handler queda con @Permissions vacío', () => {
    expect(routes.filter((r) => r.permissions.length === 0)).toEqual([]);
  });

  it('todos los permisos existen en el seed', () => {
    const names = [...new Set(routes.flatMap((r) => r.permissions))];
    expect(names.filter((n) => !SEED.includes(`name: '${n}'`))).toEqual([]);
  });

  it('los :id de exógena pasan por ParseIntPipe', () => {
    const with_id = routes.filter((r) => r.route.includes(':id'));
    expect(with_id.map((r) => r.handler).sort()).toEqual(
      ['downloadReport', 'findOne', 'getReportLines', 'markAsSubmitted'],
    );
    for (const { handler } of with_id) {
      const args = Object.values(
        Reflect.getMetadata(ROUTE_ARGS_METADATA, ExogenousController, handler) ?? {},
      ) as Array<{ data?: string; pipes?: unknown[] }>;
      const id_arg = args.find((a) => a.data === 'id');
      expect({ handler, pipes: id_arg?.pipes }).toEqual({ handler, pipes: [ParseIntPipe] });
    }
  });
});
