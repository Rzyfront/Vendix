/**
 * u3-05 (odd/tasks/importador-universal.md §5.1 H9, §5.5, §9.3): additive
 * hooks of the shared adjustment writer for the universal importer.
 *
 * Como dueño de una tienda que deshace una importación de stock, quiero que la
 * «Reversión de importación #N» quede marcada como del importador para que la
 * sonda de movimientos posteriores no la confunda con una venta o un ajuste
 * ajeno, y que un flujo pueda excluirla por su motivo.
 *
 * - `AdjustmentCreationOptions.source_module` reaches `updateStock` (and from
 *   there `inventory_movements.source_module`); without it, nothing changes.
 * - `inventory.adjusted` of Flujos carries the optional `reason_code`
 *   (`import_revert` on the compensation); the legacy payload is unchanged.
 * - `adjustmentGateInput` is public with an optional `db`: inside the caller's
 *   (unscoped) transaction it reads with the tenant explicit; without `db`, as
 *   today.
 */
import { InventoryAdjustmentsService } from './inventory-adjustments.service';
import { RequestContextService } from '@common/context/request-context.service';
jest.mock('../../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(false),
}));
jest.mock('../../workflows/gates/approval-gate', () => {
  const actual = jest.requireActual('../../workflows/gates/approval-gate');
  return { ...actual, operationIsGoverned: jest.fn() };
});
import { recordTriggerEvent } from '../../workflows/engine/workflow-trigger.outbox';
import { operationIsGoverned } from '../../workflows/gates/approval-gate';

