/**
 * CP-pos-smart-search · D.1 — Specs del picker tokenizado de ajustes.
 *
 * Flag on: where AND×OR nestado bajo `products:` (mismo helper A.1) +
 * rank en memoria (mismo A.2); location_id y product_variant_id intactos;
 * shape idéntico al legacy. Kill-switch / throw ⇒ legacy.
 */
import { InventoryAdjustmentsService } from './inventory-adjustments.service';
import { RequestContextService } from '@common/context/request-context.service';
jest.mock('../../workflows/engine/workflow-trigger.outbox', () => ({ recordTriggerEvent: jest.fn().mockResolvedValue(false) }));
// u0-06: the approval gate functions delegate to the real ones by default (the
// existing tests rely on that); the characterization block overrides them.
// Keep the u0-06 characterization describe LAST in this file: its gate
// overrides (mockResolvedValue) would otherwise leak into tests added after it.
jest.mock('../../workflows/gates/approval-gate', () => {
  const actual = jest.requireActual('../../workflows/gates/approval-gate');
  return {
    ...actual,
    operationIsGoverned: jest.fn((...a: any[]) =>
      actual.operationIsGoverned(...a),
    ),
    enforceApproval: jest.fn((...a: any[]) => actual.enforceApproval(...a)),
    requestApproval: jest.fn((...a: any[]) => actual.requestApproval(...a)),
    consumeApproval: jest.fn((...a: any[]) => actual.consumeApproval(...a)),
  };
});
import { recordTriggerEvent } from '../../workflows/engine/workflow-trigger.outbox';
import {
  operationIsGoverned,
  enforceApproval,
  requestApproval,
  consumeApproval,
} from '../../workflows/gates/approval-gate';

describe('InventoryAdjustmentsService — searchAdjustableProducts (D.1)', () => {
  const mockPrisma = {
    stock_levels: { findMany: jest.fn() },
    // Flujos P1.3 gate lookup: a store without flows governs nothing.
    withoutScope: () => ({ stores: { findFirst: async () => null } }),
  };
  const mockSearchPath = { isKillSwitchOn: jest.fn() };
  let service: InventoryAdjustmentsService;

  const row = (over: Record<string, any>) => ({
    id: over.id ?? 1,
    product_variant_id: over.product_variant_id ?? null,
    quantity_on_hand: 10,
    quantity_reserved: 1,
    quantity_available: 9,
    products: {
      id: over.id ?? 1,
      name: 'Cafe Tubo 1/2',
      sku: 'TUBO-001',
      barcode: null,
      ...(over.products ?? {}),
    },
  });

  beforeEach(() => {
    jest.clearAllMocks();
    service = new InventoryAdjustmentsService(
      mockPrisma as any,
      {} as any,
      {} as any,
      mockSearchPath as any,
      {} as any,
      {} as any,
    );
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(3);
    mockSearchPath.isKillSwitchOn.mockReturnValue(false);
  });

  it('smart: where tokenizado AND×OR bajo products: + location intacto', async () => {
    mockPrisma.stock_levels.findMany.mockResolvedValue([
      row({ id: 1 }),
      row({ id: 2, products: { name: 'Tubo Cafe 3/4', sku: 'X' } }),
    ]);

    const result = await service.searchAdjustableProducts('cafe tubo', 7, 10);

    const where = mockPrisma.stock_levels.findMany.mock.calls[0][0].where;
    expect(where.location_id).toBe(7);
    // 2 tokens ⇒ 2 ramas AND, cada una OR sobre name/sku/barcode.
    expect(where.products.AND).toHaveLength(2);
    for (const branch of where.products.AND) {
      expect(branch.OR).toHaveLength(3);
    }
    expect(where.products.OR).toBeUndefined();
    // Empate total de score/coverage (ambos tokens word-tier en ambas):
    // tiebreak id DESC ⇒ 2 primero (contrato compareSearchRank).
    expect(result.map((r: any) => r.id)).toEqual([2, 1]);
  });

  it('shape legacy intacto incl. product_variant_id por fila', async () => {
    mockPrisma.stock_levels.findMany.mockResolvedValue([
      row({ id: 9, product_variant_id: 44 }),
    ]);

    const result = await service.searchAdjustableProducts('tubo', 7, 10);

    expect(result).toEqual([
      {
        id: 9,
        name: 'Cafe Tubo 1/2',
        sku: 'TUBO-001',
        product_variant_id: 44,
        stock_at_location: {
          quantity_on_hand: 10,
          quantity_reserved: 1,
          quantity_available: 9,
        },
      },
    ]);
  });

  it('kill-switch: contains legacy byte-idéntico (OR frase)', async () => {
    mockSearchPath.isKillSwitchOn.mockReturnValue(true);
    mockPrisma.stock_levels.findMany.mockResolvedValue([]);

    await service.searchAdjustableProducts('cafe tubo', 7, 10);

    const args = mockPrisma.stock_levels.findMany.mock.calls[0][0];
    expect(args.where.products.OR).toEqual([
      { name: { contains: 'cafe tubo', mode: 'insensitive' } },
      { sku: { contains: 'cafe tubo', mode: 'insensitive' } },
      { barcode: { contains: 'cafe tubo', mode: 'insensitive' } },
    ]);
    expect(args.take).toBe(10);
  });

  it('query acentuada + smart ⇒ legacy (paridad, finding #2)', async () => {
    mockPrisma.stock_levels.findMany.mockResolvedValue([]);

    await service.searchAdjustableProducts('café tubo', 7, 10);

    const args = mockPrisma.stock_levels.findMany.mock.calls[0][0];
    expect(args.where.products.AND).toBeUndefined();
    expect(args.where.products.OR).toEqual([
      { name: { contains: 'café tubo', mode: 'insensitive' } },
      { sku: { contains: 'café tubo', mode: 'insensitive' } },
      { barcode: { contains: 'café tubo', mode: 'insensitive' } },
    ]);
  });

  it('kill-switch on / throw ⇒ legacy (fail-open)', async () => {
    mockPrisma.stock_levels.findMany.mockResolvedValue([row({ id: 1 })]);

    // Kill on.
    mockSearchPath.isKillSwitchOn.mockReturnValue(true);
    await service.searchAdjustableProducts('tubo', 7, 10);
    expect(
      mockPrisma.stock_levels.findMany.mock.calls[0][0].where.products.OR,
    ).toHaveLength(3);

    // Kill-switch down (throw).
    mockSearchPath.isKillSwitchOn.mockImplementation(() => {
      throw new Error('down');
    });
    await service.searchAdjustableProducts('tubo', 7, 10);
    expect(
      mockPrisma.stock_levels.findMany.mock.calls[1][0].where.products.OR,
    ).toHaveLength(3);
  });

  it('sobre scan-cap: fail-open a legacy', async () => {
    // 201 filas > cap 200 ⇒ rankedIdsPage null ⇒ legacy.
    mockPrisma.stock_levels.findMany.mockImplementation((args: any) => {
      if (args.take === 201) {
        return Promise.resolve(
          Array.from({ length: 201 }, (_, i) => row({ id: 1000 + i })),
        );
      }
      return Promise.resolve([row({ id: 1 })]);
    });

    const result = await service.searchAdjustableProducts('tubo', 7, 10);

    expect(
      mockPrisma.stock_levels.findMany.mock.calls[1][0].where.products.OR,
    ).toHaveLength(3);
    expect(result).toHaveLength(1);
  });
});

