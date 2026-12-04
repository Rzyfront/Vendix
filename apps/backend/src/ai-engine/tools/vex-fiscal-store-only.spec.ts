import { RequestContextService } from '../../common/context/request-context.service';
import { AIToolRegistry, FISCAL_TOOLS_STORE_ONLY_MESSAGE } from './ai-tool-registry';
import {
  createSettingsAdminTools,
  FISCAL_DATA_OWNED_BY_ORGANIZATION,
  FISCAL_SCOPE_MIGRATION_ORG_ONLY,
} from './domains/settings-admin.tools';

/**
 * FV0 · TV0.9 (R7 · RV0.9, DT-58) — «Solo dentro de cada tienda.» El panel de
 * la organización no ofrece herramientas fiscales de Vex (las operaciones de la
 * organización siguen siendo manuales). En una tienda bajo `fiscal_scope`
 * ORGANIZATION, Vex hace lo mismo que la pantalla (P2 = A): lo que es de la
 * organización queda en solo lectura. La parte estática (ningún controlador
 * fuera de `store/` llega al catálogo) vive en `fiscal-store-only.spec.ts`.
 */
const PERM = 'store:settings:fiscal_data:write';
const baseCtx = {
  user_id: 3,
  store_id: 7,
  organization_id: 2,
  permissions: [PERM],
  roles: ['owner'],
  is_owner: true,
  is_super_admin: false,
};
const run = <T>(ctx: Record<string, unknown>, fn: () => Promise<T>) =>
  RequestContextService.runIsolated(ctx as any, fn) as Promise<T>;

function fiscalRegistry(scope: 'STORE' | 'ORGANIZATION') {
  const confirmations = {
    issue: jest.fn().mockResolvedValue('tok'),
    redeem: jest.fn().mockResolvedValue('ok'),
  };
  const settingsService = {
    getFiscalData: jest.fn().mockResolvedValue({ legal_name: 'Tienda Centro SAS', nit: '900123' }),
    updateFiscalData: jest.fn().mockResolvedValue({}),
  };
  const fiscalScopeService = { getFiscalScope: jest.fn().mockResolvedValue(scope) };
  const registry = new AIToolRegistry(confirmations as any);
  registry.registerMany(
    createSettingsAdminTools({ settingsService, fiscalScopeService } as any).filter(
      (t) => t.name === 'update_fiscal_data',
    ),
  );
  return { registry, confirmations, settingsService, fiscalScopeService };
}

async function propose(registry: AIToolRegistry) {
  const error: any = await registry
    .executeTool('update_fiscal_data', { legal_name: 'Nueva Razón SAS' })
    .catch((e) => e);
  return { error, preview: error?.getResponse?.()?.details?.preview };
}

describe('Vex fiscal solo dentro de la tienda · TV0.9', () => {
  it.each([
    ['panel de la organización', { ...baseCtx, app_type: 'ORG_ADMIN' }],
    ['sin tienda en contexto', { ...baseCtx, store_id: undefined }],
  ])('%s: una herramienta fiscal no se ofrece ni corre', (_label, ctx) =>
    run(ctx, async () => {
      const { registry, confirmations, settingsService } = fiscalRegistry('STORE');
      const { error, preview } = await propose(registry);

      expect(error?.errorCode).toBe('AI_AGENT_004');
      expect(error?.message).toBe(FISCAL_TOOLS_STORE_ONLY_MESSAGE);
      expect(preview).toBeUndefined();
      expect(settingsService.getFiscalData).not.toHaveBeenCalled();
      expect(settingsService.updateFiscalData).not.toHaveBeenCalled();
      expect(confirmations.issue).not.toHaveBeenCalled();
    }),
  );

  it('en la tienda (alcance STORE) la vista previa sigue como siempre', () =>
    run({ ...baseCtx, app_type: 'STORE_ADMIN' }, async () => {
      const { registry, confirmations } = fiscalRegistry('STORE');
      const { error, preview } = await propose(registry);

      expect(error?.errorCode).toBe('AI_AGENT_005');
      expect(preview.status).toBe('ok');
      expect(preview.fiscalResponsibility).toBe('strict');
      expect(confirmations.issue).toHaveBeenCalledTimes(1);
    }));

  it('tienda bajo ORGANIZATION (P2 = A): la identidad fiscal es de solo lectura, sin token', () =>
    run({ ...baseCtx, app_type: 'STORE_ADMIN' }, async () => {
      const { registry, confirmations, settingsService, fiscalScopeService } =
        fiscalRegistry('ORGANIZATION');
      const { preview } = await propose(registry);

      expect(fiscalScopeService.getFiscalScope).toHaveBeenCalledWith(2);
      expect(preview.status).toBe('error');
      expect(preview.message).toBe(FISCAL_DATA_OWNED_BY_ORGANIZATION);
      expect(confirmations.issue).not.toHaveBeenCalled();
      expect(settingsService.updateFiscalData).not.toHaveBeenCalled();
    }));

  describe('Q25/DT-58 (P2 = A): migrar el alcance fiscal es solo del panel de la organización', () => {
    function migrateRegistry() {
      const confirmations = {
        issue: jest.fn().mockResolvedValue('tok'),
        redeem: jest.fn().mockResolvedValue('ok'),
      };
      const fiscalScopeMigrationService = {
        proposeChange: jest.fn(),
        applyChange: jest.fn(),
      };
      const registry = new AIToolRegistry(confirmations as any);
      registry.registerMany(
        createSettingsAdminTools({ fiscalScopeMigrationService } as any).filter(
          (t) => t.name === 'migrate_fiscal_scope',
        ),
      );
      return { registry, confirmations, fiscalScopeMigrationService };
    }

    it.each(['ORGANIZATION', 'STORE'])(
      'en la tienda, «cambia el alcance fiscal a %s» responde que se hace en el panel de la organización, sin tarjeta ni cambio',
      (target_scope) =>
        run(
          { ...baseCtx, permissions: ['store:settings:read'], app_type: 'STORE_ADMIN' },
          async () => {
            const { registry, confirmations, fiscalScopeMigrationService } =
              migrateRegistry();
            const raw = await registry.executeTool('migrate_fiscal_scope', {
              target_scope,
              reason: 'Consolidar el NIT de la organización',
            });
            const out = JSON.parse(String(raw));

            expect(JSON.stringify(out)).toContain(FISCAL_SCOPE_MIGRATION_ORG_ONLY);
            expect(FISCAL_SCOPE_MIGRATION_ORG_ONLY).toContain('panel de la organización');
            expect(confirmations.issue).not.toHaveBeenCalled();
            expect(fiscalScopeMigrationService.proposeChange).not.toHaveBeenCalled();
            expect(fiscalScopeMigrationService.applyChange).not.toHaveBeenCalled();
          },
        ),
    );

    it('no es una escritura de Vex: sin confirmación, sin vista previa, sin responsabilidad fiscal', () => {
      const tool = migrateRegistry().registry.get('migrate_fiscal_scope');
      expect(tool?.readOnly).toBe(true);
      expect(tool?.requiresConfirmation).toBeUndefined();
      expect(tool?.preview).toBeUndefined();
      expect(tool?.fiscalResponsibility).toBeUndefined();
    });
  });
});
