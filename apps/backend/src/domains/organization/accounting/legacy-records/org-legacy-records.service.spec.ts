import { ForbiddenException } from '@nestjs/common';

import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors';
import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';
import { OrgBudgetsController } from './org-budgets.controller';
import { OrgFixedAssetsController } from './org-fixed-assets.controller';
import { OrgLegacyRecordsService } from './org-legacy-records.service';

/**
 * F1 r4 P1-1 (F1-Q3 = A): lo que quedó sin tienda (`store_id null`) se edita,
 * aprueba, da de baja y enajena desde el panel de la organización, con
 * auditoría. Lo que tiene tienda sigue editándose solo desde su tienda.
 */
describe('OrgLegacyRecordsService — registros de la organización', () => {
  const orgAsset = { id: 21, store_id: null, status: 'active' };
  const storeAsset = { id: 20, store_id: 2, status: 'active' };
  const orgBudget = { id: 31, store_id: null, status: 'draft' };
  const storeBudget = { id: 30, store_id: 2, status: 'draft' };

  const build = () => {
    const assets: Record<number, any> = { 20: storeAsset, 21: orgAsset };
    const budgets: Record<number, any> = { 30: storeBudget, 31: orgBudget };
    const fixedAssets = {
      findAll: jest.fn().mockResolvedValue({ data: [], meta: {} }),
      findOne: jest.fn(async (id: number) => ({ ...assets[id] })),
      update: jest.fn(async (id: number) => ({ ...assets[id] })),
      retire: jest.fn(async (id: number) => ({ ...assets[id], status: 'retired' })),
      dispose: jest.fn(async (id: number) => ({ ...assets[id], status: 'disposed' })),
    };
    const budgetsService = {
      findAll: jest.fn().mockResolvedValue({ data: [] }),
      findOne: jest.fn(async (id: number) => ({ ...budgets[id] })),
      update: jest.fn(async (id: number) => ({ ...budgets[id] })),
      updateLines: jest.fn(async (id: number) => ({ ...budgets[id] })),
      approve: jest.fn(async (id: number) => ({ ...budgets[id], status: 'approved' })),
      activate: jest.fn(async (id: number) => ({ ...budgets[id], status: 'active' })),
      close: jest.fn(async (id: number) => ({ ...budgets[id], status: 'closed' })),
      remove: jest.fn(async () => ({ deleted: true })),
    };
    const scope = {
      requireOrgId: jest.fn(() => 1),
      assertStoreInOrg: jest.fn(async (store_id: number) => {
        if (store_id !== 2) {
          throw new ForbiddenException(
            'Store does not belong to the current organization',
          );
        }
        return { id: 2 };
      }),
    };
    const audit = { log: jest.fn().mockResolvedValue(undefined) };
    const service = new OrgLegacyRecordsService(
      scope as any,
      fixedAssets as any,
      budgetsService as any,
      audit as any,
    );
    return { service, fixedAssets, budgetsService, scope, audit };
  };

  const asOrg = <T>(fn: () => Promise<T>) =>
    RequestContextService.run(
      { organization_id: 1, user_id: 9, app_type: 'ORG_ADMIN' } as any,
      fn,
    );

  const assetWrites: Array<
    [string, keyof ReturnType<typeof build>['fixedAssets'], (s: OrgLegacyRecordsService, id: number) => Promise<unknown>]
  > = [
    ['editar', 'update', (s, id) => s.updateFixedAsset(id, { name: 'x' } as any)],
    ['dar de baja', 'retire', (s, id) => s.retireFixedAsset(id)],
    ['enajenar', 'dispose', (s, id) =>
      s.disposeFixedAsset(id, { disposal_date: '2026-06-01', disposal_amount: 50 } as any)],
  ];

  it.each(assetWrites)(
    'activo sin tienda: la organización puede %s y queda auditado',
    async (_n, method, run) => {
      const { service, fixedAssets, audit } = build();
      await asOrg(() => run(service, 21));
      expect((fixedAssets[method] as jest.Mock).mock.calls[0][0]).toBe(21);
      expect(audit.log).toHaveBeenCalledTimes(1);
      expect(audit.log.mock.calls[0][0]).toMatchObject({
        userId: 9,
        organizationId: 1,
        resource: 'fixed_assets',
        resourceId: 21,
        oldValues: { status: 'active', store_id: null },
        metadata: { panel: 'organization' },
      });
    },
  );

  it('dar de baja y enajenar registran el estado nuevo en la auditoría', async () => {
    const { service, audit } = build();
    await asOrg(() => service.retireFixedAsset(21));
    await asOrg(() =>
      service.disposeFixedAsset(21, { disposal_date: '2026-06-01' } as any),
    );
    expect(audit.log.mock.calls.map((c: any) => [c[0].action, c[0].newValues.status])).toEqual([
      ['fixed_asset.org_retired', 'retired'],
      ['fixed_asset.org_disposed', 'disposed'],
    ]);
  });

  it.each(assetWrites)(
    'activo de una tienda: la organización no puede %s (403, sin escribir ni auditar)',
    async (_n, method, run) => {
      const { service, fixedAssets, audit } = build();
      const err: any = await asOrg(() => run(service, 20)).catch((e) => e);
      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err.getStatus()).toBe(403);
      expect(JSON.stringify(err.getResponse())).toContain(
        'Este activo fijo es de una tienda. Se edita desde esa tienda.',
      );
      expect(fixedAssets[method]).not.toHaveBeenCalled();
      expect(audit.log).not.toHaveBeenCalled();
    },
  );

  it('editar el activo asignándolo a una tienda de otra organización → rechazado sin escribir', async () => {
    const { service, fixedAssets, audit } = build();
    await expect(
      asOrg(() => service.updateFixedAsset(21, { store_id: 99 } as any)),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(fixedAssets.update).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('editar el activo asignándolo a una tienda propia sí pasa', async () => {
    const { service, fixedAssets, scope } = build();
    await asOrg(() => service.updateFixedAsset(21, { store_id: 2 } as any));
    expect(scope.assertStoreInOrg).toHaveBeenCalledWith(2);
    expect(fixedAssets.update).toHaveBeenCalledWith(21, { store_id: 2 });
  });

  const budgetWrites: Array<
    [string, keyof ReturnType<typeof build>['budgetsService'], (s: OrgLegacyRecordsService, id: number) => Promise<unknown>]
  > = [
    ['editar', 'update', (s, id) => s.updateBudget(id, { name: 'x' } as any)],
    ['editar líneas', 'updateLines', (s, id) => s.updateBudgetLines(id, { lines: [] } as any)],
    ['aprobar', 'approve', (s, id) => s.approveBudget(id)],
    ['activar', 'activate', (s, id) => s.activateBudget(id)],
    ['cerrar', 'close', (s, id) => s.closeBudget(id)],
    ['eliminar', 'remove', (s, id) => s.removeBudget(id)],
  ];

  it.each(budgetWrites)(
    'presupuesto sin tienda: la organización puede %s y queda auditado',
    async (_n, method, run) => {
      const { service, budgetsService, audit } = build();
      await asOrg(() => run(service, 31));
      expect((budgetsService[method] as jest.Mock).mock.calls[0][0]).toBe(31);
      expect(audit.log).toHaveBeenCalledTimes(1);
      expect(audit.log.mock.calls[0][0]).toMatchObject({
        resource: 'budgets',
        resourceId: 31,
        oldValues: { status: 'draft', store_id: null },
      });
    },
  );

  it.each(budgetWrites)(
    'presupuesto de una tienda: la organización no puede %s (403, sin escribir ni auditar)',
    async (_n, method, run) => {
      const { service, budgetsService, audit } = build();
      const err: any = await asOrg(() => run(service, 30)).catch((e) => e);
      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err.getStatus()).toBe(403);
      expect(JSON.stringify(err.getResponse())).toContain(
        'Este presupuesto es de una tienda. Se edita desde esa tienda.',
      );
      expect(budgetsService[method]).not.toHaveBeenCalled();
      expect(audit.log).not.toHaveBeenCalled();
    },
  );

  it('aprobar un presupuesto sin tienda deja el estado nuevo en la auditoría', async () => {
    const { service, audit } = build();
    await asOrg(() => service.approveBudget(31));
    expect(audit.log.mock.calls[0][0]).toMatchObject({
      action: 'budget.org_approved',
      newValues: { status: 'approved' },
    });
  });

  describe('permisos de los endpoints de organización', () => {
    const perms = (ctrl: any, method: string) =>
      Reflect.getMetadata(PERMISSIONS_KEY, ctrl.prototype[method]);

    it.each([
      ['findAll', 'organization:accounting:fixed_assets:read'],
      ['findOne', 'organization:accounting:fixed_assets:read'],
      ['update', 'organization:accounting:fixed_assets:write'],
      ['retire', 'organization:accounting:fixed_assets:write'],
      ['dispose', 'organization:accounting:fixed_assets:write'],
    ])('activos fijos: %s exige %s', (method, permission) => {
      expect(perms(OrgFixedAssetsController, method)).toEqual([permission]);
    });

    it.each([
      ['findAll', 'organization:accounting:budgets:read'],
      ['findOne', 'organization:accounting:budgets:read'],
      ['update', 'organization:accounting:budgets:update'],
      ['updateLines', 'organization:accounting:budgets:update'],
      ['approve', 'organization:accounting:budgets:update'],
      ['activate', 'organization:accounting:budgets:update'],
      ['close', 'organization:accounting:budgets:update'],
      ['remove', 'organization:accounting:budgets:delete'],
    ])('presupuestos: %s exige %s', (method, permission) => {
      expect(perms(OrgBudgetsController, method)).toEqual([permission]);
    });
  });
});