describe('InventoryAdjustmentsService — initial_load', () => {
  const tx: any = {
    $executeRawUnsafe: jest.fn(),
    stock_levels: { findFirst: jest.fn() },
    $queryRaw: jest.fn().mockResolvedValue([]),
    inventory_adjustments: { create: jest.fn() },
    products: { findFirst: jest.fn() },
    product_variants: { findFirst: jest.fn() },
  };
  const stockManager = { updateStock: jest.fn() };
  const costing = { calculateCostOnReceipt: jest.fn() };
  const resolver = { resolveCostingMethod: jest.fn() };
  let service: InventoryAdjustmentsService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new InventoryAdjustmentsService(
      // Flujos P1.3 gate lookup: a store without flows governs nothing.
      { withoutScope: () => ({ stores: { findFirst: async () => null } }) } as any,
      stockManager as any,
      { emit: jest.fn() } as any,
      {} as any,
      costing as any,
      resolver as any,
    );
    jest.spyOn(RequestContextService, 'getOrganizationId').mockReturnValue(1);
    jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(9);
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(3);
    resolver.resolveCostingMethod.mockResolvedValue('weighted_average');
    costing.calculateCostOnReceipt.mockResolvedValue({
      new_cost_per_unit: 4100,
    });
    stockManager.updateStock.mockResolvedValue({ cost_snapshot: null });
    tx.inventory_adjustments.create.mockImplementation(
      async ({ data }: any) => ({
        id: 5,
        ...data,
      }),
    );
  });

  it('positivo: costea la entrada y mueve stock como initial', async () => {
    tx.stock_levels.findFirst.mockResolvedValue({ quantity_on_hand: 0 });

    const res = await service.createAdjustmentInTransaction(tx, {
      product_id: 1,
      location_id: 2,
      type: 'initial_load',
      quantity_after: 10,
      unit_cost: 3800,
    } as any);

    expect(costing.calculateCostOnReceipt).toHaveBeenCalledWith(
      expect.objectContaining({
        product_id: 1,
        location_id: 2,
        quantity_received: 10,
        unit_cost: 3800,
        costing_method: 'weighted_average',
      }),
      tx,
    );
    expect(stockManager.updateStock).toHaveBeenCalledWith(
      expect.objectContaining({
        movement_type: 'initial',
        unit_cost: 4100,
        movement_unit_cost: 3800,
        validate_availability: false,
      }),
      tx,
    );
    expect(res.cost_amount).toBe(38000);
    expect(res.adjustment_type).toBe('initial_load');
  });

  it('sin stock_level no lanza y parte de quantity_before 0', async () => {
    tx.stock_levels.findFirst.mockResolvedValue(null);
    tx.products.findFirst.mockResolvedValue({ cost_price: 500 });

    const res = await service.createAdjustmentInTransaction(tx, {
      product_id: 1,
      location_id: 2,
      type: 'initial_load',
      quantity_after: 4,
    } as any);

    expect(
      tx.inventory_adjustments.create.mock.calls[0][0].data.quantity_before,
    ).toBe(0);
    expect(costing.calculateCostOnReceipt.mock.calls[0][0].unit_cost).toBe(500);
    expect(res.cost_amount).toBe(2000);
  });

  it.each([
    [5, 8],
    [5, 2],
    [0, 0],
  ])(
    'rechaza initial_load con saldo %i y destino %i antes de escribir',
    async (before, after) => {
      tx.stock_levels.findFirst.mockResolvedValue({ quantity_on_hand: before });
      await expect(
        service.createAdjustmentInTransaction(tx, {
          product_id: 1,
          location_id: 2,
          type: 'initial_load',
          quantity_after: after,
        } as any),
      ).rejects.toThrow('cantidad actual 0 y una entrada positiva');
      expect(tx.inventory_adjustments.create).not.toHaveBeenCalled();
      expect(stockManager.updateStock).not.toHaveBeenCalled();
      expect(costing.calculateCostOnReceipt).not.toHaveBeenCalled();
    },
  );

  it('batch settled preserva unit_cost al crear el ajuste', async () => {
    const create = jest
      .spyOn(service, 'createAdjustment')
      .mockResolvedValue({ id: 12 } as any);
    const results = await service.batchCreateAndCompleteSettled(2, [
      {
        product_id: 1,
        type: 'initial_load',
        quantity_after: 4,
        unit_cost: 2750,
      },
    ]);
    expect(results[0].ok).toBe(true);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ unit_cost: 2750 }),
      { approvedByUserId: 9 },
    );
  });
  it('count_variance se mantiene: sin costeo de recepción y movement adjustment', async () => {
    tx.stock_levels.findFirst.mockResolvedValue({ quantity_on_hand: 3 });
    stockManager.updateStock.mockResolvedValue({
      cost_snapshot: { total_cost: 70 },
    });

    const res = await service.createAdjustmentInTransaction(tx, {
      product_id: 1,
      location_id: 2,
      type: 'count_variance',
      quantity_after: 10,
    } as any);

    expect(costing.calculateCostOnReceipt).not.toHaveBeenCalled();
    expect(stockManager.updateStock.mock.calls[0][0].movement_type).toBe(
      'adjustment',
    );
    expect(res.cost_amount).toBe(70);
  });

  it('count_variance sin stock_level sigue lanzando INV_FIND_001', async () => {
    tx.stock_levels.findFirst.mockResolvedValue(null);
    await expect(
      service.createAdjustmentInTransaction(tx, {
        product_id: 1,
        location_id: 2,
        type: 'count_variance',
        quantity_after: 1,
      } as any),
    ).rejects.toBeDefined();
  });
});

