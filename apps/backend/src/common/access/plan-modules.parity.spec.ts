import { readFileSync } from 'fs';
import { join } from 'path';
import * as planModules from './plan-modules';
import {
  PLAN_FEATURE_SWITCH,
  PLAN_MODULE_FAMILIES,
  PLAN_SWITCH_KEYS,
  planLineForCode,
  planModuleFamily,
} from './plan-modules';

// Three byte-identical copies (no executable shared package between runtimes).
const REPO_ROOT = join(__dirname, '../../../../..');
const COPIES = [
  { name: 'shared-types', path: 'libs/shared-types/plan-modules.ts' },
  { name: 'backend', path: 'apps/backend/src/common/access/plan-modules.ts' },
  {
    name: 'frontend',
    path: 'apps/frontend/src/app/shared/constants/plan-modules.ts',
  },
];
const SWITCH_MIGRATION = join(
  REPO_ROOT,
  'apps/backend/prisma/migrations/20270117090000_plan_feature_switches/migration.sql',
);

describe('plan-modules — parity with the copies', () => {
  it('the three copies are byte-identical', () => {
    const [canonical, ...rest] = COPIES.map((c) =>
      readFileSync(join(REPO_ROOT, c.path)),
    );
    rest.forEach((buf, i) => {
      expect({ copy: COPIES[i + 1].name, equal: buf.equals(canonical) }).toEqual(
        { copy: COPIES[i + 1].name, equal: true },
      );
    });
  });
});

describe('plan-modules — QUI-1092: no module matrix, only switches', () => {
  it('the module matrix and the API route map are gone', () => {
    const exported = Object.keys(planModules);
    for (const retired of [
      'PLAN_MATRIX',
      'planBlockedModules',
      'requiredPlanCodes',
      'PLAN_MODULE_API_ROUTES',
      'PLAN_GATE_EXEMPT_API_PREFIXES',
      'planModuleForApiPath',
      'mappedPlanModuleForApiPath',
      'isPlanExemptKey',
    ]) {
      expect(exported).not.toContain(retired);
    }
  });

  it('switch names are the contract consumed by the frontend (QUI-1094)', () => {
    expect(PLAN_SWITCH_KEYS).toEqual([
      'electronic_emission_enabled',
      'ai_workflow_nodes_enabled',
      'vexi_editor_enabled',
    ]);
    expect(PLAN_FEATURE_SWITCH).toEqual({
      ai_workflow_nodes: 'ai_workflow_nodes_enabled',
      vexi_editor: 'vexi_editor_enabled',
    });
  });

  it('every feature has paywall copy', () => {
    expect(planModuleFamily('ai_workflow_nodes')?.name).toBe('Nodos de IA en flujos');
    expect(planModuleFamily('vexi_editor')?.name).toBe('Vexi en los editores de diseño');
    expect(planModuleFamily('invoicing')?.name).toBe('Facturación electrónica');
    expect(planModuleFamily('payroll')?.name).toBe('Nómina');
    const ids = PLAN_MODULE_FAMILIES.map((family) => family.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('the switch migration is additive, idempotent and documents each default', () => {
    const sql = readFileSync(SWITCH_MIGRATION, 'utf8');
    expect(sql).toMatch(/-- DATA IMPACT:/);
    expect(sql).toMatch(
      /ADD COLUMN "ai_workflow_nodes_enabled" BOOLEAN NOT NULL DEFAULT FALSE/,
    );
    expect(sql).toMatch(
      /ADD COLUMN IF NOT EXISTS "vexi_editor_enabled" BOOLEAN NOT NULL DEFAULT TRUE/,
    );
    // The backfill runs only when the column is new (never overwrites an admin edit).
    expect(sql).toMatch(/IF NOT EXISTS \(\s*SELECT 1\s+FROM information_schema\.columns/);
    expect(sql).toMatch(/SET "ai_workflow_nodes_enabled" = TRUE\s+WHERE "plan_group_code" = 'ia-business'\s+OR "code" LIKE 'ia-business%'/);
    const statements = sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');
    expect(statements).not.toMatch(/\b(DROP|TRUNCATE|DELETE|CASCADE)\b/i);
    expect(statements).not.toMatch(/plan_module_rules/);
  });

  it('plan line by code prefix, case-insensitive; promotional codes are outside', () => {
    expect(planLineForCode('EMPRESARIAL-PRO-annual')?.id).toBe('empresarial');
    expect(planLineForCode('ia-business-quarterly')?.id).toBe('ia_business');
    expect(planLineForCode('acceso-exclusivo-annual')).toBeNull();
    expect(planLineForCode(undefined)).toBeNull();
  });
});
