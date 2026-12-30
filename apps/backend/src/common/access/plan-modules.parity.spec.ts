import { readFileSync } from 'fs';
import { join } from 'path';
import * as planModules from './plan-modules';
import {
  AI_WORKFLOWS_FEATURE_KEY,
  PLAN_FEATURE_SWITCH,
  PLAN_MODULE_FAMILIES,
  PLAN_SWITCH_KEYS,
  aiWorkflowNodesFromFeatureMatrix,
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
      'vex_editor_enabled',
      'auto_accounting_enabled',
      'auto_payment_validation_enabled',
    ]);
    expect(PLAN_FEATURE_SWITCH).toEqual({
      ai_workflow_nodes: 'ai_workflow_nodes_enabled',
      vex_editor: 'vex_editor_enabled',
      auto_accounting: 'auto_accounting_enabled',
      auto_payment_validation: 'auto_payment_validation_enabled',
    });
    expect(AI_WORKFLOWS_FEATURE_KEY).toBe('flujos-automatizados-impulsados-con-ia');
  });

  it('ai_workflow_nodes_enabled comes from the existing feature_matrix key', () => {
    const on = [{ key: AI_WORKFLOWS_FEATURE_KEY, label: 'Flujos Automatizados impulsados con IA', enabled: true }];
    const off = [{ ...on[0], enabled: false }];
    // Declared key wins, any plan, array or legacy object shape.
    expect(aiWorkflowNodesFromFeatureMatrix(on, 'emprendedor-pro-monthly')).toBe(true);
    expect(aiWorkflowNodesFromFeatureMatrix(off, 'ia-business')).toBe(false);
    expect(aiWorkflowNodesFromFeatureMatrix(off, 'trial-default')).toBe(false);
    expect(aiWorkflowNodesFromFeatureMatrix({ [AI_WORKFLOWS_FEATURE_KEY]: true }, 'x')).toBe(true);
    expect(aiWorkflowNodesFromFeatureMatrix({ [AI_WORKFLOWS_FEATURE_KEY]: { enabled: false } }, 'x')).toBe(false);
    // Absent key: commercial line → ticket default (on only in IA Business).
    expect(aiWorkflowNodesFromFeatureMatrix([], 'vendix-impulsa')).toBe(false);
    expect(aiWorkflowNodesFromFeatureMatrix([], 'empresarial-pro-annual')).toBe(false);
    expect(aiWorkflowNodesFromFeatureMatrix([], 'ia-business-quarterly')).toBe(true);
    // Absent key outside the lines (trial, exclusive, promo, legacy): never restricts.
    expect(aiWorkflowNodesFromFeatureMatrix({ pos: true }, 'trial-default')).toBeNull();
    expect(aiWorkflowNodesFromFeatureMatrix(null, 'acceso-exclusivo-annual')).toBeNull();
    expect(aiWorkflowNodesFromFeatureMatrix([], null)).toBeNull();
  });

  it('every feature has paywall copy', () => {
    expect(planModuleFamily('ai_workflow_nodes')?.name).toBe('Flujos automatizados impulsados con IA');
    expect(planModuleFamily('vex_editor')?.name).toBe('Vex en los editores de diseño');
    expect(planModuleFamily('vex_editor')?.value).not.toMatch(/vexi/i);
    // QUI-1094: «Vex en los editores de diseño» also governs Vex in the flow editor.
    expect(planModuleFamily('vex_editor')?.value).toContain('tus flujos');
    expect(planModuleFamily('auto_accounting')?.name).toBe('Contabilidad automática');
    expect(planModuleFamily('auto_payment_validation')?.name).toBe('Validación automática de pagos con IA');
    expect(planModuleFamily('invoicing')?.name).toBe('Facturación electrónica');
    expect(planModuleFamily('payroll')?.name).toBe('Nómina');
    const ids = PLAN_MODULE_FAMILIES.map((family) => family.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('the switch migration is additive, idempotent and documents each default', () => {
    const sql = readFileSync(SWITCH_MIGRATION, 'utf8');
    expect(sql).toMatch(/-- DATA IMPACT:/);
    expect(sql).toMatch(
      /ADD COLUMN IF NOT EXISTS "vex_editor_enabled" BOOLEAN NOT NULL DEFAULT TRUE/,
    );
    expect(sql).toMatch(
      /ADD COLUMN "auto_accounting_enabled" BOOLEAN NOT NULL DEFAULT FALSE/,
    );
    // The backfill runs only when the column is new (never overwrites an admin edit).
    expect(sql).toMatch(/IF NOT EXISTS \(\s*SELECT 1\s+FROM information_schema\.columns/);
    // Off only in Impulsa and Emprendedor; every other existing plan keeps it.
    expect(sql).toMatch(
      /SET "auto_accounting_enabled" = TRUE\s+WHERE NOT \(\s*"name" IN \('Vendix Impulsa', 'Emprendedor'\)/,
    );
    // No column for the AI workflow switch, nothing named Vexi.
    expect(sql).not.toMatch(/ADD COLUMN[^;]*ai_workflow_nodes_enabled/);
    expect(sql).not.toMatch(/vexi/i);
    const statements = sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');
    expect(statements).not.toMatch(/\b(DROP|TRUNCATE|DELETE|CASCADE)\b/i);
    expect(statements).not.toMatch(/plan_module_rules/);
  });

  it('QUI-1522: the automatic payment validation is added off in every plan, without touching rows', () => {
    const sql = readFileSync(
      join(REPO_ROOT, 'apps/backend/prisma/migrations/20270702090000_plan_auto_payment_validation/migration.sql'),
      'utf8',
    );
    expect(sql).toMatch(/-- DATA IMPACT:/);
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS "auto_payment_validation_enabled" BOOLEAN NOT NULL DEFAULT FALSE/);
    const statements = sql.split('\n').filter((line) => !line.trim().startsWith('--')).join('\n');
    expect(statements).not.toMatch(/\b(UPDATE|DROP|TRUNCATE|DELETE|CASCADE)\b/i);
  });

  it('plan line by code prefix, case-insensitive; promotional codes are outside', () => {
    expect(planLineForCode('EMPRESARIAL-PRO-annual')?.id).toBe('empresarial');
    expect(planLineForCode('ia-business-quarterly')?.id).toBe('ia_business');
    expect(planLineForCode('acceso-exclusivo-annual')).toBeNull();
    expect(planLineForCode(undefined)).toBeNull();
  });
});