// u0-06 characterization (rule C2): pins the legacy behavior; do not edit from the unit that changes this writer.
// Keep this describe at the end of the file (see the approval-gate mock above).
describe('InventoryAdjustmentsService — u0-06 characterization', () => {
  const actualGate = jest.requireActual('../../workflows/gates/approval-gate');
  const tx: any = {
    $executeRawUnsafe: jest.fn(),
    stock_levels: { findFirst: jest.fn() },
    $queryRaw: jest.fn().mockResolvedValue([]),
    inventory_adjustments: { create: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
    inventory_batches: { findUnique: jest.fn(), update: jest.fn() },
    products: { findFirst: jest.fn() },
    product_variants: { findFirst: jest.fn() },
  };
  // The service's own (scoped) client: used by the gate lookups, by
  // createAdjustment's transaction and by approveAdjustment.
  const scoped: any = {
    withoutScope: () => ({ stores: { findFirst: async () => null } }),
    stock_levels: { findFirst: jest.fn() },
    $queryRaw: jest.fn().mockResolvedValue([]),
    // Sin filas: el control de inventario se prueba en su propio spec.
    products: { findFirst: jest.fn(), findMany: async () => [] },
    inventory_adjustments: { findUnique: jest.fn(), update: jest.fn() },
    $transaction: jest.fn(),
  };
  const stockManager = { updateStock: jest.fn() };
  const costing = { calculateCostOnReceipt: jest.fn() };
  const resolver = { resolveCostingMethod: jest.fn() };
  const eventEmitter = { emit: jest.fn() };
  let service: InventoryAdjustmentsService;

  const pendingGate = { id: 77, instance_id: 5, status: 'pending' } as any;
  const dto = (over: Record<string, any> = {}) =>
    ({
      product_id: 1,
      location_id: 2,
      type: 'count_variance',
      quantity_after: 10,
      ...over,
    }) as any;

  beforeEach(() => {
    jest.clearAllMocks();
    // Default: every gate function behaves as the real one (store without flows).
    (operationIsGoverned as jest.Mock).mockImplementation((...a: any[]) =>
      actualGate.operationIsGoverned(...a),
    );
    (enforceApproval as jest.Mock).mockImplementation((...a: any[]) =>
      actualGate.enforceApproval(...a),
    );
    (requestApproval as jest.Mock).mockImplementation((...a: any[]) =>
      actualGate.requestApproval(...a),
    );
    (consumeApproval as jest.Mock).mockImplementation((...a: any[]) =>
      actualGate.consumeApproval(...a),
    );
    service = new InventoryAdjustmentsService(
      scoped,
      stockManager as any,
      eventEmitter as any,
      {} as any,
      costing as any,
      resolver as any,
    );
    jest.spyOn(RequestContextService, 'getOrganizationId').mockReturnValue(1);
    jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(9);
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(3);
    resolver.resolveCostingMethod.mockResolvedValue('weighted_average');
    costing.calculateCostOnReceipt.mockResolvedValue({ new_cost_per_unit: 4100 });
    stockManager.updateStock.mockResolvedValue({ cost_snapshot: null });
    tx.inventory_adjustments.create.mockImplementation(async ({ data }: any) => ({
      id: 5,
      ...data,
      inventory_locations: { store_id: 3 },
    }));
    scoped.$transaction.mockImplementation(async (fn: any) => fn(tx));
  });

  describe('createAdjustmentInTransaction — writes', () => {
    it('count_variance with default options: exact adjustment row, stock movement, trigger event and result', async () => {
      tx.stock_levels.findFirst.mockResolvedValue({ quantity_on_hand: 4 });
      stockManager.updateStock.mockResolvedValue({
        cost_snapshot: { total_cost: 60 },
      });

      const res = await service.createAdjustmentInTransaction(
        tx,
        dto({ reason_code: 'R1', description: 'Conteo' }),
      );

      expect(tx.stock_levels.findFirst).toHaveBeenCalledWith({
        where: { product_id: 1, product_variant_id: null, location_id: 2 },
      });
      expect(tx.$executeRawUnsafe).not.toHaveBeenCalled();
      const created = tx.inventory_adjustments.create.mock.calls[0][0];
      expect(created.data).toEqual({
        organization_id: 1,
        product_id: 1,
        product_variant_id: null,
        location_id: 2,
        batch_id: null,
        adjustment_type: 'count_variance',
        quantity_before: 4,
        quantity_after: 10,
        quantity_change: 6,
        reason_code: 'R1',
        description: 'Conteo',
        created_by_user_id: 9,
        approved_by_user_id: null,
        approved_at: null,
        created_at: expect.any(Date),
      });
      expect(created.include).toEqual(
        expect.objectContaining({
          products: { select: { id: true, name: true, sku: true } },
        }),
      );
      expect(costing.calculateCostOnReceipt).not.toHaveBeenCalled();
      expect(stockManager.updateStock).toHaveBeenCalledTimes(1);
      expect(stockManager.updateStock).toHaveBeenCalledWith(
        {
          product_id: 1,
          variant_id: undefined,
          location_id: 2,
          quantity_change: 6,
          movement_type: 'adjustment',
          reason: 'Adjustment: count_variance - Conteo',
          user_id: 9,
          create_movement: true,
          validate_availability: false,
        },
        tx,
      );
      expect(recordTriggerEvent).toHaveBeenCalledWith(tx, 'inventory.adjusted', {
        store_id: 3,
        adjustment_id: 5,
        product_id: 1,
        location_id: 2,
        quantity_change: 6,
        adjustment_type: 'count_variance',
      });
      expect(res.adjustment).toMatchObject({
        id: 5,
        created_by_user: null,
        approved_by_user: null,
      });
      expect(res.quantity_change).toBe(6);
      expect(res.cost_amount).toBe(60);
      expect(res.adjustment_type).toBe('count_variance');
      // The in-transaction variant never emits the accounting event.
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('description missing: reason uses "No description" and the row stores null', async () => {
      tx.stock_levels.findFirst.mockResolvedValue({ quantity_on_hand: 10 });

      await service.createAdjustmentInTransaction(
        tx,
        dto({ quantity_after: 7, type: 'damage' }),
      );

      expect(
        tx.inventory_adjustments.create.mock.calls[0][0].data,
      ).toMatchObject({
        adjustment_type: 'damage',
        quantity_change: -3,
        description: null,
        reason_code: null,
      });
      expect(stockManager.updateStock.mock.calls[0][0]).toMatchObject({
        quantity_change: -3,
        reason: 'Adjustment: damage - No description',
      });
    });

    it('variant adjustment: looks up and writes the variant id; string ids are coerced to numbers', async () => {
      tx.stock_levels.findFirst.mockResolvedValue({ quantity_on_hand: 1 });

      await service.createAdjustmentInTransaction(
        tx,
        dto({ product_id: '1', product_variant_id: '22', location_id: '2' }),
      );

      expect(tx.stock_levels.findFirst).toHaveBeenCalledWith({
        where: { product_id: 1, product_variant_id: 22, location_id: 2 },
      });
      expect(
        tx.inventory_adjustments.create.mock.calls[0][0].data,
      ).toMatchObject({ product_id: 1, product_variant_id: 22, location_id: 2 });
      expect(stockManager.updateStock.mock.calls[0][0]).toMatchObject({
        product_id: 1,
        variant_id: 22,
        location_id: 2,
      });
    });

    it('options.approvedByUserId stamps approved_by_user_id and approved_at; default leaves both null', async () => {
      tx.stock_levels.findFirst.mockResolvedValue({ quantity_on_hand: 1 });

      await service.createAdjustmentInTransaction(tx, dto(), {
        approvedByUserId: 31,
      });

      expect(
        tx.inventory_adjustments.create.mock.calls[0][0].data,
      ).toMatchObject({
        approved_by_user_id: 31,
        approved_at: expect.any(Date),
        created_by_user_id: 9,
      });
    });

    it('initial_load entry: takes the advisory lock, costs the receipt and records movement_type initial', async () => {
      tx.stock_levels.findFirst.mockResolvedValue(null);
      tx.product_variants.findFirst.mockResolvedValue({ cost_price: 120 });

      const res = await service.createAdjustmentInTransaction(
        tx,
        dto({ type: 'initial_load', quantity_after: 5, product_variant_id: 8 }),
      );

      expect(tx.$executeRawUnsafe).toHaveBeenCalledWith(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        'inventory-initial:1:2:1:8',
      );
      // variant cost wins over product cost
      expect(tx.products.findFirst).not.toHaveBeenCalled();
      expect(costing.calculateCostOnReceipt).toHaveBeenCalledWith(
        {
          product_id: 1,
          variant_id: 8,
          location_id: 2,
          quantity_received: 5,
          unit_cost: 120,
          costing_method: 'weighted_average',
        },
        tx,
      );
      expect(resolver.resolveCostingMethod).toHaveBeenCalledWith(1, 3);
      expect(stockManager.updateStock.mock.calls[0][0]).toMatchObject({
        movement_type: 'initial',
        unit_cost: 4100,
        movement_unit_cost: 120,
        quantity_change: 5,
        reason: 'Adjustment: initial_load - No description',
      });
      expect(res.cost_amount).toBe(600);
    });

    it('invalid type: BadRequest with the exact message and nothing is written', async () => {
      await expect(
        service.createAdjustmentInTransaction(tx, dto({ type: 'bogus' })),
      ).rejects.toThrow('Invalid adjustment type: bogus');
      expect(tx.stock_levels.findFirst).not.toHaveBeenCalled();
      expect(tx.inventory_adjustments.create).not.toHaveBeenCalled();
      expect(stockManager.updateStock).not.toHaveBeenCalled();
      expect(recordTriggerEvent).not.toHaveBeenCalled();
    });

    it('no organization in context: INV_CONTEXT_001 before touching the transaction', async () => {
      jest
        .spyOn(RequestContextService, 'getOrganizationId')
        .mockReturnValue(undefined as any);

      await expect(
        service.createAdjustmentInTransaction(tx, dto()),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'INV_CONTEXT_001' }),
      });
      expect(tx.inventory_adjustments.create).not.toHaveBeenCalled();
    });

    it('initial_load over existing stock without fallback: throws; with initialLoadFallback becomes count_variance', async () => {
      tx.stock_levels.findFirst.mockResolvedValue({ quantity_on_hand: 5 });

      await expect(
        service.createAdjustmentInTransaction(
          tx,
          dto({ type: 'initial_load', quantity_after: 8 }),
        ),
      ).rejects.toThrow(
        'Carga inicial solo permitida con cantidad actual 0 y una entrada positiva; usa diferencia de conteo para modificar existencias.',
      );
      expect(tx.inventory_adjustments.create).not.toHaveBeenCalled();

      const res = await service.createAdjustmentInTransaction(
        tx,
        dto({ type: 'initial_load', quantity_after: 8 }),
        { initialLoadFallback: true },
      );

      expect(res.adjustment_type).toBe('count_variance');
      expect(
        tx.inventory_adjustments.create.mock.calls[0][0].data,
      ).toMatchObject({
        adjustment_type: 'count_variance',
        quantity_before: 5,
        quantity_change: 3,
      });
      expect(stockManager.updateStock.mock.calls[0][0].movement_type).toBe(
        'adjustment',
      );
      expect(costing.calculateCostOnReceipt).not.toHaveBeenCalled();
    });

    it('no stock level for a non initial_load adjustment: INV_FIND_001 and nothing written', async () => {
      tx.stock_levels.findFirst.mockResolvedValue(null);

      await expect(
        service.createAdjustmentInTransaction(tx, dto()),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'INV_FIND_001' }),
      });
      expect(tx.inventory_adjustments.create).not.toHaveBeenCalled();
      expect(stockManager.updateStock).not.toHaveBeenCalled();
    });

    it('batch adjustment: updates the batch quantity and records the batch id in row and reason', async () => {
      tx.inventory_batches.findUnique.mockResolvedValue({
        id: 40,
        product_id: 1,
        location_id: 2,
        quantity: 20,
        quantity_used: 5,
      });

      await service.createAdjustmentInTransaction(
        tx,
        dto({ batch_id: 40, quantity_after: 18, description: 'Lote' }),
      );

      expect(tx.stock_levels.findFirst).not.toHaveBeenCalled();
      expect(tx.inventory_batches.update).toHaveBeenCalledWith({
        where: { id: 40 },
        data: { quantity: 23, updated_at: expect.any(Date) },
      });
      expect(
        tx.inventory_adjustments.create.mock.calls[0][0].data,
      ).toMatchObject({
        batch_id: 40,
        quantity_before: 15,
        quantity_after: 18,
        quantity_change: 3,
      });
      expect(stockManager.updateStock.mock.calls[0][0].reason).toBe(
        'Adjustment: count_variance (Batch ID: 40) - Lote',
      );
    });

    it('batch errors: unknown batch is INV_ADJ_001, other product/location is INV_VALIDATE_001, a negative target is 400 «below used», target 0 is accepted', async () => {
      tx.inventory_batches.findUnique.mockResolvedValueOnce(null);
      await expect(
        service.createAdjustmentInTransaction(tx, dto({ batch_id: 40 })),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'INV_ADJ_001' }),
      });

      tx.inventory_batches.findUnique.mockResolvedValueOnce({
        id: 40,
        product_id: 99,
        location_id: 2,
        quantity: 20,
        quantity_used: 5,
      });
      await expect(
        service.createAdjustmentInTransaction(tx, dto({ batch_id: 40 })),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'INV_VALIDATE_001' }),
      });

      tx.inventory_batches.findUnique.mockResolvedValueOnce({
        id: 40,
        product_id: 1,
        location_id: 77,
        quantity: 20,
        quantity_used: 5,
      });
      await expect(
        service.createAdjustmentInTransaction(tx, dto({ batch_id: 40 })),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'INV_VALIDATE_001' }),
      });

      // new quantity = quantity_used + quantity_after, so only a negative
      // target reaches the «below used» branch.
      tx.inventory_batches.findUnique.mockResolvedValueOnce({
        id: 40,
        product_id: 1,
        location_id: 2,
        quantity: 20,
        quantity_used: 15,
      });
      await expect(
        service.createAdjustmentInTransaction(
          tx,
          dto({ batch_id: 40, quantity_after: -1 }),
        ),
      ).rejects.toMatchObject({
        status: 400,
        message: 'Cannot reduce batch quantity below used amount',
      });
      expect(tx.inventory_batches.update).not.toHaveBeenCalled();
      expect(tx.inventory_adjustments.create).not.toHaveBeenCalled();

      tx.inventory_batches.findUnique.mockResolvedValueOnce({
        id: 40,
        product_id: 1,
        location_id: 2,
        quantity: 20,
        quantity_used: 15,
      });
      // quantityBefore = 5; target 0 => change -5 => new quantity 15 (not below used)
      await service.createAdjustmentInTransaction(
        tx,
        dto({ batch_id: 40, quantity_after: 0 }),
      );
      expect(tx.inventory_batches.update.mock.calls[0][0].data.quantity).toBe(15);
      expect(tx.inventory_adjustments.create).toHaveBeenCalledTimes(1);
    });
  });

  describe('approval gate (workflow flows, P1.3)', () => {
    it('not governed (default): the gate is checked and no request opens; the adjustment applies', async () => {
      tx.stock_levels.findFirst.mockResolvedValue({ quantity_on_hand: 1 });

      await service.createAdjustmentInTransaction(tx, dto());

      expect(operationIsGoverned).toHaveBeenCalledWith(
        scoped,
        'inventory_adjustment.create',
      );
      expect(enforceApproval).not.toHaveBeenCalled();
      expect(requestApproval).not.toHaveBeenCalled();
      expect(tx.inventory_adjustments.create).toHaveBeenCalledTimes(1);
    });

    it('initial_load is never held: the governed check is not even asked', async () => {
      tx.stock_levels.findFirst.mockResolvedValue({ quantity_on_hand: 0 });

      await service.createAdjustmentInTransaction(
        tx,
        dto({ type: 'initial_load', quantity_after: 3 }),
      );

      expect(operationIsGoverned).not.toHaveBeenCalled();
      expect(enforceApproval).not.toHaveBeenCalled();
    });

    it('governed + pending: 409 thrown, nothing is written and the approval is not consumed', async () => {
      (operationIsGoverned as jest.Mock).mockResolvedValue(true);
      scoped.stock_levels.findFirst.mockResolvedValue({ quantity_on_hand: 4 });
      scoped.products.findFirst.mockResolvedValue({ name: 'Cafe' });
      (enforceApproval as jest.Mock).mockRejectedValue(
        Object.assign(new Error('Pendiente'), { status: 409 }),
      );

      await expect(
        service.createAdjustmentInTransaction(tx, dto({ description: 'Merma' })),
      ).rejects.toThrow('Pendiente');

      expect(scoped.stock_levels.findFirst).toHaveBeenCalledWith({
        where: { product_id: 1, product_variant_id: null, location_id: 2 },
        select: { quantity_on_hand: true },
      });
      expect(enforceApproval).toHaveBeenCalledWith(scoped, {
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
          reason: 'Merma',
        },
        request: { method: 'createAdjustment', args: [dto({ description: 'Merma' })] },
      });
      expect(consumeApproval).not.toHaveBeenCalled();
      expect(tx.inventory_adjustments.create).not.toHaveBeenCalled();
      expect(stockManager.updateStock).not.toHaveBeenCalled();
      expect(recordTriggerEvent).not.toHaveBeenCalled();
    });

    it('governed + approved: the approval is consumed in the same transaction handle, then the adjustment applies', async () => {
      const approved = { status: 'approved', gate: { id: 77 } } as any;
      (operationIsGoverned as jest.Mock).mockResolvedValue(true);
      scoped.stock_levels.findFirst.mockResolvedValue({ quantity_on_hand: 4 });
      scoped.products.findFirst.mockResolvedValue(null);
      (enforceApproval as jest.Mock).mockResolvedValue(approved);
      (consumeApproval as jest.Mock).mockResolvedValue(undefined);
      tx.stock_levels.findFirst.mockResolvedValue({ quantity_on_hand: 4 });

      await service.createAdjustmentInTransaction(tx, dto());

      expect(
        (enforceApproval as jest.Mock).mock.calls[0][1].context.product_name,
      ).toBeNull();
      expect(consumeApproval).toHaveBeenCalledWith(tx, approved);
      expect(tx.inventory_adjustments.create).toHaveBeenCalledTimes(1);
    });

    it('governed but no stock record: no request opens (the service rejects with INV_FIND_001 on its own)', async () => {
      (operationIsGoverned as jest.Mock).mockResolvedValue(true);
      scoped.stock_levels.findFirst.mockResolvedValue(null);
      tx.stock_levels.findFirst.mockResolvedValue(null);

      await expect(
        service.createAdjustmentInTransaction(tx, dto()),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'INV_FIND_001' }),
      });
      expect(enforceApproval).not.toHaveBeenCalled();
    });

    it('options.approval skips the gate lookup and is the decision consumed', async () => {
      const decision = { status: 'approved', gate: { id: 12 } } as any;
      (consumeApproval as jest.Mock).mockResolvedValue(undefined);
      tx.stock_levels.findFirst.mockResolvedValue({ quantity_on_hand: 4 });

      await service.createAdjustmentInTransaction(tx, dto(), {
        approval: decision,
      });

      expect(operationIsGoverned).not.toHaveBeenCalled();
      expect(enforceApproval).not.toHaveBeenCalled();
      expect(consumeApproval).toHaveBeenCalledWith(tx, decision);
    });

    it('initial_load falling back to count_variance over a governed operation is refused with the exact message', async () => {
      tx.stock_levels.findFirst.mockResolvedValue({ quantity_on_hand: 5 });
      // first call: adjustmentGateInput (initial_load => not asked); then the fallback check
      (operationIsGoverned as jest.Mock).mockResolvedValue(true);

      await expect(
        service.createAdjustmentInTransaction(
          tx,
          dto({ type: 'initial_load', quantity_after: 8 }),
          { initialLoadFallback: true },
        ),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          error_code: 'WORKFLOW_APPROVAL_REQUIRED',
          message:
            'El stock cambió mientras se aplicaba la carga inicial: la diferencia de 3 unidades necesita aprobación (Inventario: ajuste). Regístrala desde Ajustes de Stock para pedir la aprobación.',
        }),
      });
      expect(operationIsGoverned).toHaveBeenCalledWith(
        scoped,
        'inventory_adjustment.create',
        3,
      );
      expect(tx.inventory_adjustments.create).not.toHaveBeenCalled();
    });

    it('requestAdjustmentApprovals: free items give free decisions; a pending item throws via enforceApproval and nothing else runs', async () => {
      await expect(
        service.requestAdjustmentApprovals([dto(), dto({ product_id: 2 })]),
      ).resolves.toEqual([{ status: 'free' }, { status: 'free' }]);
      expect(requestApproval).not.toHaveBeenCalled();

      (operationIsGoverned as jest.Mock).mockResolvedValue(true);
      scoped.stock_levels.findFirst.mockResolvedValue({ quantity_on_hand: 4 });
      scoped.products.findFirst.mockResolvedValue({ name: 'Cafe' });
      (requestApproval as jest.Mock).mockResolvedValue({
        status: 'pending',
        gate: pendingGate,
      });
      (enforceApproval as jest.Mock).mockRejectedValue(new Error('409'));

      await expect(
        service.requestAdjustmentApprovals([dto()]),
      ).rejects.toThrow('409');
      expect(requestApproval).toHaveBeenCalledTimes(1);
      expect(enforceApproval).toHaveBeenCalledTimes(1);
    });
  });

  describe('createAdjustment (own transaction)', () => {
    it('default options: gate first, transaction with timeouts, approval passed through, event emitted after commit', async () => {
      tx.stock_levels.findFirst.mockResolvedValue({ quantity_on_hand: 4 });
      stockManager.updateStock.mockResolvedValue({
        cost_snapshot: { total_cost: -25 },
      });

      const adjustment = await service.createAdjustment(dto());

      expect(scoped.$transaction).toHaveBeenCalledWith(expect.any(Function), {
        timeout: 30_000,
        maxWait: 10_000,
      });
      expect(operationIsGoverned).toHaveBeenCalledTimes(1);
      expect(consumeApproval).toHaveBeenCalledWith(tx, { status: 'free' });
      expect(adjustment.id).toBe(5);
      expect(eventEmitter.emit).toHaveBeenCalledWith('inventory.adjusted', {
        adjustment_id: 5,
        organization_id: 1,
        store_id: 3,
        adjustment_type: 'count_variance',
        quantity_change: 6,
        cost_amount: 25,
        user_id: 9,
      });
    });

    it('zero cost: no accounting event is emitted', async () => {
      tx.stock_levels.findFirst.mockResolvedValue({ quantity_on_hand: 4 });

      await service.createAdjustment(dto());

      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('governed + pending: 409 before opening the transaction; no write, no event', async () => {
      (operationIsGoverned as jest.Mock).mockResolvedValue(true);
      scoped.stock_levels.findFirst.mockResolvedValue({ quantity_on_hand: 4 });
      scoped.products.findFirst.mockResolvedValue({ name: 'Cafe' });
      (enforceApproval as jest.Mock).mockRejectedValue(new Error('Pendiente'));

      await expect(service.createAdjustment(dto())).rejects.toThrow('Pendiente');

      expect(scoped.$transaction).not.toHaveBeenCalled();
      expect(tx.inventory_adjustments.create).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('options.approvedByUserId travels to the row', async () => {
      tx.stock_levels.findFirst.mockResolvedValue({ quantity_on_hand: 4 });

      await service.createAdjustment(dto(), { approvedByUserId: 31 });

      expect(
        tx.inventory_adjustments.create.mock.calls[0][0].data,
      ).toMatchObject({ approved_by_user_id: 31 });
    });
  });

  describe('batch helpers and approveAdjustment', () => {
    it('batchCreateAndCompleteSettled: default options pass only approvedByUserId; fallback flag is forwarded when asked; failures are settled per item', async () => {
      const create = jest
        .spyOn(service, 'createAdjustment')
        .mockResolvedValueOnce({ id: 1 } as any)
        .mockRejectedValueOnce(new Error('falló'))
        .mockResolvedValueOnce({ id: 3 } as any);

      const items = [
        { product_id: 1, type: 'damage', quantity_after: 1, description: 'a' },
        { product_id: 2, type: 'loss', quantity_after: 2 },
        { product_id: 3, type: 'theft', quantity_after: 3, batch_id: 4 },
      ];
      const out = await service.batchCreateAndCompleteSettled(2, items, {
        initialLoadFallback: true,
      });

      expect(out).toEqual([
        { index: 0, ok: true, adjustment: { id: 1 } },
        { index: 1, ok: false, error: expect.objectContaining({ message: 'falló' }) },
        { index: 2, ok: true, adjustment: { id: 3 } },
      ]);
      expect(create.mock.calls[0]).toEqual([
        {
          product_id: 1,
          product_variant_id: undefined,
          location_id: 2,
          batch_id: undefined,
          type: 'damage',
          quantity_after: 1,
          unit_cost: undefined,
          reason_code: undefined,
          description: 'a',
        },
        { approvedByUserId: 9, initialLoadFallback: true },
      ]);
      expect(create.mock.calls[2][0]).toMatchObject({ batch_id: 4 });

      create.mockResolvedValue({ id: 9 } as any);
      await service.batchCreateAndCompleteSettled(2, [items[0]]);
      expect(create.mock.calls[3][1]).toEqual({ approvedByUserId: 9 });
    });

    it('batchCreateAndComplete rethrows the first failure but keeps the already applied ones; returns adjustments when all pass', async () => {
      const boom = new Error('boom');
      const create = jest
        .spyOn(service, 'createAdjustment')
        .mockResolvedValueOnce({ id: 1 } as any)
        .mockRejectedValueOnce(boom)
        .mockResolvedValueOnce({ id: 3 } as any);
      const items = [1, 2, 3].map((id) => ({
        product_id: id,
        type: 'damage',
        quantity_after: 1,
      }));

      await expect(service.batchCreateAndComplete(2, items)).rejects.toBe(boom);
      // no short-circuit: every item was attempted (legacy non-atomic batch)
      expect(create).toHaveBeenCalledTimes(3);

      create.mockReset();
      create.mockResolvedValue({ id: 7 } as any);
      await expect(
        service.batchCreateAndComplete(2, items.slice(0, 2)),
      ).resolves.toEqual([{ id: 7 }, { id: 7 }]);
    });

    it('batchCreateAdjustments creates drafts without approvedByUserId and stops at the first error', async () => {
      const create = jest
        .spyOn(service, 'createAdjustment')
        .mockResolvedValueOnce({ id: 1 } as any)
        .mockRejectedValueOnce(new Error('x'));

      await expect(
        service.batchCreateAdjustments(2, [
          { product_id: 1, type: 'damage', quantity_after: 1 },
          { product_id: 2, type: 'damage', quantity_after: 1 },
          { product_id: 3, type: 'damage', quantity_after: 1 },
        ]),
      ).rejects.toThrow('x');
      expect(create).toHaveBeenCalledTimes(2);
      expect(create.mock.calls[0]).toHaveLength(1);
    });

    it('approveAdjustment: stamps approver from context and approved_at; fallback to explicit approver', async () => {
      scoped.inventory_adjustments.findUnique.mockResolvedValue({
        id: 5,
        approved_by_user_id: null,
        approved_at: null,
      });
      scoped.inventory_adjustments.update.mockResolvedValue({ id: 5 });

      await service.approveAdjustment(5);
      expect(scoped.inventory_adjustments.update).toHaveBeenCalledWith({
        where: { id: 5 },
        data: { approved_by_user_id: 9, approved_at: expect.any(Date) },
        include: expect.any(Object),
      });

      await service.approveAdjustment(5, 44);
      expect(
        scoped.inventory_adjustments.update.mock.calls[1][0].data
          .approved_by_user_id,
      ).toBe(44);
    });

    // I8: lo que dicen las pantallas de ajustes depende de esto. Guardar mueve
    // las existencias se apruebe o no; aprobar no las mueve; borrar las devuelve.
    it('existencias: 68 → 100 al guardar con y sin aprobar, aprobar no mueve nada y borrar devuelve a 68', async () => {
      let stock = 68;
      let row: any = null;
      const level = async () => ({ quantity_on_hand: stock, quantity_reserved: 0, quantity_available: stock });
      tx.stock_levels.findFirst.mockImplementation(level);
      scoped.stock_levels.findFirst.mockImplementation(level);
      tx.products.findFirst.mockResolvedValue({ id: 1, cost_price: 0 });
      stockManager.updateStock.mockImplementation(async ({ quantity_change }: any) => {
        stock += quantity_change;
        return { cost_snapshot: null };
      });
      tx.inventory_adjustments.create.mockImplementation(async ({ data }: any) => {
        row = { id: 5, ...data, inventory_locations: { store_id: 3 } };
        return row;
      });
      tx.inventory_adjustments.delete = jest.fn();
      scoped.inventory_adjustments.findUnique.mockImplementation(async () => row);
      const items = [{ product_id: 1, type: 'count_variance', quantity_after: 100 }];

      await service.batchCreateAdjustments(2, items);
      expect(stock).toBe(100);
      expect(row.approved_at).toBeNull();

      await service.deleteAdjustment(5);
      expect(stock).toBe(68);

      await service.batchCreateAdjustments(2, items);
      scoped.inventory_adjustments.update.mockResolvedValue(row);
      await service.approveAdjustment(5);
      expect(stock).toBe(100);

      stock = 68;
      await service.batchCreateAndComplete(2, items);
      expect(stock).toBe(100);
      expect(row.approved_at).toEqual(expect.any(Date));
      expect(stockManager.updateStock).toHaveBeenCalledTimes(4);
    });

    it('approveAdjustment: unknown id is INV_ADJ_001; already approved is Conflict and writes nothing', async () => {
      scoped.inventory_adjustments.findUnique.mockResolvedValueOnce(null);
      await expect(service.approveAdjustment(5)).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'INV_ADJ_001' }),
      });

      scoped.inventory_adjustments.findUnique.mockResolvedValueOnce({
        id: 5,
        approved_by_user_id: null,
        approved_at: new Date(),
      });
      await expect(service.approveAdjustment(5)).rejects.toThrow(
        'Adjustment already approved',
      );
      expect(scoped.inventory_adjustments.update).not.toHaveBeenCalled();
    });
  });
});
