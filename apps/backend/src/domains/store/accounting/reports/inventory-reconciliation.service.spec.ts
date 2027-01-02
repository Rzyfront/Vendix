import { InventoryReconciliationService } from './inventory-reconciliation.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors';

describe('InventoryReconciliationService', () => {
  const fiscal_period = {
    id: 10,
    name: 'Enero 2026',
    start_date: new Date('2026-01-01'),
    end_date: new Date('2026-01-31'),
    accounting_entity_id: 77,
  };

  const createService = (overrides: any = {}) => {
    const base_prisma_client = {
      inventory_valuation_snapshots: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      ...overrides.base_prisma_client,
    };

    const prisma = {
      fiscal_periods: {
        findFirst: jest.fn().mockResolvedValue(fiscal_period),
      },
      accounting_entities: {
        findFirst: jest.fn().mockResolvedValue({ id: 77 }),
      },
      chart_of_accounts: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      accounting_entries: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      accounting_entry_lines: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      withoutScope: jest.fn().mockReturnValue(base_prisma_client),
      ...overrides.prisma,
    };

    const mapping = {
      resolve: jest.fn().mockResolvedValue(null),
      ...overrides.mapping,
    };

    const service = new InventoryReconciliationService(
      prisma as any,
      { getFiscalScope: jest.fn().mockResolvedValue('STORE') } as any,
      mapping as any,
    );
    return { service, prisma, base_prisma_client, mapping };
  };

  it('BUGFIX: consolidates inventory_valuation_snapshots across multiple stores under the same fiscal entity via withoutScope()', async () => {
    // Regression for the scope leak: inventory_valuation_snapshots is not in
    // fiscal_entity_scoped_models, so the scoped getter would silently filter
    // by the request's store_id. This test asserts the query goes through
    // withoutScope() and returns snapshots from TWO different stores/locations
    // (location_id 1 and location_id 2) consolidated under one
    // accounting_entity_id, as a fiscal_scope=ORGANIZATION setup requires.
    const store_a_snapshot = {
      location_id: 1,
      product_id: 100,
      product_variant_id: null,
      snapshot_at: new Date('2026-01-15'),
      quantity_on_hand: 10,
      unit_cost: 5,
      total_value: 50,
      costing_method: 'CPP',
      inventory_location: { id: 1, name: 'Bodega Tienda A' },
      product: { id: 100, name: 'Producto X', sku: 'SKU-X' },
      product_variant: null,
    };
    const store_b_snapshot = {
      location_id: 2,
      product_id: 200,
      product_variant_id: null,
      snapshot_at: new Date('2026-01-16'),
      quantity_on_hand: 20,
      unit_cost: 3,
      total_value: 60,
      costing_method: 'CPP',
      inventory_location: { id: 2, name: 'Bodega Tienda B' },
      product: { id: 200, name: 'Producto Y', sku: 'SKU-Y' },
      product_variant: null,
    };

    const { service, prisma, base_prisma_client } = createService({
      base_prisma_client: {
        inventory_valuation_snapshots: {
          findMany: jest
            .fn()
            .mockResolvedValue([store_b_snapshot, store_a_snapshot]),
        },
      },
    });

    const result = await service.getInventoryReconciliation({
      fiscal_period_id: 10,
    } as any);

    // withoutScope() was used for the inventory side (not the scoped getter).
    expect(prisma.withoutScope).toHaveBeenCalled();
    expect(
      base_prisma_client.inventory_valuation_snapshots.findMany,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ accounting_entity_id: 77 }),
      }),
    );

    // Both stores' snapshots are consolidated — not just one.
    expect(result.inventory_side.snapshot_count).toBe(2);
    expect(result.inventory_side.total_value).toBe(110); // 50 + 60
  });

  it('SECURITY: rejects an accounting_entity_id that does not belong to the current organization before querying without scope', async () => {
    const { service, prisma, base_prisma_client } = createService({
      prisma: {
        accounting_entities: {
          // Scoped lookup finds nothing => entity does not belong to this org.
          findFirst: jest.fn().mockResolvedValue(null),
        },
      },
    });

    await expect(
      service.getInventoryReconciliation({
        fiscal_period_id: 10,
        accounting_entity_id: 999, // foreign/attacker-supplied id
      } as any),
    ).rejects.toThrow(VendixHttpException);

    // Must fail BEFORE ever reaching the unscoped inventory query.
    expect(prisma.withoutScope).not.toHaveBeenCalled();
    expect(
      base_prisma_client.inventory_valuation_snapshots.findMany,
    ).not.toHaveBeenCalled();
  });

  // L31 (r14 H14): the accounting side sums the accounts the engine resolves
  // for the inventory keys, not a fixed prefix.
  it('L31: con el inventario mapeado en otro grupo suma esas cuentas, no el prefijo fijo', async () => {
    const chart_find = jest.fn().mockResolvedValue([]);
    const { service, mapping } = createService({
      prisma: { chart_of_accounts: { findMany: chart_find } },
      mapping: {
        resolve: jest.fn().mockResolvedValue({ account_code: '149901' }),
      },
    });

    await RequestContextService.runIsolated(
      { organization_id: 3, store_id: 7 } as any,
      () =>
        service.getInventoryReconciliation({ fiscal_period_id: 10 } as any),
    );

    expect(mapping.resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        organization_id: 3,
        mapping_key: 'inventory.adjusted.inventory',
      }),
    );
    expect(chart_find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          accounting_entity_id: 77,
          OR: [{ code: { startsWith: '1499' } }],
        },
      }),
    );
  });

  // R5: a key with no valid account is never skipped silently, and when no key
  // resolves the accounting side is NOT presented as a real 0 difference.
  describe('R5: inventory keys without a valid account are reported', () => {
    const run = (service: InventoryReconciliationService) =>
      RequestContextService.runIsolated(
        { organization_id: 3, store_id: 7 } as any,
        () =>
          service.getInventoryReconciliation({ fiscal_period_id: 10 } as any),
      );

    it('ninguna llave resuelve: lista las llaves sin cuenta, avisa y no inventa una diferencia', async () => {
      const { service } = createService({
        mapping: { resolve: jest.fn().mockResolvedValue(null) },
      });
      const result: any = await run(service);
      expect(result.accounting_side.accounts).toEqual([]);
      expect(result.accounting_side.accounts_unresolved).toContain(
        'inventory.adjusted.inventory',
      );
      expect(result.difference).toBeNull();
      expect(result.is_reconciled).toBe(false);
      expect(result.warning).toContain('Mapeos');
    });

    it('una llave que falla al resolverse también se lista (no se traga el error)', async () => {
      const resolve = jest.fn(async ({ mapping_key }: any) => {
        if (mapping_key === 'inventory.adjusted.inventory') {
          throw new Error('boom');
        }
        return { account_code: '143505' };
      });
      const { service } = createService({ mapping: { resolve } });
      const result: any = await run(service);
      expect(result.accounting_side.accounts_unresolved).toEqual([
        'inventory.adjusted.inventory',
      ]);
      expect(result.warning).toContain('Mapeos');
      expect(typeof result.difference).toBe('number');
    });

    it('todas resuelven: sin lista ni aviso', async () => {
      const { service } = createService({
        mapping: {
          resolve: jest.fn().mockResolvedValue({ account_code: '143505' }),
        },
      });
      const result: any = await run(service);
      expect(result.accounting_side.accounts_unresolved).toEqual([]);
      expect(result.warning).toBeNull();
      expect(result.difference).toBe(0);
    });
  });

  // C-02: «Anular» deja el original `voided` y su reversión `posted`. Se leen
  // los dos, como en el balance: el par suma 0.
  describe('asientos anulados con su reversión', () => {
    const entry = (id: number, status: string, debit: number, credit: number) => ({ id, status, debit, credit });
    const reconcile = (entries: ReturnType<typeof entry>[]) => {
      const { service } = createService({
        mapping: { resolve: jest.fn().mockResolvedValue({ account_code: '143505' }) },
        prisma: {
          chart_of_accounts: {
            findMany: jest.fn().mockResolvedValue([{ id: 1, code: '143505', name: 'Inventario' }]),
          },
          accounting_entries: {
            findMany: jest.fn(async ({ where }: any) => {
              const wanted: string[] = where.AND
                ? where.AND.flatMap((w: any) => w.status?.in ?? [])
                : (where.status?.in ?? [where.status]);
              return entries.filter((e) => wanted.includes(e.status)).map(({ id }) => ({ id }));
            }),
          },
          accounting_entry_lines: {
            findMany: jest.fn(async ({ where }: any) =>
              entries
                .filter((e) => where.entry_id.in.includes(e.id))
                .map((e) => ({
                  id: e.id,
                  entry_id: e.id,
                  account_id: 1,
                  description: null,
                  debit_amount: e.debit,
                  credit_amount: e.credit,
                  account: { id: 1, code: '143505', name: 'Inventario' },
                  entry: { id: e.id, entry_number: `AE-${e.id}`, store: null },
                })),
            ),
          },
        },
      });
      return RequestContextService.runIsolated({ organization_id: 3, store_id: 7 } as any, () =>
        service.getInventoryReconciliation({ fiscal_period_id: 10 } as any),
      );
    };

    it('una carga inicial revertida deja el inventario contable en 0, no en negativo', async () => {
      const result: any = await reconcile([entry(1, 'voided', 100, 0), entry(2, 'posted', 0, 100)]);
      expect(result.accounting_side.total_balance).toBe(0);
    });

    it('revertida y restablecida cuenta una sola vez', async () => {
      const result: any = await reconcile([
        entry(1, 'voided', 100, 0),
        entry(2, 'voided', 0, 100),
        entry(3, 'posted', 100, 0),
      ]);
      expect(result.accounting_side.total_balance).toBe(100);
    });

    it('un borrador nunca cuenta', async () => {
      const result: any = await reconcile([entry(1, 'posted', 100, 0), entry(2, 'draft', 40, 0)]);
      expect(result.accounting_side.total_balance).toBe(100);
    });
  });
});
