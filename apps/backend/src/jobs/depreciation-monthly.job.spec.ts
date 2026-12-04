import { DepreciationMonthlyJob } from './depreciation-monthly.job';

/**
 * F1-Q3 = A (DT-89): los activos viejos sin evidencia quedan `store_id null`
 * (solo lectura desde la tienda). Su depreciación no se detiene: el job
 * mensual recorre todos los activos activos, sin filtro de tienda.
 */
describe('DepreciationMonthlyJob — activos sin tienda', () => {
  it('deprecia un activo store_id null y emite el asiento con store_id null', async () => {
    const asset = {
      id: 21,
      asset_number: 'A-21',
      organization_id: 1,
      store_id: null,
      status: 'active',
      acquisition_cost: 1200,
      salvage_value: 0,
      accumulated_depreciation: 0,
      useful_life_months: 12,
      depreciation_method: 'straight_line',
    };
    const tx = {
      depreciation_entries: { create: jest.fn() },
      fixed_assets: { update: jest.fn() },
    };
    const prisma: any = {
      fixed_assets: { findMany: jest.fn().mockResolvedValue([asset]) },
      depreciation_entries: { findFirst: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn((fn: any) => fn(tx)),
    };
    const emitter = { emit: jest.fn() };

    await new DepreciationMonthlyJob(prisma, emitter as any).handleMonthlyDepreciation();

    expect(prisma.fixed_assets.findMany.mock.calls[0][0].where).not.toHaveProperty(
      'store_id',
    );
    expect(tx.fixed_assets.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 21 } }),
    );
    expect(emitter.emit).toHaveBeenCalledWith(
      'depreciation.posted',
      expect.objectContaining({ asset_id: 21, store_id: null, amount: 100 }),
    );
  });
});
