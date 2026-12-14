import { InventoryAdjustmentsBulkService } from './inventory-adjustments-bulk.service';
import { RequestContextService } from '@common/context/request-context.service';

/**
 * Importador universal (u3-05, §5.3.2): `applyParsedRows` aplica filas YA
 * parseadas con la misma validación y los mismos recibos por fila que la
 * confirmación por sesión, devuelve el id del ajuste de cada fila y, con
 * `emit_accounting: false` (D17 «sin asiento»), no anuncia el ajuste a
 * contabilidad. Movido desde el WIP de f0-10: la caracterización de u0-06
 * (`inventory-adjustments-bulk.service.spec.ts`) no se edita.
 */
describe('InventoryAdjustmentsBulkService.applyParsedRows', () => {
  const mockPrisma: any = {
    products: { findMany: jest.fn(), findFirst: jest.fn(), create: jest.fn() },
    product_variants: { findMany: jest.fn(), findFirst: jest.fn() },
    stock_levels: { findMany: jest.fn() },
    $transaction: jest.fn(),
    $executeRawUnsafe: jest.fn(),
    audit_logs: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      create: jest.fn(),
    },
  };
  const mockSku = { next: jest.fn() };
  const mockAdjustments = {
    batchCreateAndCompleteSettled: jest.fn(),
    createAdjustmentInTransaction: jest.fn(),
    emitInventoryAdjusted: jest.fn(),
  };
  const mockS3 = {
    uploadFile: jest.fn(),
    downloadImage: jest.fn(),
    deleteFile: jest.fn(),
  };
  let service: InventoryAdjustmentsBulkService;
  let receipts: Map<string, any>;
  let lockTail: Promise<void>;

  const dto: any = { location_id: 7 };

  beforeEach(() => {
    jest.resetAllMocks();
    service = new InventoryAdjustmentsBulkService(
      mockPrisma as any,
      mockAdjustments as any,
      mockS3 as any,
      mockSku as any,
    );
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 3 } as any);
    jest.spyOn(RequestContextService, 'getOrganizationId').mockReturnValue(1);
    jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(9);
    receipts = new Map();
    lockTail = Promise.resolve();
    mockPrisma.audit_logs.findMany.mockImplementation(async ({ where }: any) =>
      [...receipts.values()].filter((r) =>
        where.request_id.in.includes(r.request_id),
      ),
    );
    mockPrisma.audit_logs.findFirst.mockImplementation(
      async ({ where }: any) => receipts.get(where.request_id) ?? null,
    );
    mockPrisma.audit_logs.create.mockImplementation(async ({ data }: any) => {
      receipts.set(data.request_id, data);
      return data;
    });

    mockPrisma.products.findMany.mockResolvedValue([]);
    mockPrisma.product_variants.findMany.mockResolvedValue([]);
    mockPrisma.stock_levels.findMany.mockResolvedValue([]);
    mockPrisma.$transaction.mockImplementation(async (fn: any) => {
      let release: (() => void) | undefined;
      const tx = {
        ...mockPrisma,
        $executeRawUnsafe: jest.fn(async () => {
          if (release) return;
          const previous = lockTail;
          lockTail = new Promise<void>((resolve) => {
            release = resolve;
          });
          await previous;
        }),
      };
      try {
        return await fn(tx);
      } finally {
        release?.();
      }
    });
    mockPrisma.products.findFirst.mockResolvedValue(null);
    mockPrisma.product_variants.findFirst.mockResolvedValue(null);
    mockPrisma.products.create.mockResolvedValue({ id: 900 });
    mockSku.next.mockResolvedValue('CI-3-000001');
    mockAdjustments.createAdjustmentInTransaction.mockImplementation(
      async (_tx: any, data: any) => ({
        adjustment: { id: 700, ...data },
        quantity_change: data.quantity_after,
        cost_amount: data.quantity_after * (data.unit_cost ?? 0),
        adjustment_type: data.type,
      }),
    );
    mockAdjustments.batchCreateAndCompleteSettled.mockImplementation(
      async (_l: number, items: any[]) =>
        items.map((_, index) => ({ index, ok: true })),
    );
  });

  const cafe = () => {
    mockPrisma.products.findMany.mockResolvedValue([
      { id: 1, name: 'Cafe', sku: 'CAFE', track_inventory: true, product_variants: [] },
    ]);
    mockPrisma.stock_levels.findMany.mockResolvedValue([
      { product_id: 1, product_variant_id: null, quantity_on_hand: 4 },
    ]);
  };

  it('aplica filas ya parseadas con recibo por fila y devuelve el id del ajuste', async () => {
    cafe();
    const res = await service.applyParsedRows(
      [{ __row_number: 14, sku: 'CAFE', quantity_after: 10 }],
      { ...dto, adjustment_type: 'count_variance' },
      'import:run-1',
    );
    expect(res.results).toEqual([
      expect.objectContaining({
        row_number: 14,
        status: 'success',
        quantity_before: 4,
        quantity_after: 10,
        quantity_change: 6,
        adjustment_id: 700,
      }),
    ]);
    expect(mockAdjustments.createAdjustmentInTransaction).toHaveBeenCalledTimes(1);
    expect(receipts.has('bulk-adjustments:import:run-1:14')).toBe(true);
  });

  it('la confirmación vieja por sesión no agrega adjustment_id a su resultado ni a su recibo', async () => {
    cafe();
    const res = await (service as any).processRows(
      [{ __row_number: 14, sku: 'CAFE', quantity_after: 10 }],
      { ...dto, adjustment_type: 'count_variance' },
      1,
      0,
      'legacy-session',
    );
    expect(mockAdjustments.createAdjustmentInTransaction).toHaveBeenCalledTimes(1);
    expect(res.results[0]).toEqual(expect.objectContaining({ status: 'success', quantity_after: 10 }));
    expect(res.results[0]).not.toHaveProperty('adjustment_id');
    const receipt = receipts.get('bulk-adjustments:legacy-session:14');
    // The receipt's row (`new_values`) stays as before; `metadata.adjustment_id`
    // was already there in the legacy path.
    expect(receipt?.new_values).toBeDefined();
    expect(receipt.new_values).not.toHaveProperty('adjustment_id');
  });

  it('reintento de la misma sesión no vuelve a mover stock y conserva el id', async () => {
    cafe();
    const rows = [{ __row_number: 14, sku: 'CAFE', quantity_after: 10 }];
    await service.applyParsedRows(rows, dto, 'import:run-1');
    const again = await service.applyParsedRows(rows, dto, 'import:run-1');
    expect(mockAdjustments.createAdjustmentInTransaction).toHaveBeenCalledTimes(1);
    expect(again.results[0]).toEqual(expect.objectContaining({ adjustment_id: 700 }));
  });

  it('sin filas no escribe y más de 10000 filas se rechaza', async () => {
    const empty = await service.applyParsedRows([], dto, 'import:run-1');
    expect(empty).toEqual(
      expect.objectContaining({ total_processed: 0, results: [] }),
    );
    const many = Array.from({ length: 10001 }, (_, i) => ({
      __row_number: i + 2,
      sku: `SKU-${i}`,
      quantity_after: 1,
    }));
    await expect(service.applyParsedRows(many, dto, 'import:run-1')).rejects.toBeDefined();
    expect(mockAdjustments.createAdjustmentInTransaction).not.toHaveBeenCalled();
  });

  it('sin session_id (vacío o en blanco) se rechaza y no escribe: nunca cae en la rama por lotes', async () => {
    cafe();
    const rows = [{ __row_number: 14, sku: 'CAFE', quantity_after: 10 }];
    for (const session of ['', '   ']) {
      await expect(
        service.applyParsedRows(rows, dto, session, { emit_accounting: false }),
      ).rejects.toThrow('applyParsedRows requires a session_id');
    }
    expect(mockAdjustments.batchCreateAndCompleteSettled).not.toHaveBeenCalled();
    expect(mockAdjustments.createAdjustmentInTransaction).not.toHaveBeenCalled();
  });

  it('por defecto anuncia el ajuste a contabilidad tras el commit (igual que la vía vieja)', async () => {
    cafe();
    await service.applyParsedRows(
      [{ __row_number: 2, sku: 'CAFE', quantity_after: 10 }],
      dto,
      'import:run-2',
    );
    expect(mockAdjustments.emitInventoryAdjusted).toHaveBeenCalledTimes(1);
    expect(mockAdjustments.emitInventoryAdjusted).toHaveBeenCalledWith(
      expect.objectContaining({ adjustment: expect.objectContaining({ id: 700 }) }),
      1,
      9,
    );
  });

  it('emit_accounting: false (D17 «sin asiento») escribe el ajuste pero no lo anuncia', async () => {
    cafe();
    const res = await service.applyParsedRows(
      [{ __row_number: 2, sku: 'CAFE', quantity_after: 10 }],
      dto,
      'import:run-3',
      { emit_accounting: false },
    );
    expect(res.results[0]).toEqual(
      expect.objectContaining({ status: 'success', adjustment_id: 700 }),
    );
    expect(mockAdjustments.createAdjustmentInTransaction).toHaveBeenCalledTimes(1);
    expect(mockAdjustments.emitInventoryAdjusted).not.toHaveBeenCalled();
  });

  it('emit_accounting: false tampoco anuncia la carga inicial de un producto nuevo', async () => {
    const res = await service.applyParsedRows(
      [{ __row_number: 2, name: 'Té verde', quantity_after: 5, unit_cost: 1200 }],
      { ...dto, initial_load_ack: true },
      'import:run-4',
      { emit_accounting: false },
    );
    expect(res.results[0]).toEqual(expect.objectContaining({ action: 'created' }));
    expect(mockAdjustments.createAdjustmentInTransaction).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ type: 'initial_load', quantity_after: 5 }),
      expect.anything(),
    );
    expect(mockAdjustments.emitInventoryAdjusted).not.toHaveBeenCalled();
  });
});
