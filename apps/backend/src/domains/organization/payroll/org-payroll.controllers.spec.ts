import { readFileSync } from 'fs';
import { join } from 'path';
import {
  hasPermissionsGuard,
  routeHandlerPermissions,
} from '../../../testing/controller-permissions';
import { OrgPayrollEmployeesController } from './org-payroll-employees.controller';
import { OrgPayrollRunsController } from './org-payroll-runs.controller';
import { OrgPayrollNoveltiesController } from './org-payroll-novelties.controller';
import { OrgPayrollSettlementsController } from './org-payroll-settlements.controller';

/**
 * F7b · T7.1b (F7-R5, F7-R16 · A1 / DT-85): every permission used by the
 * organization payroll controllers exists in the seed, each handler declares
 * exactly the permission that mimics its store twin, and the owner/admin roles
 * inherit them (their filters are generic, not an enumeration).
 */
const SEED = readFileSync(
  join(__dirname, '../../../../prisma/seeds/permissions-roles.seed.ts'),
  'utf8',
);

const E = 'organization:payroll:employees';
const R = 'organization:payroll:runs';
const N = 'organization:payroll:novelties';
const S = 'organization:payroll:settlements';

const CONTROLLERS = [
  {
    controller: OrgPayrollEmployeesController,
    expected: {
      'GET /': [`${E}:read`],
      'GET :id': [`${E}:read`],
      'POST /': [`${E}:create`],
      'PATCH :id': [`${E}:update`],
      'PATCH :id/terminate': [`${E}:update`],
    },
  },
  {
    controller: OrgPayrollRunsController,
    expected: {
      'GET /': [`${R}:read`],
      'GET :id': [`${R}:read`],
      'GET :id/store-breakdown': [`${R}:read`],
      'GET :id/dian-status': [`${R}:read`],
      'POST /': [`${R}:create`],
      'DELETE :id': [`${R}:manage`],
      'POST :id/calculate': [`${R}:manage`],
      'POST :id/approve': [`${R}:manage`],
      'POST :id/revert-approval': [`${R}:manage`],
      'POST :id/mark-paid': [`${R}:manage`],
      'POST :id/cancel': [`${R}:manage`],
      'POST :id/send': [`${R}:manage`],
      'GET withholdings-pending': [`${R}:read`],
      'POST :id/regularize-withholdings': [`${R}:manage`],
    },
  },
  {
    controller: OrgPayrollNoveltiesController,
    expected: {
      'GET /': [`${N}:read`],
      'GET :id': [`${N}:read`],
      'POST /': [`${N}:create`],
      'PATCH :id': [`${N}:update`],
      'DELETE :id': [`${N}:delete`],
    },
  },
  {
    controller: OrgPayrollSettlementsController,
    expected: {
      'GET /': [`${S}:read`],
      'GET :id': [`${S}:read`],
      'POST /': [`${S}:create`],
      'POST :id/recalculate': [`${S}:manage`],
      'PATCH :id/approve': [`${S}:manage`],
      'PATCH :id/pay': [`${S}:manage`],
      'PATCH :id/cancel': [`${S}:manage`],
    },
  },
];

const NEW_PERMISSIONS = [
  `${E}:read`,
  `${E}:create`,
  `${E}:update`,
  `${R}:read`,
  `${R}:create`,
  `${R}:manage`,
  `${N}:read`,
  `${N}:create`,
  `${N}:update`,
  `${N}:delete`,
  `${S}:read`,
  `${S}:create`,
  `${S}:manage`,
];

describe('organization payroll controllers — guards and permissions (F7-R5, F7-R16)', () => {
  describe.each(CONTROLLERS)('$controller.name', ({ controller, expected }) => {
    const routes = routeHandlerPermissions(controller);

    it('carries PermissionsGuard', () => {
      expect(hasPermissionsGuard(controller)).toBe(true);
    });

    it('every handler declares exactly the expected permission', () => {
      const actual = Object.fromEntries(routes.map((r) => [r.route, r.permissions]));
      expect(actual).toEqual(expected);
    });

    it('every permission used exists in the seed', () => {
      const names = [...new Set(routes.flatMap((r) => r.permissions))];
      expect(names.filter((n) => !SEED.includes(`name: '${n}'`))).toEqual([]);
    });
  });

  it('the seed declares each new permission once and keeps the existing organization payroll ones', () => {
    for (const name of NEW_PERMISSIONS) {
      expect(SEED.split(`name: '${name}'`).length - 1).toBe(1);
    }
    for (const kept of [
      'organization:payroll:read',
      'organization:payroll:reports:read',
      'organization:payroll:settings:read',
      'organization:payroll:settings:write',
    ]) {
      expect(SEED).toContain(`name: '${kept}'`);
    }
  });

  it('the new permissions are not platform ones, so owner and admin (generic filters) inherit them', () => {
    expect(NEW_PERMISSIONS.filter((n) => n.startsWith('superadmin:') || n.startsWith('platform:'))).toEqual([]);
    const owner = SEED.slice(SEED.indexOf('const ownerPermissions = allPermissions.filter('));
    const owner_filter = owner.slice(0, owner.indexOf(');'));
    expect(owner_filter).toContain("!p.name.startsWith('superadmin:')");
    expect(owner_filter).toContain('!isPlatformPermission(p.name)');
    expect(owner_filter).not.toContain('organization:payroll');
  });
});
