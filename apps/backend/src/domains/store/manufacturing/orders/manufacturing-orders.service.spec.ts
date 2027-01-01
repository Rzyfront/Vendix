import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { ManufacturingOrdersService } from './manufacturing-orders.service';
import { productionSiteWhere } from '../../production/production-site.util';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';

type Row = Record<string, any>;

describe('ManufacturingOrdersService', () => {
  let prisma: any;
  let tx: any;
  let production: {
    assertProductionSession: jest.Mock;
    complete: jest.Mock;
    computeComponentRequirements: jest.Mock;
    restart: jest.Mock;
    canRestart: jest.Mock;
  };
  let formulas: { calculateCost: jest.Mock };
  let settings: { get: jest.Mock };
  let sequences: { next: jest.Mock };
  let stockLevelManager: { getDefaultLocationForProduct: jest.Mock };
  let plants: { resolveForOrder: jest.Mock };
  let service: ManufacturingOrdersService;
  let order: Row;

  const baseOrder = (over: Row = {}): Row => ({
    id: 1,
    store_id: 1,
    product_id: 50,
    recipe_id: 7,
    order_number: 'OP-000001',
    status: 'draft',
    planned_qty: new Prisma.Decimal(10),
    produced_qty: null,
    actual_cost: null,
    batch_id: null,
    location_id: null,
    product: { id: 50, name: 'Mesa comedor' },
    recipe: { id: 7, code: 'F-1', version: 1 },
    lines: [
      { component_product_id: 99, component_product: { name: 'Madera' } },
    ],
    ...over,
  });

  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, organization_id: 1, user_id: 42 } as any);

    order = baseOrder();
    tx = {
      production_orders: {
        create: jest.fn().mockResolvedValue({ id: 1 }),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      production_order_lines: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(),
        update: jest.fn(),
        deleteMany: jest.fn(),
        createMany: jest.fn(),
      },
      inventory_batches: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 321 }),
        update: jest.fn(),
      },
    };
    prisma = {
      production_orders: {
        findFirst: jest.fn().mockImplementation(async () => order),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        update: jest.fn(),
      },
      recipes: {
        findFirst: jest.fn().mockResolvedValue({
          id: 7,
          product_id: 50,
          status: 'active',
          is_active: true,
          yield_quantity: 1,
          waste_percent: 0,
          items: [{ component_product_id: 99, quantity: 2, waste_percent: 0 }],
        }),
      },
      stock_levels: { findFirst: jest.fn() },
      inventory_locations: { findFirst: jest.fn().mockResolvedValue({ id: 3 }) },
      // QUI-1013: no plant row unless a test sets one.
      manufacturing_plants: { findFirst: jest.fn().mockResolvedValue(null) },
      // QUI-1013 fase 2: no plant assigned to the user unless a test says so.
      manufacturing_plant_users: { findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    production = {
      assertProductionSession: jest.fn().mockResolvedValue(null),
      complete: jest.fn(),
      restart: jest.fn().mockResolvedValue({ id: 1, status: 'draft' }),
      canRestart: jest.fn().mockResolvedValue(true),
      computeComponentRequirements: jest.fn((_r: unknown, qty: number) => [
        { component_product_id: 99, quantity: qty * 2 },
      ]),
    };
    formulas = { calculateCost: jest.fn().mockResolvedValue({ unit_cost: 50 }) };
    settings = {
      get: jest.fn().mockResolvedValue({
        default_input_location_id: null,
        default_output_location_id: null,
        cost_method: 'fifo',
        lot_required: false,
        wip_account_id: null,
      }),
    };
    sequences = { next: jest.fn().mockResolvedValue('OP-000001') };
    stockLevelManager = { getDefaultLocationForProduct: jest.fn().mockResolvedValue(4) };
    plants = { resolveForOrder: jest.fn().mockResolvedValue(null) };
    service = new ManufacturingOrdersService(
      prisma,
      production as any,
      formulas as any,
      settings as any,
      sequences as any,
      stockLevelManager as any,
      plants as any,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  describe('create', () => {
    it('crea en borrador con consecutivo, líneas planificadas y costo planificado', async () => {
      await service.create({ recipe_id: 7, planned_qty: 10 });
      expect(sequences.next).toHaveBeenCalledWith(tx, 1);
      const data = tx.production_orders.create.mock.calls[0][0].data;
      expect(data).toMatchObject({
        order_number: 'OP-000001',
        status: 'draft',
        product_id: 50,
        source: 'manual',
        created_by: 42,
        priority: 'normal',
      });
      expect(Number(data.planned_cost)).toBe(500); // 50 * 10
      expect(data.lines.create).toHaveLength(1);
      expect(Number(data.lines.create[0].planned_qty)).toBe(20);
    });

    it('rechaza una fórmula que no está activa', async () => {
      prisma.recipes.findFirst.mockResolvedValue({ id: 7, status: 'draft', is_active: false, items: [] });
      await expect(service.create({ recipe_id: 7, planned_qty: 1 })).rejects.toMatchObject({
        errorCode: 'MFG_FORMULA_NOT_ACTIVE',
      });
      expect(sequences.next).not.toHaveBeenCalled();
    });
  });

  describe('transiciones', () => {
    it('draft -> released -> in_progress (con started_at)', async () => {
      await service.release(1);
      expect(prisma.production_orders.update).toHaveBeenLastCalledWith({
        where: { id: 1 },
        data: expect.objectContaining({ status: 'released' }),
      });
      order = baseOrder({ status: 'released' });
      await service.start(1);
      const data = prisma.production_orders.update.mock.calls.at(-1)[0].data;
      expect(data.status).toBe('in_progress');
      expect(data.started_at).toBeInstanceOf(Date);
    });

    it('sesión de producción: sin sesión no se inicia; liberar no la exige', async () => {
      production.assertProductionSession.mockRejectedValue(
        new VendixHttpException(ErrorCodes.PRODUCTION_SESSION_REQUIRED),
      );
      await service.release(1);
      expect(production.assertProductionSession).not.toHaveBeenCalled();

      order = baseOrder({ status: 'released' });
      prisma.production_orders.update.mockClear();
      await expect(service.start(1)).rejects.toMatchObject({
        errorCode: 'PRODUCTION_SESSION_REQUIRED',
      });
      expect(prisma.production_orders.update).not.toHaveBeenCalled();
    });

    it('sesión de producción: con la sesión activa la orden iniciada queda estampada con ella', async () => {
      production.assertProductionSession.mockResolvedValue(31);
      order = baseOrder({ status: 'released' });
      await service.start(1);
      const data = prisma.production_orders.update.mock.calls.at(-1)[0].data;
      expect(data).toMatchObject({ status: 'in_progress', production_session_id: 31 });
    });

    it('no permite iniciar una orden en borrador', async () => {
      await expect(service.start(1)).rejects.toMatchObject({
        errorCode: 'MFG_ORDER_INVALID_STATE',
      });
    });

    it('cancela desde draft, released e in_progress', async () => {
      for (const status of ['draft', 'released', 'in_progress']) {
        order = baseOrder({ status });
        await service.cancel(1);
        expect(prisma.production_orders.update.mock.calls.at(-1)[0].data.status).toBe(
          'cancelled',
        );
      }
    });

    it('rechaza cancelar tras producción parcial y desde completed', async () => {
      order = baseOrder({ status: 'partially_completed' });
      await expect(service.cancel(1)).rejects.toMatchObject({
        errorCode: 'MFG_CANCEL_AFTER_PARTIAL',
      });
      order = baseOrder({ status: 'completed' });
      await expect(service.cancel(1)).rejects.toMatchObject({
        errorCode: 'MFG_ORDER_INVALID_STATE',
      });
      expect(prisma.production_orders.update).not.toHaveBeenCalled();
    });

    it('solo edita en draft o released', async () => {
      order = baseOrder({ status: 'in_progress' });
      await expect(service.update(1, { notes: 'x' })).rejects.toMatchObject({
        errorCode: 'MFG_ORDER_NOT_EDITABLE',
      });
    });

    it('QUI-1532: una orden de cocina no se alcanza por id aunque tenga consecutivo', async () => {
      await service.findOne(1);
      expect(prisma.production_orders.findFirst.mock.calls[0][0].where).toEqual({
        id: 1,
        order_number: { not: null },
        AND: [productionSiteWhere('plant')],
      });
    });

    it('un id inexistente (o de restaurante) devuelve MFG_ORDER_NOT_FOUND', async () => {
      prisma.production_orders.findFirst.mockResolvedValue(null);
      await expect(service.findOne(1)).rejects.toMatchObject({
        errorCode: 'MFG_ORDER_NOT_FOUND',
      });
    });
  });

  describe('S19 / S21 — variante y "Volver a iniciar"', () => {
    it('S19: las lecturas incluyen la variante y el estado de la venta ligada', async () => {
      await service.findOne(1);
      const include = prisma.production_orders.findFirst.mock.calls[0][0].include;
      expect(include.product_variant).toEqual({ select: { id: true, name: true } });
      expect(include.sale_order).toEqual({
        select: { id: true, order_number: true, state: true },
      });
      await service.findAll({} as any);
      expect(prisma.production_orders.findMany.mock.calls[0][0].include.product_variant).toEqual({
        select: { id: true, name: true },
      });
    });

    it('Planta nunca lista las órdenes de cocina (ventas hechas en Producción)', async () => {
      await service.findAll({ search: 'pan' } as any);
      const where = prisma.production_orders.findMany.mock.calls[0][0].where;
      expect(where.order_number).toEqual({ not: null });
      expect(where.AND).toEqual([productionSiteWhere('plant')]);
      // The search OR is kept next to the site filter.
      expect(where.OR).toHaveLength(2);
    });

    it('S21: findOne marca can_restart solo en una orden cancelada que la regla de reinicio acepta', async () => {
      order = baseOrder({ status: 'cancelled', order_id: 77 });
      expect(await service.findOne(1)).toMatchObject({ can_restart: true });
      expect(production.canRestart).toHaveBeenCalledWith(
        expect.objectContaining({ id: 1, order_id: 77 }),
      );
      production.canRestart.mockResolvedValue(false);
      expect(await service.findOne(1)).toMatchObject({ can_restart: false });
      order = baseOrder({ status: 'in_progress' });
      production.canRestart.mockClear();
      expect(await service.findOne(1)).toMatchObject({ can_restart: false });
      expect(production.canRestart).not.toHaveBeenCalled();
    });

    it('S21: restart delega en el motor de producción y devuelve la orden recargada', async () => {
      order = baseOrder({ status: 'cancelled', order_id: 77 });
      const result = await service.restart(1);
      expect(production.restart).toHaveBeenCalledWith(1);
      expect(result).toMatchObject({ id: 1 });
    });

    it('S21: restart de una orden que no es de manufactura devuelve MFG_ORDER_NOT_FOUND y no delega', async () => {
      prisma.production_orders.findFirst.mockResolvedValue(null);
      await expect(service.restart(1)).rejects.toMatchObject({
        errorCode: 'MFG_ORDER_NOT_FOUND',
      });
      expect(production.restart).not.toHaveBeenCalled();
    });

    it('S16: una orden parcialmente completada se puede completar de nuevo', async () => {
      order = baseOrder({
        status: 'partially_completed',
        produced_qty: new Prisma.Decimal(4),
      });
      // The state gate accepts it (the engine call is what follows).
      production.complete.mockResolvedValue({ id: 1 });
      await service.complete(1, { produced_qty: 2 } as any).catch(() => undefined);
      expect(production.complete).toHaveBeenCalled();
    });
  });

  describe('complete', () => {
    /** Simula al motor: invoca el hook con un consumo y devuelve sus datos. */
    const runEngine = (total_cost = 40) =>
      production.complete.mockImplementation(async (_id, dto, options) => {
        const data = await options.onProduced(tx, {
          order,
          producedQty: dto.produced_qty,
          producedUnitCost: total_cost / dto.produced_qty,
          totalCost: total_cost,
          consumptions: [
            {
              component_product_id: 99,
              consumed_qty: dto.produced_qty * 2,
              cost_snapshot: { unit_cost: 2, total_cost },
            },
          ],
        });
        return data;
      });

    it('rechaza completar desde draft/released', async () => {
      await expect(service.complete(1, {})).rejects.toMatchObject({
        errorCode: 'MFG_ORDER_INVALID_STATE',
      });
      expect(production.complete).not.toHaveBeenCalled();
    });

    it('completar 4 de 10 deja partially_completed y acumula costo (las líneas las guarda complete())', async () => {
      order = baseOrder({
        status: 'in_progress',
        lines: [{ component_product_id: 99, component_product: { name: 'Madera' } }],
      });
      tx.production_order_lines.findMany.mockResolvedValue([
        { id: 11, component_product_id: 99, consumed_qty: new Prisma.Decimal(0), total_cost: null, cost_snapshot: null },
      ]);
      runEngine(40);

      await service.complete(1, { produced_qty: 4 });

      const [, dto, options] = production.complete.mock.calls[0];
      expect(dto).toEqual({ produced_qty: 4 });
      expect(options).toMatchObject({
        allowPartialBatch: true,
        sourceModule: 'manufacturing',
        costingMethod: 'fifo',
      });
      // S2: the lines are persisted by `ProductionOrdersService.complete()` (every
      // source); the Planta hook no longer writes them, so nothing is counted twice.
      expect(tx.production_order_lines.update).not.toHaveBeenCalled();
      expect(tx.production_order_lines.create).not.toHaveBeenCalled();
      expect(tx.production_order_lines.findMany).not.toHaveBeenCalled();

      const hookData = await production.complete.mock.results[0].value;
      expect(hookData.status).toBe('partially_completed');
      expect(Number(hookData.produced_qty)).toBe(4);
      expect(Number(hookData.actual_cost)).toBe(40);
      expect(Number(hookData.unit_cost)).toBe(10);
    });

    it('completar el resto (por defecto) deja completed y acumula', async () => {
      order = baseOrder({
        status: 'partially_completed',
        produced_qty: new Prisma.Decimal(4),
        actual_cost: new Prisma.Decimal(40),
      });
      runEngine(60);

      await service.complete(1, {});

      expect(production.complete.mock.calls[0][1]).toEqual({ produced_qty: 6 });
      const hookData = await production.complete.mock.results[0].value;
      expect(hookData.status).toBe('completed');
      expect(Number(hookData.produced_qty)).toBe(10);
      expect(Number(hookData.actual_cost)).toBe(100);
      expect(Number(hookData.unit_cost)).toBe(10);
    });

    it('rechaza producir más de lo pendiente', async () => {
      order = baseOrder({
        status: 'partially_completed',
        produced_qty: new Prisma.Decimal(8),
      });
      await expect(service.complete(1, { produced_qty: 5 })).rejects.toMatchObject({
        errorCode: 'MFG_QTY_EXCEEDS_REMAINING',
      });
      expect(production.complete).not.toHaveBeenCalled();
    });

    it('rechaza cantidades fraccionarias en vez de redondearlas', async () => {
      order = baseOrder({
        status: 'partially_completed',
        produced_qty: new Prisma.Decimal(9),
      });
      await expect(service.complete(1, { produced_qty: 1.4 })).rejects.toMatchObject({
        errorCode: 'PRODUCTION_INVALID_QTY',
      });
      expect(production.complete).not.toHaveBeenCalled();
    });

    it('rechaza un completado concurrente (la orden cambió en otra operación)', async () => {
      order = baseOrder({ status: 'in_progress' });
      tx.production_orders.updateMany.mockResolvedValue({ count: 0 });
      runEngine(40);

      await expect(service.complete(1, { produced_qty: 4 })).rejects.toMatchObject({
        errorCode: 'MFG_ORDER_CONCURRENT_UPDATE',
      });
      expect(tx.production_orders.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 1, status: 'in_progress' }),
        }),
      );
      expect(tx.production_order_lines.update).not.toHaveBeenCalled();
    });

    it('crea el lote del terminado cuando lot_required', async () => {
      settings.get.mockResolvedValue({
        default_input_location_id: null,
        default_output_location_id: 8,
        cost_method: 'cpp',
        lot_required: true,
        wip_account_id: null,
      });
      order = baseOrder({ status: 'in_progress' });
      runEngine(10);

      await service.complete(1, { produced_qty: 10, batch: { batch_number: 'L-1' } });

      expect(production.complete.mock.calls[0][2]).toMatchObject({
        outputLocationId: 8,
        costingMethod: 'weighted_average',
      });
      expect(tx.inventory_batches.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          product_id: 50,
          batch_number: 'L-1',
          quantity: 10,
          location_id: 8,
        }),
        select: { id: true },
      });
      const hookData = await production.complete.mock.results[0].value;
      expect(hookData.batch_id).toBe(321);
    });

    it('no crea lote cuando lot_required es false', async () => {
      order = baseOrder({ status: 'in_progress' });
      runEngine(10);
      await service.complete(1, { produced_qty: 10 });
      expect(tx.inventory_batches.create).not.toHaveBeenCalled();
    });
  });

  describe('shortages', () => {
    it('compara lo requerido (con merma/escala) contra quantity_available', async () => {
      order = baseOrder({ status: 'released' });
      prisma.stock_levels.findFirst.mockResolvedValue({ quantity_available: 12 });

      const result = await service.shortages(1);

      expect(production.computeComponentRequirements).toHaveBeenCalledWith(
        expect.anything(),
        10,
      );
      expect(result).toEqual([
        { product_id: 99, name: 'Madera', required: 20, available: 12, missing: 8 },
      ]);
    });

    it('usa la bodega de insumos de la planta y missing=0 si alcanza', async () => {
      settings.get.mockResolvedValue({ default_input_location_id: 5 });
      prisma.stock_levels.findFirst.mockResolvedValue({ quantity_available: 50 });
      const result = await service.shortages(1);
      expect(prisma.stock_levels.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ location_id: 5 }) }),
      );
      expect(stockLevelManager.getDefaultLocationForProduct).not.toHaveBeenCalled();
      expect(result[0].missing).toBe(0);
    });
  });
  describe('QUI-1013 — planta de la orden', () => {
    it('con una sola planta la orden se asigna sola (sin elegir)', async () => {
      plants.resolveForOrder.mockResolvedValue(3);
      await service.create({ recipe_id: 7, planned_qty: 10 });
      expect(plants.resolveForOrder).toHaveBeenCalledWith(undefined);
      expect(tx.production_orders.create.mock.calls[0][0].data.plant_id).toBe(3);
    });

    it('guarda la planta elegida', async () => {
      plants.resolveForOrder.mockResolvedValue(9);
      await service.create({ recipe_id: 7, planned_qty: 10, plant_id: 9 });
      expect(plants.resolveForOrder).toHaveBeenCalledWith(9);
      expect(tx.production_orders.create.mock.calls[0][0].data.plant_id).toBe(9);
    });

    it('con varias plantas y sin elegir no crea la orden (MFG_PLANT_REQUIRED)', async () => {
      plants.resolveForOrder.mockRejectedValue(
        new VendixHttpException(ErrorCodes.MFG_PLANT_REQUIRED),
      );
      await expect(service.create({ recipe_id: 7, planned_qty: 10 })).rejects.toMatchObject({
        errorCode: 'MFG_PLANT_REQUIRED',
      });
      expect(sequences.next).not.toHaveBeenCalled();
      expect(tx.production_orders.create).not.toHaveBeenCalled();
    });

    it('sin plantas la orden queda sin planta (como hoy)', async () => {
      await service.create({ recipe_id: 7, planned_qty: 10 });
      expect(tx.production_orders.create.mock.calls[0][0].data.plant_id).toBeNull();
    });

    it('editar sin plant_id no toca la planta; con plant_id la valida y la cambia', async () => {
      await service.update(1, { notes: 'x' });
      expect(plants.resolveForOrder).not.toHaveBeenCalled();
      const first = tx.production_orders.update.mock.calls.at(-1)[0].data;
      expect(first).not.toHaveProperty('plant_id');

      plants.resolveForOrder.mockResolvedValue(4);
      await service.update(1, { plant_id: 4 });
      expect(plants.resolveForOrder).toHaveBeenCalledWith(4);
      const second = tx.production_orders.update.mock.calls.at(-1)[0].data;
      expect(second.plant_id).toBe(4);
    });

    it('el listado filtra por planta e incluye la planta de cada orden', async () => {
      await service.findAll({ plant_id: 3 } as any);
      const args = prisma.production_orders.findMany.mock.calls[0][0];
      expect(args.where).toMatchObject({ order_number: { not: null }, plant_id: 3 });
      expect(args.include.plant).toEqual({ select: { id: true, name: true, is_active: true } });
    });

    it('la revisión de faltantes mira la bodega de insumos de la planta', async () => {
      order = baseOrder({ status: 'released', plant_id: 3 });
      prisma.manufacturing_plants.findFirst.mockResolvedValue({
        input_location_id: 11,
        output_location_id: 12,
      });
      settings.get.mockResolvedValue({ default_input_location_id: 5 });
      prisma.stock_levels.findFirst.mockResolvedValue({ quantity_available: 7 });

      const result = await service.shortages(1);

      expect(prisma.manufacturing_plants.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 3 } }),
      );
      expect(prisma.stock_levels.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ location_id: 11 }) }),
      );
      expect(result[0]).toMatchObject({ required: 20, available: 7, missing: 13 });
    });

    it('completar pasa al motor las bodegas de la planta', async () => {
      order = baseOrder({ status: 'in_progress', plant_id: 3 });
      prisma.manufacturing_plants.findFirst.mockResolvedValue({
        input_location_id: 11,
        output_location_id: 12,
      });
      production.complete.mockResolvedValue({});
      await service.complete(1, { produced_qty: 10 });
      expect(production.complete.mock.calls[0][2]).toMatchObject({
        inputLocationId: 11,
        outputLocationId: 12,
      });
    });
  });

  describe('live-sync events (QUI-1002)', () => {
    let emitter: { emit: jest.Mock };
    let live: ManufacturingOrdersService;
    const events = () =>
      emitter.emit.mock.calls.filter((c) => c[0] === 'production_order.updated').map((c) => c[1]);

    beforeEach(() => {
      emitter = { emit: jest.fn() };
      live = new ManufacturingOrdersService(
        prisma,
        production as any,
        formulas as any,
        settings as any,
        sequences as any,
        stockLevelManager as any,
        plants as any,
        emitter as any,
      );
    });

    it('create emits the new draft after the transaction', async () => {
      await live.create({ recipe_id: 7, planned_qty: 10 });
      expect(events()).toEqual([
        expect.objectContaining({ type: 'production_order.updated', store_id: 1, id: 1, status: 'draft' }),
      ]);
    });

    it('release and start emit the new status; start carries started_at', async () => {
      order = baseOrder({ status: 'draft' });
      await live.release(1);
      order = baseOrder({ status: 'released', started_at: new Date('2026-11-10T15:00:00Z') });
      await live.start(1);
      expect(events().map((e) => e.status)).toEqual(['draft', 'released']);
      expect(events()[1].started_at).toBe('2026-11-10T15:00:00.000Z');
    });

    it('cancel and update emit the order', async () => {
      order = baseOrder({ status: 'draft' });
      await live.cancel(1);
      await live.update(1, { notes: 'x' } as any);
      expect(events()).toHaveLength(2);
    });

    it('a rejected transition emits nothing and an emission failure never breaks the operation', async () => {
      order = baseOrder({ status: 'draft' });
      await expect(live.start(1)).rejects.toBeDefined();
      expect(events()).toEqual([]);

      emitter.emit.mockImplementation(() => {
        throw new Error('bus down');
      });
      await expect(live.release(1)).resolves.toBeDefined();
    });

    it('a partial completion emits the reloaded order after the engine commit', async () => {
      order = baseOrder({ status: 'in_progress' });
      production.complete.mockImplementation(async () => {
        order = baseOrder({ status: 'partially_completed', produced_qty: new Prisma.Decimal(4) });
        return {};
      });
      await live.complete(1, { produced_qty: 4 });
      expect(events()).toEqual([
        expect.objectContaining({ id: 1, status: 'partially_completed', store_id: 1 }),
      ]);
    });

    it('works without an emitter (previous behavior)', async () => {
      order = baseOrder({ status: 'draft' });
      await expect(service.release(1)).resolves.toBeDefined();
    });
  });

  describe('acceso por planta (QUI-1013 fase 2)', () => {
    const asOperator = (plantIds: number[], roles = ['employee']) => {
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ store_id: 1, organization_id: 1, user_id: 42, roles } as any);
      prisma.manufacturing_plant_users.findMany.mockResolvedValue(
        plantIds.map((plant_id) => ({ plant_id })),
      );
    };

    it('operario asignado a la planta 3: el listado sin filtro solo trae órdenes de la planta 3', async () => {
      asOperator([3]);
      await service.findAll({} as any);
      const where = prisma.production_orders.findMany.mock.calls[0][0].where;
      expect(where.plant_id).toEqual({ in: [3] });
      expect(prisma.production_orders.count.mock.calls[0][0].where.plant_id).toEqual({ in: [3] });
      expect(prisma.manufacturing_plant_users.findMany).toHaveBeenCalledWith({
        where: { store_id: 1, user_id: 42 },
        select: { plant_id: true },
      });
    });

    it('operario asignado a la planta 3: pedir la planta 4 → 403 y no se consulta nada', async () => {
      asOperator([3]);
      await expect(service.findAll({ plant_id: 4 } as any)).rejects.toMatchObject({
        errorCode: 'MFG_PLANT_ACCESS_DENIED',
      });
      expect(prisma.production_orders.findMany).not.toHaveBeenCalled();
      await service.findAll({ plant_id: 3 } as any);
      expect(prisma.production_orders.findMany.mock.calls[0][0].where.plant_id).toBe(3);
    });

    it('operario asignado a la planta 3: abrir, editar o mover una orden de otra planta → 403', async () => {
      asOperator([3]);
      order = baseOrder({ plant_id: 4, status: 'released' });
      await expect(service.findOne(1)).rejects.toMatchObject({ errorCode: 'MFG_PLANT_ACCESS_DENIED' });
      await expect(service.update(1, { notes: 'x' })).rejects.toMatchObject({
        errorCode: 'MFG_PLANT_ACCESS_DENIED',
      });
      await expect(service.cancel(1)).rejects.toMatchObject({ errorCode: 'MFG_PLANT_ACCESS_DENIED' });
      await expect(service.shortages(1)).rejects.toMatchObject({ errorCode: 'MFG_PLANT_ACCESS_DENIED' });
      expect(tx.production_orders.update).not.toHaveBeenCalled();
      expect(tx.production_orders.updateMany).not.toHaveBeenCalled();
    });

    it('operario restringido no ve órdenes sin planta; las de su planta sí', async () => {
      asOperator([3]);
      order = baseOrder({ plant_id: null });
      await expect(service.findOne(1)).rejects.toMatchObject({ errorCode: 'MFG_PLANT_ACCESS_DENIED' });
      order = baseOrder({ plant_id: 3 });
      await expect(service.findOne(1)).resolves.toMatchObject({ id: 1 });
    });

    it('usuario sin asignación: listado y detalle como hoy (sin filtro de planta)', async () => {
      asOperator([]);
      await service.findAll({} as any);
      expect(prisma.production_orders.findMany.mock.calls[0][0].where).not.toHaveProperty('plant_id');
      order = baseOrder({ plant_id: 4 });
      await expect(service.findOne(1)).resolves.toMatchObject({ id: 1 });
    });

    it('dueño o administrador asignado a una planta ve todas sin leer asignaciones', async () => {
      asOperator([3], ['admin']);
      await service.findAll({} as any);
      expect(prisma.production_orders.findMany.mock.calls[0][0].where).not.toHaveProperty('plant_id');
      order = baseOrder({ plant_id: 4 });
      await expect(service.findOne(1)).resolves.toMatchObject({ id: 1 });
      expect(prisma.manufacturing_plant_users.findMany).not.toHaveBeenCalled();
    });

    it('QUI-1013 r1: el stream de Planta de un operario asignado solo deja pasar eventos de sus plantas', async () => {
      asOperator([2]);
      const keep = await service.streamFilter();
      expect(keep({ plant_id: 2 })).toBe(true);
      expect(keep({ plant_id: 1 })).toBe(false);
      expect(keep({ plant_id: null })).toBe(false);
      expect(keep({})).toBe(false);

      asOperator([2], ['owner']);
      const all = await service.streamFilter();
      expect(all({ plant_id: 1 })).toBe(true);
      expect(all({})).toBe(true);
    });
  });
});
