import { RequestContextService } from '@common/context/request-context.service';
import { OrganizationsService } from '../../domains/organization/organizations/organizations.service';
import { OrganizationOperatingScope } from '../../domains/organization/organizations/dto';
import { FiscalScopeMigrationService } from './fiscal-scope-migration.service';
import { OperatingScopeMigrationService } from './operating-scope-migration.service';
import { VendixHttpException } from '../errors';

/**
 * Historia: como dueño de la organización plataforma en Ajustes › Alcance
 * fiscal / Alcance operativo (o pidiéndoselo al agente), quiero que el sistema
 * no me deje cambiar el alcance de la plataforma, para que las facturas de
 * suscripción sigan saliendo con la entidad consolidada.
 *
 * Criterio: con la org `is_platform`, cada ruta de la organización que escribe
 * `fiscal_scope`/`operating_scope`/`account_type` responde 403
 * `ORG_PLATFORM_SCOPE_FORBIDDEN` y la fila queda intacta. Una org normal sigue
 * pasando por la misma ruta.
 */
describe('Organización plataforma: el alcance no cambia desde las rutas de la organización', () => {
  const platformRow = () => ({
    id: 1,
    is_platform: true,
    fiscal_scope: 'ORGANIZATION',
    operating_scope: 'ORGANIZATION',
    account_type: 'MULTI_STORE_ORG',
    is_partner: false,
  });

  async function expectForbidden(promise: Promise<unknown>): Promise<void> {
    let error: unknown;
    try {
      await promise;
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(VendixHttpException);
    const http = error as VendixHttpException;
    expect(http.getStatus()).toBe(403);
    expect(http.getResponse()).toEqual(
      expect.objectContaining({
        error_code: 'ORG_PLATFORM_SCOPE_FORBIDDEN',
        message: expect.stringContaining('organización plataforma'),
      }),
    );
  }

  /** In-memory org row behind a `$transaction` that records every write. */
  const makeTx = (row: Record<string, unknown>) => {
    const writes = {
      update: jest.fn(async ({ data }: any) => Object.assign(row, data)),
      fiscalAudit: jest.fn(),
      operatingAudit: jest.fn(),
    };
    const tx = {
      $queryRawUnsafe: jest.fn(async () => [{ ...row }]),
      $executeRawUnsafe: jest.fn(async () => 0),
      organizations: { update: writes.update },
      fiscal_scope_audit_log: { create: writes.fiscalAudit },
      operating_scope_audit_log: { create: writes.operatingAudit },
    };
    const globalPrisma = {
      $transaction: jest.fn(async (fn: (t: any) => unknown) => fn(tx)),
      withoutScope: () => tx,
    };
    return { globalPrisma, writes };
  };

  describe('POST organization/settings/fiscal-scope/apply y tool migrate_fiscal_scope (FiscalScopeMigrationService.applyChange)', () => {
    const build = (row: Record<string, unknown>) => {
      const { globalPrisma, writes } = makeTx(row);
      const audit = { log: jest.fn() };
      const service = new FiscalScopeMigrationService(
        globalPrisma as any,
        { invalidateFiscalScopeCache: jest.fn() } as any,
        audit as any,
      );
      return { service, writes, audit };
    };

    it.each([false, true])(
      'org is_platform → 403 y la fila queda intacta (force=%s)',
      async (force) => {
        const row = platformRow();
        const before = { ...row };
        const { service, writes, audit } = build(row);

        await expectForbidden(
          service.applyChange(1, 'STORE', 10, 'razón suficientemente larga', force),
        );

        expect(row).toEqual(before);
        expect(writes.update).not.toHaveBeenCalled();
        expect(writes.fiscalAudit).not.toHaveBeenCalled();
        expect(audit.log).not.toHaveBeenCalled();
      },
    );

    it('control: una org normal no se rechaza por la guarda', async () => {
      const { service } = build({ ...platformRow(), is_platform: false });

      await expect(service.applyChange(1, 'ORGANIZATION', 10)).resolves.toEqual(
        expect.objectContaining({ new_fiscal_scope: 'ORGANIZATION' }),
      );
    });
  });

  describe('POST organization/settings/operating-scope/apply (OperatingScopeMigrationService.applyChange)', () => {
    const build = (row: Record<string, unknown>) => {
      const { globalPrisma, writes } = makeTx(row);
      const audit = { log: jest.fn() };
      const service = new OperatingScopeMigrationService(
        globalPrisma as any,
        { invalidateScopeCache: jest.fn() } as any,
        { invalidateFiscalScopeCache: jest.fn() } as any,
        audit as any,
        { ensureCentralWarehouse: jest.fn() } as any,
      );
      return { service, writes, audit };
    };

    it.each([false, true])(
      'org is_platform → 403 y la fila queda intacta (force=%s)',
      async (force) => {
        const row = platformRow();
        const before = { ...row };
        const { service, writes, audit } = build(row);

        await expectForbidden(
          service.applyChange(1, 'STORE', 10, 'razón suficientemente larga', force),
        );

        expect(row).toEqual(before);
        expect(writes.update).not.toHaveBeenCalled();
        expect(writes.operatingAudit).not.toHaveBeenCalled();
        expect(audit.log).not.toHaveBeenCalled();
      },
    );

    it('control: una org normal no se rechaza por la guarda', async () => {
      const { service } = build({ ...platformRow(), is_platform: false });

      await expect(service.applyChange(1, 'ORGANIZATION', 10)).resolves.toEqual(
        expect.objectContaining({ new_scope: 'ORGANIZATION' }),
      );
    });
  });

  describe('PATCH organization/organizations/operating-scope y POST upgrade-account-type (OrganizationsService)', () => {
    const build = (row: Record<string, any>) => {
      const update = jest.fn(async ({ data }: any) => Object.assign(row, data));
      const prisma = {
        organizations: {
          findUnique: jest.fn(async () => ({ ...row })),
          update,
        },
        stores: { count: jest.fn(async () => 1) },
      };
      const globalPrisma = {
        users: {
          findUnique: jest.fn(async () => ({
            id: 10,
            user_roles: [{ roles: { name: 'owner' } }],
            organizations: { ...row },
          })),
        },
        user_settings: { findUnique: jest.fn(async () => null) },
      };
      const orgLocations = { ensureCentralWarehouse: jest.fn() };
      const service = new OrganizationsService(
        prisma as any,
        globalPrisma as any,
        {} as any,
        {} as any,
        orgLocations as any,
        {} as any,
        {} as any,
      );
      return { service, update, orgLocations };
    };

    beforeEach(() => {
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ organization_id: 1, user_id: 10 } as any);
    });
    afterEach(() => jest.restoreAllMocks());

    it('PATCH operating-scope: org is_platform → 403 y la fila queda intacta', async () => {
      const row = platformRow();
      const before = { ...row };
      const { service, update, orgLocations } = build(row);

      await expectForbidden(
        service.updateOperatingScope({
          operating_scope: OrganizationOperatingScope.STORE,
        }),
      );

      expect(row).toEqual(before);
      expect(update).not.toHaveBeenCalled();
      expect(orgLocations.ensureCentralWarehouse).not.toHaveBeenCalled();
    });

    it('PATCH operating-scope: control con org normal sigue escribiendo', async () => {
      const row = {
        ...platformRow(),
        is_platform: false,
        operating_scope: 'STORE',
      };
      const { service, update } = build(row);

      await expect(
        service.updateOperatingScope({
          operating_scope: OrganizationOperatingScope.ORGANIZATION,
        }),
      ).resolves.toEqual(expect.objectContaining({ changed: true }));
      expect(update).toHaveBeenCalledTimes(1);
    });

    it('upgrade-account-type: org is_platform (incluso degradada a SINGLE_STORE) → 403 y la fila queda intacta', async () => {
      const row = {
        ...platformRow(),
        fiscal_scope: 'STORE',
        operating_scope: 'STORE',
        account_type: 'SINGLE_STORE',
      };
      const before = { ...row };
      const { service, update } = build(row);

      await expectForbidden(
        service.upgradeAccountType({ account_type: 'MULTI_STORE_ORG' } as any),
      );

      expect(row).toEqual(before);
      expect(update).not.toHaveBeenCalled();
    });

    it('upgrade-account-type: control con org normal sigue escribiendo', async () => {
      const row = {
        ...platformRow(),
        is_platform: false,
        operating_scope: 'STORE',
        account_type: 'SINGLE_STORE',
      };
      const { service, update } = build(row);

      await service.upgradeAccountType({ account_type: 'MULTI_STORE_ORG' } as any);

      expect(update).toHaveBeenCalledTimes(1);
      expect(row.account_type).toBe('MULTI_STORE_ORG');
    });
  });
});