describe('InventoryAdjustmentsService — importer hooks (u3-05)', () => {
  const tx: any = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    $executeRawUnsafe: jest.fn(),
    stock_levels: { findFirst: jest.fn() },
    inventory_adjustments: { create: jest.fn() },
    products: { findFirst: jest.fn() },
    product_variants: { findFirst: jest.fn() },
    workflow_approval_gates: { updateMany: jest.fn() },
  };
  const scoped: any = {
    withoutScope: () => ({ stores: { findFirst: async () => null } }),
    stock_levels: { findFirst: jest.fn() },
    products: { findFirst: jest.fn() },
  };
  const stockManager = { updateStock: jest.fn() };
  const costing = { calculateCostOnReceipt: jest.fn() };
  const resolver = { resolveCostingMethod: jest.fn() };
  let service: InventoryAdjustmentsService;

  const dto = (over: Record<string, unknown> = {}) =>
    ({
      product_id: 1,
      location_id: 2,
      type: 'count_variance',
      quantity_after: 10,
      ...over,
    }) as any;

  beforeEach(() => {
    jest.clearAllMocks();
    (operationIsGoverned as jest.Mock).mockResolvedValue(false);
    service = new InventoryAdjustmentsService(
      scoped,
      stockManager as any,
      { emit: jest.fn() } as any,
      {} as any,
      costing as any,
      resolver as any,
    );
    jest.spyOn(RequestContextService, 'getOrganizationId').mockReturnValue(1);
    jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(9);
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(3);
    tx.stock_levels.findFirst.mockResolvedValue({ quantity_on_hand: 4 });
    stockManager.updateStock.mockResolvedValue({ cost_snapshot: null });
    tx.inventory_adjustments.create.mockImplementation(async ({ data }: any) => ({
      id: 5,
      ...data,
      inventory_locations: { store_id: 3 },
    }));
  });

  describe('AdjustmentCreationOptions.source_module', () => {
    it('reaches updateStock with the given mark', async () => {
      await service.createAdjustmentInTransaction(tx, dto(), {
        source_module: 'imports:run-uuid',
      });
      expect(stockManager.updateStock).toHaveBeenCalledTimes(1);
      expect(stockManager.updateStock.mock.calls[0][0]).toEqual(
        expect.objectContaining({
          source_module: 'imports:run-uuid',
          quantity_change: 6,
          movement_type: 'adjustment',
          create_movement: true,
        }),
      );
      expect(stockManager.updateStock.mock.calls[0][1]).toBe(tx);
    });

    it('without the option the stock movement carries no mark (legacy, unchanged)', async () => {
      await service.createAdjustmentInTransaction(tx, dto());
      expect(stockManager.updateStock.mock.calls[0][0]).not.toHaveProperty(
        'source_module',
      );
    });

    it('the compensation mark (import_revert:<revert>) also reaches updateStock on an outbound correction', async () => {
      tx.stock_levels.findFirst.mockResolvedValue({ quantity_on_hand: 12 });
      await service.createAdjustmentInTransaction(
        tx,
        dto({ type: 'manual_correction', quantity_after: 2, reason_code: 'import_revert' }),
        { source_module: 'import_revert:rev-uuid' },
      );
      expect(stockManager.updateStock.mock.calls[0][0]).toEqual(
        expect.objectContaining({
          source_module: 'import_revert:rev-uuid',
          quantity_change: -10,
        }),
      );
    });
  });

  describe('AdjustmentCreationOptions.beside_batches (u6-08)', () => {
    const load = { type: 'initial_load', quantity_after: 5 };

    beforeEach(() => {
      tx.stock_levels.findFirst.mockResolvedValue({ quantity_on_hand: 30 });
      tx.inventory_batches = {
        aggregate: jest.fn().mockResolvedValue({ _sum: { quantity: 32, quantity_used: 2 } }),
      };
    });

    it('the units of the batches of that place are not stock already there: the 5 without batch are added', async () => {
      await service.createAdjustmentInTransaction(tx, dto(load), { beside_batches: true });
      expect(tx.inventory_batches.aggregate.mock.calls[0][0].where).toEqual({
        product_id: 1,
        product_variant_id: null,
        location_id: 2,
      });
      expect(stockManager.updateStock.mock.calls[0][0]).toEqual(
        expect.objectContaining({ quantity_change: 5 }),
      );
    });

    it('without the option an initial_load over stock is still refused', async () => {
      await expect(service.createAdjustmentInTransaction(tx, dto(load))).rejects.toThrow('Carga inicial solo permitida');
      expect(tx.inventory_batches.aggregate).not.toHaveBeenCalled();
      expect(stockManager.updateStock).not.toHaveBeenCalled();
    });
  });

  describe('Flujos: inventory.adjusted with reason_code', () => {
    it('the compensation registers inventory.adjusted with reason_code import_revert', async () => {
      tx.stock_levels.findFirst.mockResolvedValue({ quantity_on_hand: 12 });
      await service.createAdjustmentInTransaction(
        tx,
        dto({ type: 'manual_correction', quantity_after: 2, reason_code: 'import_revert' }),
        { source_module: 'import_revert:rev-uuid' },
      );
      expect(recordTriggerEvent).toHaveBeenCalledWith(tx, 'inventory.adjusted', {
        store_id: 3,
        adjustment_id: 5,
        product_id: 1,
        location_id: 2,
        quantity_change: -10,
        adjustment_type: 'manual_correction',
        reason_code: 'import_revert',
      });
    });

    it.each([
      ['no reason_code', {}],
      ['a reason_code outside the importer', { reason_code: 'R1' }],
    ])('the legacy payload is unchanged with %s', async (_label, extra) => {
      await service.createAdjustmentInTransaction(tx, dto(extra));
      expect(recordTriggerEvent).toHaveBeenCalledWith(tx, 'inventory.adjusted', {
        store_id: 3,
        adjustment_id: 5,
        product_id: 1,
        location_id: 2,
        quantity_change: 6,
        adjustment_type: 'count_variance',
      });
    });
  });

  describe('adjustmentGateInput (public, db?)', () => {
    it('initial_load is never held, with or without db', async () => {
      await expect(
        service.adjustmentGateInput(dto({ type: 'initial_load' })),
      ).resolves.toBeNull();
      await expect(
        service.adjustmentGateInput(dto({ type: 'initial_load' }), tx),
      ).resolves.toBeNull();
      expect(operationIsGoverned).not.toHaveBeenCalled();
    });

    it('not governed → null, without reading stock', async () => {
      await expect(service.adjustmentGateInput(dto(), tx)).resolves.toBeNull();
      expect(tx.stock_levels.findFirst).not.toHaveBeenCalled();
    });

    it('without db: reads through the scoped client exactly as before (no regression)', async () => {
      (operationIsGoverned as jest.Mock).mockResolvedValue(true);
      scoped.stock_levels.findFirst.mockResolvedValue({ quantity_on_hand: 4 });
      scoped.products.findFirst.mockResolvedValue({ name: 'Cafe' });
      const input = await service.adjustmentGateInput(dto());
      expect(scoped.stock_levels.findFirst).toHaveBeenCalledWith({
        where: { product_id: 1, product_variant_id: null, location_id: 2 },
        select: { quantity_on_hand: true },
      });
      expect(scoped.products.findFirst).toHaveBeenCalledWith({
        where: { id: 1 },
        select: { name: true },
      });
      expect(tx.stock_levels.findFirst).not.toHaveBeenCalled();
      expect(input).toEqual({
        operation: 'inventory_adjustment.create',
        entity_type: 'product',
        entity_id: 1,
        amount: 6,
        context: {
          product_id: 1,
          product_name: 'Cafe',
          location_id: 2,
          quantity_change: 6,
          quantity_after: 10,
          adjustment_type: 'count_variance',
          reason: null,
        },
        request: { method: 'createAdjustment', args: [dto()] },
      });
    });

    it('with db = tx: reads inside the transaction with the tenant explicit and returns the same input', async () => {
      (operationIsGoverned as jest.Mock).mockResolvedValue(true);
      tx.stock_levels.findFirst.mockResolvedValue({ quantity_on_hand: 4 });
      tx.products.findFirst.mockResolvedValue({ name: 'Cafe' });
      const input = await service.adjustmentGateInput(dto(), tx);
      expect(tx.stock_levels.findFirst).toHaveBeenCalledWith({
        where: {
          product_id: 1,
          product_variant_id: null,
          location_id: 2,
          inventory_locations: { organization_id: 1 },
        },
        select: { quantity_on_hand: true },
      });
      expect(tx.products.findFirst).toHaveBeenCalledWith({
        where: { id: 1, store_id: 3 },
        select: { name: true },
      });
      expect(scoped.stock_levels.findFirst).not.toHaveBeenCalled();
      expect(input?.amount).toBe(6);
      expect(input?.request).toEqual({ method: 'createAdjustment', args: [dto()] });
    });

    it('with db and no stock row in the tenant → null (no request for an adjustment that cannot run)', async () => {
      (operationIsGoverned as jest.Mock).mockResolvedValue(true);
      tx.stock_levels.findFirst.mockResolvedValue(null);
      await expect(service.adjustmentGateInput(dto(), tx)).resolves.toBeNull();
    });

    it('with db and batch_id: scopes inventory_batches by location_id and organization (not product store_id)', async () => {
      (operationIsGoverned as jest.Mock).mockResolvedValue(true);
      tx.stock_levels.findFirst.mockResolvedValue({ quantity_on_hand: 20 });
      tx.inventory_batches = {
        findFirst: jest.fn().mockResolvedValue({ quantity: 10, quantity_used: 3 }),
      };
      tx.products.findFirst.mockResolvedValue({ name: 'Cafe' });
      const input = await service.adjustmentGateInput(
        dto({ type: 'damage', batch_id: 99, quantity_after: 2 }),
        tx,
      );
      expect(tx.inventory_batches.findFirst).toHaveBeenCalledWith({
        where: {
          id: 99,
          product_id: 1,
          location_id: 2,
          inventory_locations: { organization_id: 1 },
        },
        select: { quantity: true, quantity_used: true },
      });
      expect(input?.amount).toBe(5);
      expect(input?.context.quantity_change).toBe(-5);
    });
  });
});
