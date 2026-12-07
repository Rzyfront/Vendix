import { ForbiddenException } from '@nestjs/common';
import {
  BATCH_DOCUMENT_COST_PERMISSION,
  ManufacturingBatchDocumentService,
  canSeeBatchDocumentCosts,
} from './manufacturing-batch-document.service';
import { batchDocumentWatermark } from './manufacturing-batch-document.builder';

/**
 * QUI-1011 — documentación del lote de una orden de producción: datos del
 * negocio y la planta, lote y fechas, producto planeado vs real, insumos
 * teóricos vs consumidos (lo descontado del inventario), entregas y costos,
 * estos últimos solo para quien gobierna los costos de manufactura.
 */
describe('ManufacturingBatchDocumentService', () => {
  const completedOrder = () => ({
    id: 7,
    store_id: 3,
    product_id: 50,
    product_variant_id: null,
    recipe_id: 20,
    plant_id: 4,
    location_id: null,
    batch_id: 90,
    created_by: 11,
    order_number: 'OP-000007',
    status: 'completed',
    planned_qty: '100',
    produced_qty: '96',
    planned_cost: '200000',
    actual_cost: '210000',
    unit_cost: '2187.5',
    notes: '  Lote de prueba sanitaria ',
    created_at: new Date('2026-12-01T14:00:00Z'),
    started_at: new Date('2026-12-02T13:30:00Z'),
    produced_at: new Date('2026-12-02T21:00:00Z'),
    due_date: new Date('2026-12-03T00:00:00Z'),
    product: { id: 50, name: 'Salsa de tomate' },
    plant: { id: 4, name: 'Planta norte', is_active: true },
    lines: [
      {
        component_product_id: 60,
        uom_id: 1,
        planned_qty: '40',
        consumed_qty: '42.5',
        unit_cost: '3000',
        total_cost: '127500',
        component_product: { id: 60, name: 'Tomate', sku: 'TOM-1', stock_unit: 'kg' },
      },
      {
        component_product_id: 61,
        uom_id: null,
        planned_qty: '2',
        consumed_qty: '2',
        unit_cost: null,
        total_cost: null,
        component_product: { id: 61, name: 'Sal', sku: null, stock_unit: 'g' },
      },
    ],
  });

  let order: ReturnType<typeof completedOrder>;
  let prisma: any;
  let s3: { downloadImage: jest.Mock };
  let orders: { findOne: jest.Mock };
  let service: ManufacturingBatchDocumentService;

  beforeEach(() => {
    order = completedOrder();
    prisma = {
      stores: {
        findUnique: jest.fn().mockResolvedValue({
          name: 'Tienda centro',
          organizations: {
            name: 'Salsas SAS',
            legal_name: 'Salsas del Caribe SAS',
            tax_id: '900123456-7',
            phone: '3001234567',
            email: 'planta@salsas.co',
            logo_url: 'logos/salsas.png',
            addresses: [{ address_line1: 'Calle 1 # 2-3', city: 'Riohacha' }],
          },
        }),
      },
      products: {
        findFirst: jest.fn().mockResolvedValue({ name: 'Salsa de tomate', sku: 'SAL-500', stock_unit: 'und' }),
      },
      product_variants: { findFirst: jest.fn() },
      recipes: {
        findFirst: jest.fn().mockResolvedValue({ code: 'F-SALSA', version: 3, yield_unit: 'und' }),
      },
      manufacturing_plants: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ name: 'Planta norte', input_location_id: 1, output_location_id: 2 }),
      },
      inventory_batches: {
        findFirst: jest.fn().mockResolvedValue({
          batch_number: 'L-2026-12-02',
          manufacturing_date: new Date('2026-12-02T00:00:00Z'),
          expiration_date: new Date('2027-03-02T00:00:00Z'),
        }),
      },
      production_order_outputs: {
        findMany: jest.fn().mockResolvedValue([
          { produced_at: new Date('2026-12-02T18:00:00Z'), produced_qty: '50', actual_cost: '105000' },
          { produced_at: new Date('2026-12-02T21:00:00Z'), produced_qty: '46', actual_cost: '105000' },
        ]),
      },
      users: { findFirst: jest.fn().mockResolvedValue({ first_name: 'Ana', last_name: 'Pérez' }) },
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({ settings: {}, stores: { timezone: 'America/Bogota' } }),
      },
      inventory_locations: {
        findMany: jest.fn().mockResolvedValue([
          { id: 1, name: 'Bodega insumos' },
          { id: 2, name: 'Bodega terminado' },
        ]),
      },
      units_of_measure: { findMany: jest.fn().mockResolvedValue([{ id: 1, code: 'kg' }]) },
    };
    s3 = { downloadImage: jest.fn().mockResolvedValue(undefined) };
    orders = { findOne: jest.fn().mockImplementation(async () => ({ ...order, can_restart: false })) };
    service = new ManufacturingBatchDocumentService(prisma, s3 as any, orders as any);
  });

  it('a finished order carries business, plant, lot, dates, product, formula inputs and costs', async () => {
    const data = await service.buildData(7, true);

    expect(orders.findOne).toHaveBeenCalledWith(7);
    expect(data).toMatchObject({
      company_name: 'Salsas del Caribe SAS',
      company_nit: '900123456-7',
      company_address: 'Calle 1 # 2-3, Riohacha',
      store_name: 'Tienda centro',
      plant_name: 'Planta norte',
      input_location_name: 'Bodega insumos',
      output_location_name: 'Bodega terminado',
      order_number: 'OP-000007',
      status: 'completed',
      batch_number: 'L-2026-12-02',
      manufacturing_date: '02/12/2026',
      expiration_date: '02/03/2027',
      due_date: '03/12/2026',
      product_name: 'Salsa de tomate',
      product_sku: 'SAL-500',
      product_unit: 'und',
      planned_qty: 100,
      produced_qty: 96,
      formula_label: 'F-SALSA · versión 3',
      show_costs: true,
      planned_cost: 200000,
      actual_cost: 210000,
      unit_cost: 2187.5,
      created_by_name: 'Ana Pérez',
      notes: 'Lote de prueba sanitaria',
    });
    // Dates in the store timezone (Bogotá, UTC−5).
    expect(data.started_at).toMatch(/^02\/12\/2026 08:30/);
    expect(data.produced_at).toMatch(/^02\/12\/2026 04:00/);
    // Real = what was deducted from inventory (consumed_qty), unit from the line UoM or the stock unit.
    expect(data.lines).toEqual([
      {
        name: 'Tomate',
        sku: 'TOM-1',
        unit: 'kg',
        planned_qty: 40,
        consumed_qty: 42.5,
        lot: null,
        unit_cost: 3000,
        total_cost: 127500,
      },
      {
        name: 'Sal',
        sku: null,
        unit: 'g',
        planned_qty: 2,
        consumed_qty: 2,
        lot: null,
        unit_cost: null,
        total_cost: null,
      },
    ]);
    expect(data.outputs).toHaveLength(2);
    expect(data.outputs[0]).toMatchObject({ produced_qty: 50, actual_cost: 105000 });
    expect(s3.downloadImage).toHaveBeenCalledWith('logos/salsas.png');
  });

  it('a user without cost access gets the same document with every money value removed', async () => {
    const data = await service.buildData(7, false);

    expect(data.show_costs).toBe(false);
    expect(data.planned_cost).toBeNull();
    expect(data.actual_cost).toBeNull();
    expect(data.unit_cost).toBeNull();
    expect(data.lines.every((l) => l.unit_cost === null && l.total_cost === null)).toBe(true);
    expect(data.outputs.every((o) => o.actual_cost === null)).toBe(true);
    // Quantities stay.
    expect(data.lines[0].consumed_qty).toBe(42.5);
  });

  it('generate decides cost access from the requesting user and returns a PDF named after the order', async () => {
    const spy = jest.spyOn(service, 'buildData');

    const withCosts = await service.generate(7, {
      roles: ['manager'],
      permissions: [{ name: BATCH_DOCUMENT_COST_PERMISSION, status: 'active' }],
    });
    const withoutCosts = await service.generate(7, {
      roles: ['production_operator'],
      permissions: [{ name: 'store:manufacturing:orders:read', status: 'active' }],
    });

    expect(spy).toHaveBeenNthCalledWith(1, 7, true);
    expect(spy).toHaveBeenNthCalledWith(2, 7, false);
    expect(withCosts.filename).toBe('documentacion-lote-OP-000007.pdf');
    expect(withCosts.buffer.subarray(0, 4).toString()).toBe('%PDF');
    expect(withoutCosts.buffer.subarray(0, 4).toString()).toBe('%PDF');
  });

  it('an unfinished order without lot, plant or creator still prints', async () => {
    order = {
      ...completedOrder(),
      status: 'in_progress',
      batch_id: null,
      plant_id: null,
      created_by: null,
      produced_qty: null,
      produced_at: null,
      notes: null,
    } as any;

    const data = await service.buildData(7, true);
    const pdf = await service.generate(7, { roles: ['super_admin'] });

    expect(data.batch_number).toBeUndefined();
    expect(data.plant_name).toBe('Planta norte'); // from the order relation
    expect(data.produced_qty).toBe(0);
    expect(data.created_by_name).toBeUndefined();
    expect(prisma.inventory_batches.findFirst).not.toHaveBeenCalled();
    expect(pdf.buffer.subarray(0, 4).toString()).toBe('%PDF');
  });

  it('an order the user cannot reach (other plant) is never printed', async () => {
    orders.findOne.mockRejectedValue(new ForbiddenException());

    await expect(service.generate(9, { roles: ['owner'] })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(prisma.stores.findUnique).not.toHaveBeenCalled();
  });

  it('a logo that cannot be downloaded never blocks the document', async () => {
    s3.downloadImage.mockRejectedValue(new Error('S3 down'));

    const data = await service.buildData(7, true);

    expect(data.company_logo_buffer).toBeUndefined();
  });
});

