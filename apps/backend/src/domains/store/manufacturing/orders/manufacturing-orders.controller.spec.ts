import { ForbiddenException } from '@nestjs/common';
import { ManufacturingOrdersController } from './manufacturing-orders.controller';
import { ProductionSseService } from '../../production/production-sse.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';
import { RequestMethod } from '@nestjs/common';
import { INDUSTRY_MODULE_KEY } from '../../../../common/decorators/industry-module.decorator';

/**
 * QUI-996 / QUI-1002 — Planta reads the shared production day and live stream
 * through its OWN controller, so a manufacturing-only store passes the
 * `manufacturing_orders` industry guard instead of the restaurant one.
 */
describe('ManufacturingOrdersController — shared production day and stream', () => {
  let production: { findDay: jest.Mock; findDaySupplies: jest.Mock };
  let responses: { success: jest.Mock };
  let sse: ProductionSseService;
  let controller: ManufacturingOrdersController;
  let orders: { streamFilter: jest.Mock; findOne: jest.Mock };
  const ordersList = {
    findAll: jest.fn(async () => ({ data: [{ id: 1, site: 'kitchen' }], total: 1, page: 1, limit: 25 })),
  };
  let batchDocument: { generate: jest.Mock };

  const req = () => {
    const handlers: Record<string, () => void> = {};
    return {
      on: (event: string, cb: () => void) => {
        handlers[event] = cb;
      },
      close: () => handlers['close']?.(),
    };
  };

  beforeEach(() => {
    production = {
      findDay: jest.fn().mockResolvedValue({ date: '2026-11-10', cards: [] }),
      findDaySupplies: jest.fn().mockResolvedValue({ date: '2026-11-10', supplies: [] }),
    };
    responses = { success: jest.fn((data, message) => ({ success: true, data, message })) };
    sse = new ProductionSseService();
    // QUI-1013: el stream de Planta filtra por plantas del usuario y las
    // lecturas por id pasan por `findOne`, que exige acceso a la planta.
    orders = {
      streamFilter: jest.fn().mockResolvedValue(() => true),
      findOne: jest.fn().mockResolvedValue({ id: 5, plant_id: 1 }),
    };
    batchDocument = {
      generate: jest
        .fn()
        .mockResolvedValue({ buffer: Buffer.from('%PDF'), filename: 'documentacion-lote-OP-000001.pdf' }),
    };
    controller = new ManufacturingOrdersController(
      orders as any,
      responses as any,
      production as any,
      sse,
      batchDocument as any,
      ordersList as any,
    );
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 3 } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it('QUI-1532: GET all returns the one list with the reader, for either production permission', async () => {
    responses = { ...responses, paginated: jest.fn((data, total) => ({ data, total })) } as any;
    controller = new ManufacturingOrdersController(
      orders as any,
      responses as any,
      production as any,
      sse,
      batchDocument as any,
      ordersList as any,
    );
    const user = { permissions: [{ name: 'store:production_orders:read' }] };
    const res: any = await controller.findAllSites({ plant_id: 2 } as any, { user } as any);
    expect(ordersList.findAll).toHaveBeenCalledWith({ plant_id: 2 }, user);
    expect(res).toMatchObject({ data: [{ id: 1, site: 'kitchen' }], total: 1 });
    expect(
      Reflect.getMetadata(PERMISSIONS_KEY, ManufacturingOrdersController.prototype.findAllSites),
    ).toEqual(['store:manufacturing:orders:read', 'store:production_orders:read']);
  });

  it('GET day delegates to the shared production day with the query', async () => {
    const result = await controller.findDay({ date: '2026-11-10' });

    // Planta only sees its own (plant) orders.
    expect(production.findDay).toHaveBeenCalledWith({ date: '2026-11-10' }, 'plant');
    expect(result).toEqual({
      success: true,
      data: { date: '2026-11-10', cards: [] },
      message: 'Lista de producción del día obtenida',
    });
  });

  it('GET stream forwards the store production events as JSON data', async () => {
    const r = req();
    const received: MessageEvent[] = [];
    const sub = controller.stream(r as any).subscribe((e) => received.push(e));
    // The plant filter resolves asynchronously; events flow once it does.
    await new Promise((resolve) => setImmediate(resolve));

    sse.onProductionOrderUpdated({ type: 'production_order.updated', store_id: 3, id: 9 } as any);
    sse.onProductionOrderUpdated({ type: 'production_order.updated', store_id: 4, id: 10 } as any);

    expect(received).toHaveLength(1);
    expect(JSON.parse(received[0].data as string)).toMatchObject({ store_id: 3, id: 9 });
    const spy = jest.spyOn(sse, 'unsubscribe');
    r.close();
    expect(spy).toHaveBeenCalledWith(3);
    sub.unsubscribe();
  });

  it('GET stream requires a store context', () => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue(undefined as any);
    expect(() => controller.stream(req() as any)).toThrow(ForbiddenException);
  });

  it('S21: POST :id/restart delegates to the service under the Planta update permission', async () => {
    const orders = { restart: jest.fn().mockResolvedValue({ id: 9, status: 'draft' }) };
    responses = { ...responses, updated: jest.fn((data, message) => ({ data, message })) } as any;
    controller = new ManufacturingOrdersController(
      orders as any,
      responses as any,
      production as any,
      sse,
      batchDocument as any,
      ordersList as any,
    );
    const res: any = await controller.restart(9);
    expect(orders.restart).toHaveBeenCalledWith(9);
    expect(res.data).toEqual({ id: 9, status: 'draft' });
    expect(
      Reflect.getMetadata(PERMISSIONS_KEY, ManufacturingOrdersController.prototype.restart),
    ).toEqual(['store:manufacturing:orders:update']);
  });

  it('notas siempre visibles: GET :id/sale-detail devuelve solo la venta (con su nota) y sus líneas (con nota), con el permiso de lectura de Planta', async () => {
    const detail = {
      id: 5,
      lines: [{ id: 1, unit_cost: 99 }],
      sale_order: { id: 77, order_number: 'ORD-77', notes: 'Empacar por separado' },
      order_lines: [{ order_item_id: 501, quantity: 2, notes: 'Sin nueces', addons: [] }],
    };
    (production as any).getDetail = jest.fn().mockResolvedValue(detail);

    const res: any = await controller.saleDetail(5);

    expect(orders.findOne).toHaveBeenCalledWith(5);
    expect((production as any).getDetail).toHaveBeenCalledWith(5);
    // Solo el contexto de la venta: nada del costo de la orden de producción.
    expect(res.data).toEqual({
      sale_order: detail.sale_order,
      order_lines: detail.order_lines,
    });
    expect(
      Reflect.getMetadata(PERMISSIONS_KEY, ManufacturingOrdersController.prototype.saleDetail),
    ).toEqual(['store:manufacturing:orders:read']);
  });

  it('notas siempre visibles: un operador de otra planta recibe 403 en GET :id/sale-detail y no lee la venta', async () => {
    (production as any).getDetail = jest.fn();
    orders.findOne.mockRejectedValue(new ForbiddenException());

    await expect(controller.saleDetail(9)).rejects.toBeInstanceOf(ForbiddenException);

    expect(orders.findOne).toHaveBeenCalledWith(9);
    expect((production as any).getDetail).not.toHaveBeenCalled();
    expect(responses.success).not.toHaveBeenCalled();
  });

  it('day and stream use the Planta read permission under the manufacturing industry guard', () => {
    const proto = ManufacturingOrdersController.prototype;
    expect(Reflect.getMetadata(PERMISSIONS_KEY, proto.findDay)).toEqual([
      'store:manufacturing:orders:read',
    ]);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, proto.stream)).toEqual([
      'store:manufacturing:orders:read',
    ]);
    expect(Reflect.getMetadata(INDUSTRY_MODULE_KEY, ManufacturingOrdersController)).toBe(
      'manufacturing_orders',
    );
  });

  it('S4: GET day/supplies delegates to the shared supplies of the day, with the Planta read permission, before :id', async () => {
    const result = await controller.findDaySupplies({ date: '2026-11-10' });

    expect(production.findDaySupplies).toHaveBeenCalledWith({ date: '2026-11-10' }, 'plant');
    expect(result).toEqual({
      success: true,
      data: { date: '2026-11-10', supplies: [] },
      message: 'Consumo de insumos del día obtenido',
    });
    const proto = ManufacturingOrdersController.prototype;
    expect(Reflect.getMetadata('path', proto.findDaySupplies)).toBe('day/supplies');
    expect(Reflect.getMetadata('method', proto.findDaySupplies)).toBe(RequestMethod.GET);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, proto.findDaySupplies)).toEqual([
      'store:manufacturing:orders:read',
    ]);
    const names = Object.getOwnPropertyNames(proto);
    expect(names.indexOf('findDaySupplies')).toBeLessThan(names.indexOf('findOne'));
  });

  it('QUI-1011: GET :id/batch-document streams the batch PDF inline for the requesting user, with the Planta read permission', async () => {
    const user = { roles: ['manager'], permissions: [] };
    const res = { set: jest.fn(), end: jest.fn() };

    await controller.batchDocumentPdf(7, { user } as any, res as any);

    expect(batchDocument.generate).toHaveBeenCalledWith(7, user);
    expect(res.set).toHaveBeenCalledWith({
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'inline; filename="documentacion-lote-OP-000001.pdf"',
      'Content-Length': '4',
    });
    expect(res.end).toHaveBeenCalledWith(Buffer.from('%PDF'));
    const proto = ManufacturingOrdersController.prototype;
    expect(Reflect.getMetadata('path', proto.batchDocumentPdf)).toBe(':id/batch-document');
    expect(Reflect.getMetadata('method', proto.batchDocumentPdf)).toBe(RequestMethod.GET);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, proto.batchDocumentPdf)).toEqual([
      'store:manufacturing:orders:read',
    ]);
  });
});
