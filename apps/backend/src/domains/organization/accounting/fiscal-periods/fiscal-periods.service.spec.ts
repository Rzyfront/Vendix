import { OrgFiscalPeriodsService } from './fiscal-periods.service';

/**
 * C1 (Parte C, r1 H16) — organización reabre, cierra y borra por la capa de
 * tienda, que delega en el único ciclo de vida (`source: 'organization'`).
 */
describe('OrgFiscalPeriodsService · C1', () => {
  const REASON = 'Ajuste de una factura que llegó tarde';

  const build = (scope: { fiscal_scope: string; store_id?: number | null }) => {
    const orgScope: any = {
      resolveEffectiveFiscalScope: jest
        .fn()
        .mockResolvedValue({ organization_id: 1, ...scope }),
      runWithStoreContext: jest.fn((_storeId: number, fn: () => unknown) => fn()),
      getStoreIdsForOrg: jest.fn().mockResolvedValue([5, 6]),
    };
    const store: any = {
      reopen: jest.fn().mockResolvedValue({ id: 6, status: 'open' }),
      close: jest.fn().mockResolvedValue({ id: 6, status: 'closed' }),
      remove: jest.fn().mockResolvedValue(undefined),
    };
    return {
      orgScope,
      store,
      service: new OrgFiscalPeriodsService({} as any, {} as any, orgScope, store),
    };
  };

  it('reopen delegates with the reason and the organization door in the store context', async () => {
    const { service, store, orgScope } = build({ fiscal_scope: 'STORE', store_id: 4 });
    expect(await service.reopen(6, REASON, 4)).toEqual({ id: 6, status: 'open' });
    expect(orgScope.runWithStoreContext).toHaveBeenCalledWith(4, expect.any(Function));
    expect(store.reopen).toHaveBeenCalledWith(6, REASON, 'organization');
  });

  it('with ORGANIZATION scope it uses the pivot store', async () => {
    const { service, store, orgScope } = build({ fiscal_scope: 'ORGANIZATION', store_id: null });
    await service.reopen(6, REASON);
    expect(orgScope.runWithStoreContext).toHaveBeenCalledWith(5, expect.any(Function));
    expect(store.reopen).toHaveBeenCalledWith(6, REASON, 'organization');
  });

  it('close and remove go through the store service (lifecycle + H3 guards)', async () => {
    const { service, store } = build({ fiscal_scope: 'STORE', store_id: 4 });
    await service.close(6, 4);
    await service.remove(6, 4);
    expect(store.close).toHaveBeenCalledWith(6, 'organization');
    expect(store.remove).toHaveBeenCalledWith(6);
  });

  it('r1 H13: with ORGANIZATION scope findAll marks year_locked from the closed annual close', async () => {
    const orgScope: any = {
      resolveEffectiveFiscalScope: jest
        .fn()
        .mockResolvedValue({ organization_id: 1, fiscal_scope: 'ORGANIZATION', store_id: null }),
    };
    const orgPrisma: any = {
      fiscal_periods: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 1,
            start_date: new Date('2025-12-01T00:00:00.000Z'),
            end_date: new Date('2025-12-31T23:59:59.999Z'),
          },
          {
            id: 2,
            start_date: new Date('2026-01-01T00:00:00.000Z'),
            end_date: new Date('2026-01-31T23:59:59.999Z'),
          },
          // r3 H9: crosses the year; the START year is the closed one.
          {
            id: 3,
            start_date: new Date('2025-12-15T00:00:00.000Z'),
            end_date: new Date('2026-01-14T23:59:59.999Z'),
          },
        ]),
      },
      fiscal_close_sessions: {
        findMany: jest.fn().mockResolvedValue([{ period_year: 2025 }]),
      },
    };
    const fiscalScope: any = {
      resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 9 }),
    };
    const service = new OrgFiscalPeriodsService(orgPrisma, fiscalScope, orgScope, {} as any);
    const rows: any[] = await service.findAll();
    expect(rows.map((r) => [r.id, r.year_locked])).toEqual([
      [1, true],
      [2, false],
      [3, true],
    ]);
    expect(orgPrisma.fiscal_close_sessions.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { accounting_entity_id: 9, close_type: 'annual', status: 'closed' },
      }),
    );
  });

  it('a rejection of the lifecycle reaches the caller unchanged', async () => {
    const { service, store } = build({ fiscal_scope: 'STORE', store_id: 4 });
    const error = Object.assign(new Error('x'), { errorCode: 'FISCAL_PERIOD_YEAR_LOCKED' });
    store.reopen.mockRejectedValueOnce(error);
    await expect(service.reopen(6, REASON, 4)).rejects.toBe(error);
  });
});