describe('canSeeBatchDocumentCosts', () => {
  it('only super admins and users with the manufacturing cost permission see costs', () => {
    expect(canSeeBatchDocumentCosts({ roles: ['super_admin'] })).toBe(true);
    expect(
      canSeeBatchDocumentCosts({
        permissions: [{ name: BATCH_DOCUMENT_COST_PERMISSION, status: 'active' }],
      }),
    ).toBe(true);
    expect(
      canSeeBatchDocumentCosts({
        permissions: [{ name: BATCH_DOCUMENT_COST_PERMISSION, status: 'inactive' }],
      }),
    ).toBe(false);
    expect(
      canSeeBatchDocumentCosts({
        permissions: [{ name: 'store:manufacturing:orders:read', status: 'active' }],
      }),
    ).toBe(false);
    expect(canSeeBatchDocumentCosts(undefined)).toBe(false);
  });
});

describe('batchDocumentWatermark', () => {
  it('marks every unfinished order and leaves a completed one clean', () => {
    expect(batchDocumentWatermark('completed')).toBeNull();
    expect(batchDocumentWatermark('draft')).toBe('BORRADOR');
    expect(batchDocumentWatermark('released')).toBe('EN PROCESO');
    expect(batchDocumentWatermark('in_progress')).toBe('EN PROCESO');
    expect(batchDocumentWatermark('partially_completed')).toBe('EN PROCESO');
    expect(batchDocumentWatermark('cancelled')).toBe('CANCELADA');
  });
});
