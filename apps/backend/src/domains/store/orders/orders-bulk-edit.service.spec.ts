import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { mockRequestContext } from 'src/testing/prisma-mock';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import {
  BulkEditOrdersDto,
  BulkEditOrdersPreviewDto,
} from './dto/bulk-edit-orders.dto';
import { OrderQueryDto } from './dto/order-query.dto';
import {
  compareNotesWithOrder,
  type OrderNoteLoad,
} from '../dispatch-notes/utils/pending-order-lines.util';
import { OrdersBulkEditController } from './orders-bulk-edit.controller';
import { OrdersBulkEditService } from './orders-bulk-edit.service';
import {
  appendInternalNote,
  hasInternalNote,
  visibleInternalNote,
} from './utils/internal-note.util';
import { bulkOrderFilterConditions } from './utils/orders-list-filters.util';

const order = (id: number, extra: object = {}) => ({
  id,
  order_number: `O-${id}`,
  state: 'processing',
  store_id: 1,
  delivery_type: 'home_delivery',
  order_items: [],
  dispatch_notes: [],
  ...extra,
});

/** Remisión suelta que lleva `units` de la línea 1. */
const looseNote = (id: number, units = 0) => ({
  id,
  dispatch_number: `D-${id}`,
  status: 'confirmed',
  dispatch_note_items: [{ sales_order_item_id: 1, dispatched_quantity: units }],
  dispatch_route_stops: [],
});

/** Remisión que ya va en la ruta de `driver`. */
const onRoute = (id: number, driver: number | null, units = 0) => ({
  ...looseNote(id, units),
  dispatch_route_stops: [
    {
      route: {
        route_number: `R-${id}`,
        planned_date: new Date('2026-12-28'),
        driver_user_id: driver,
        is_primary_driver_external: false,
        external_driver_name: null,
      },
    },
  ],
});

describe('OrdersBulkEditService', () => {
  function build(rows: object[]) {
    const prisma: any = {
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
      $queryRaw: jest.fn(),
      refund_items: { findMany: jest.fn().mockResolvedValue([]) },
      order_events: { findMany: jest.fn().mockResolvedValue([]) },
      orders: {
        findMany: jest.fn().mockResolvedValue(rows),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      store_users: {
        findFirst: jest.fn().mockResolvedValue({
          user: { id: 9, first_name: 'Ana', last_name: 'Ruiz' },
        }),
      },
      stores: { findFirst: jest.fn(), findUnique: jest.fn() },
      store_settings: { findFirst: jest.fn(), findUnique: jest.fn() },
      order_fulfillment_schedules: {
        findFirst: jest.fn().mockResolvedValue({
          id: 70,
          scheduled_start: new Date('2026-12-29T15:00:00.000Z'),
          scheduled_end: new Date('2026-12-29T16:00:00.000Z'),
        }),
      },
    };
    const deps = {
      orders: { changeSeller: jest.fn().mockResolvedValue(undefined) },
      bulk: {
        previewAssignRoute: jest.fn(async ({ ids }: { ids: number[] }) => ({
          items: ids.map((id) => ({ id, status: 'ok' })),
        })),
        findLooseNoteExcess: jest
          .fn()
          .mockResolvedValue(new Map<number, string>()),
      },
      notes: {
        createFromOrdersBatch: jest.fn(
          async ({ orders }: { orders: number[] }) => ({
            results: orders.map((id) => ({
              status: 'created',
              order_id: id,
              dispatch_note_id: id + 1000,
              dispatch_number: `D-${id}`,
            })),
          }),
        ),
      },
      routes: { create: jest.fn().mockResolvedValue({ route_number: 'R-1' }) },
      scheduled: { reschedule: jest.fn().mockResolvedValue({}) },
      availability: {
        assertSlotAvailable: jest.fn().mockResolvedValue({}),
        getAvailability: jest.fn(),
      },
      settings: {
        getSettings: jest
          .fn()
          .mockResolvedValue({ pos: { seller_code_enabled: true } }),
      },
      history: { record: jest.fn().mockResolvedValue(null) },
      lease: {
        acquire: jest.fn().mockResolvedValue({ release: jest.fn() }),
        withLease: jest.fn(async (_id: number, fn: () => unknown) => fn()),
      },
    };
    const service = new OrdersBulkEditService(
      prisma,
      deps.orders as any,
      deps.bulk as any,
      deps.notes as any,
      deps.routes as any,
      deps.scheduled as any,
      deps.availability as any,
      deps.settings as any,
      deps.history as any,
      deps.lease as any,
    );
    return { service, prisma, ...deps };
  }

  beforeEach(() => {
    mockRequestContext({
      store_id: 1,
      organization_id: 5,
      user_id: 7,
      permissions: ['store:dispatch_notes:create'],
    } as Parameters<typeof mockRequestContext>[0]);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('vendedor', () => {
    const sold = (id: number, seller: number) =>
      order(id, {
        users_orders_seller: { id: seller, first_name: 'X', last_name: 'Y' },
        users_orders_created_by: null,
      });
    const dto = (ids: number[]): BulkEditOrdersDto => ({
      ids,
      action: 'seller',
      seller_user_id: 9,
    });

    it('solo cambia las que tienen otro vendedor y dice por qué las demás no', async () => {
      const t = build([sold(1, 3), sold(2, 9)]);
      const preview = await t.service.preview(dto([1, 2, 99]));
      expect(preview.items.map((item) => item.status)).toEqual([
        'ok',
        'skipped',
        'error',
      ]);
      expect(preview).toMatchObject({ total: 3, ok: 1, skipped: 1, errors: 1 });

      const result = await t.service.apply(dto([1, 2, 99]));
      expect(t.orders.changeSeller.mock.calls).toEqual([[1, 9]]);
      expect(result).toMatchObject({ successful: 2, failed: 1 });
    });

    it('una orden que falla no detiene a las demás', async () => {
      const t = build([sold(1, 3), sold(2, 3)]);
      t.orders.changeSeller.mockRejectedValueOnce(
        new VendixHttpException(ErrorCodes.ORD_FIND_001),
      );
      const result = await t.service.apply(dto([1, 2]));
      expect(result.results.map((row) => row.status)).toEqual(['error', 'ok']);
    });

    it('con la función apagada no toca nada', async () => {
      const t = build([sold(1, 3)]);
      t.settings.getSettings.mockResolvedValue({});
      await expect(t.service.apply(dto([1]))).rejects.toMatchObject({
        errorCode: 'SELLER_FEATURE_OFF_001',
      });
      expect(t.orders.changeSeller).not.toHaveBeenCalled();
    });
  });

  describe('mensajero', () => {
    const dto = (ids: number[]): BulkEditOrdersDto => ({
      ids,
      action: 'carrier',
      carrier_user_id: 9,
      planned_date: '2026-12-28',
    });

    it('junta las nuevas y las remisiones sueltas en una sola ruta', async () => {
      const t = build([
        order(1),
        order(2, { dispatch_notes: [looseNote(20)] }),
        order(3, { dispatch_notes: [onRoute(30, 9)] }),
        order(4, { dispatch_notes: [onRoute(40, 8)] }),
        order(5, { delivery_type: 'pickup' }),
      ]);
      const result = await t.service.apply(dto([1, 2, 3, 4, 5]));

      expect(t.notes.createFromOrdersBatch).toHaveBeenCalledTimes(1);
      expect(t.notes.createFromOrdersBatch.mock.calls[0][0].orders).toEqual([1]);
      expect((t.notes.createFromOrdersBatch.mock.calls[0] as unknown[])[1]).toEqual({ awaiting_carrier: true });
      expect(t.routes.create).toHaveBeenCalledTimes(1);
      const [route] = t.routes.create.mock.calls[0];
      expect(route.driver_user_id).toBe(9);
      expect(route.stops.map((stop: any) => stop.dispatch_note_id).sort()).toEqual(
        [1001, 20],
      );
      const failed = result.results.filter((row) => row.status === 'error');
      expect(failed.map((row) => row.id)).toEqual([4, 5]);
      expect(failed[0].message).toContain('R-40');
    });

    it('repetirla no crea otra remisión ni otra ruta', async () => {
      const t = build([order(1, { dispatch_notes: [onRoute(30, 9)] })]);
      const result = await t.service.apply(dto([1]));
      expect(result).toMatchObject({ successful: 1, failed: 0 });
      expect(t.notes.createFromOrdersBatch).not.toHaveBeenCalled();
      expect(t.routes.create).not.toHaveBeenCalled();
    });

    it('una orden ya entregada no vuelve a una ruta aunque tenga remisión suelta', async () => {
      const t = build([
        order(1, {
          state: 'delivered',
          dispatch_notes: [looseNote(20)],
        }),
      ]);
      const preview = await t.service.preview(dto([1]));
      expect(preview.items[0]).toMatchObject({
        status: 'error',
        code: 'ORD_BULK_CLOSED',
      });
      await t.service.apply(dto([1]));
      expect(t.routes.create).not.toHaveBeenCalled();
    });

    it('avisa lo que queda sin remisión y no crea la del resto', async () => {
      const lines = [
        { id: 1, quantity: 5, cancelled_at: null },
        { id: 2, quantity: 9, cancelled_at: new Date() },
      ];
      const t = build([
        order(1, { order_items: lines, dispatch_notes: [looseNote(20, 3)] }),
        order(2, { order_items: lines, dispatch_notes: [looseNote(21, 5)] }),
        order(3, { order_items: lines, dispatch_notes: [onRoute(30, 9, 4)] }),
        order(4, {
          order_items: lines,
          dispatch_notes: [
            looseNote(22, 3),
            { ...looseNote(23, 2), status: 'delivered' },
          ],
        }),
      ]);
      const preview = await t.service.preview(dto([1, 2, 3, 4]));
      expect(preview.items.map((item) => item.status)).toEqual([
        'warning',
        'ok',
        'skipped',
        'ok',
      ]);
      expect(preview.items[0].message).toContain('Quedan 2 unidades sin remisión');
      expect(preview.items[2].message).toContain('Queda 1 unidad sin remisión');

      const result = await t.service.apply(dto([1, 2, 3, 4]));
      expect(result).toMatchObject({ successful: 4, failed: 0 });
      expect(t.notes.createFromOrdersBatch).not.toHaveBeenCalled();
      const [route] = t.routes.create.mock.calls[0];
      expect(route.stops.map((stop: any) => stop.dispatch_note_id)).toEqual([
        20, 21, 22,
      ]);
      expect(result.results.find((row) => row.id === 1)?.warnings).toEqual([
        expect.stringContaining('Quedan 2 unidades'),
      ]);
      expect(result.results.find((row) => row.id === 2)?.warnings).toBeUndefined();
    });

    describe('remisión con algo que la orden ya no tiene', () => {
      const live = (quantity: number) => ({
        id: 1,
        quantity,
        cancelled_at: null,
      });
      const cancelled = { id: 1, quantity: 5, cancelled_at: new Date() };
      const twoLines = [cancelled, { id: 2, quantity: 1, cancelled_at: null }];

      it('la suelta no se despacha, dice qué hacer y no frena a las demás', async () => {
        const t = build([
          order(1, { order_items: twoLines, dispatch_notes: [looseNote(20, 5)] }),
          order(2, { order_items: [live(3)], dispatch_notes: [looseNote(21, 5)] }),
          order(3, {
            order_items: [live(5)],
            dispatch_notes: [looseNote(22, 3), looseNote(23, 3)],
          }),
          order(4, { order_items: [live(5)], dispatch_notes: [looseNote(24, 5)] }),
        ]);
        const preview = await t.service.preview(dto([1, 2, 3, 4]));
        expect(preview.items.map((item) => item.status)).toEqual([
          'error',
          'error',
          'error',
          'ok',
        ]);
        expect(preview.items[0]).toMatchObject({
          code: 'ORD_BULK_NOTE_EXCESS',
          message:
            'Su remisión D-20 lleva «un producto», que se canceló en la orden. Anula D-20 y repite la acción: la nueva sale solo con lo que sigue en la orden',
        });

        const result = await t.service.apply(dto([1, 2, 3, 4]));
        expect(result).toMatchObject({ successful: 1, failed: 3 });
        expect(t.notes.createFromOrdersBatch).not.toHaveBeenCalled();
        const [route] = t.routes.create.mock.calls[0];
        expect(route.stops.map((stop: any) => stop.dispatch_note_id)).toEqual([
          24,
        ]);
      });

      it('la que ya va en ruta solo se avisa', async () => {
        const t = build([
          order(1, { order_items: twoLines, dispatch_notes: [onRoute(30, 9, 5)] }),
          order(2, { order_items: twoLines, dispatch_notes: [onRoute(31, 8, 5)] }),
        ]);
        const preview = await t.service.preview(dto([1, 2]));
        expect(preview.items[0].status).toBe('skipped');
        expect(preview.items[1].code).toBe('ORD_BULK_ON_OTHER_ROUTE');
        for (const item of preview.items) {
          expect(item.message).toContain('que se canceló en la orden');
          expect(item.message).toContain('Ya va en ruta');
        }
      });

      it('si se cancela después de la vista previa, tampoco sale', async () => {
        const t = build([
          order(1, { order_items: [live(5)], dispatch_notes: [looseNote(20, 5)] }),
        ]);
        expect((await t.service.preview(dto([1]))).ok).toBe(1);
        t.prisma.orders.findMany.mockResolvedValue([
          order(1, { order_items: twoLines, dispatch_notes: [looseNote(20, 5)] }),
        ]);
        const result = await t.service.apply(dto([1]));
        expect(result.results).toEqual([
          expect.objectContaining({ id: 1, code: 'ORD_BULK_NOTE_EXCESS' }),
        ]);
        expect(t.routes.create).not.toHaveBeenCalled();
      });

      it('si se cancela mientras se crean las remisiones, esa orden no entra a la ruta', async () => {
        const t = build([order(1), order(2)]);
        t.bulk.findLooseNoteExcess.mockResolvedValue(
          new Map([[1, 'Lleva un producto cancelado']]),
        );
        const result = await t.service.apply(dto([1, 2]));
        expect(t.bulk.findLooseNoteExcess).toHaveBeenCalledWith([1, 2]);
        expect(result).toMatchObject({ successful: 1, failed: 1 });
        expect(result.results.find((row) => row.id === 1)).toMatchObject({
          status: 'error',
          message: 'Lleva un producto cancelado',
        });
        const [route] = t.routes.create.mock.calls[0];
        expect(route.stops).toEqual([
          { dispatch_note_id: 1002, stop_sequence: 1 },
        ]);
      });
    });

    it('sin permiso de crear remisiones solo entran las que ya la tienen', async () => {
      mockRequestContext({
        store_id: 1,
        organization_id: 5,
        user_id: 7,
        permissions: ['store:dispatch_routes:create'],
      } as Parameters<typeof mockRequestContext>[0]);
      const t = build([
        order(1),
        order(2, { dispatch_notes: [looseNote(20)] }),
        order(3, { dispatch_notes: [onRoute(30, 9)] }),
      ]);
      const preview = await t.service.preview(dto([1, 2, 3]));
      expect(preview.items.map((item) => item.status)).toEqual([
        'error',
        'ok',
        'skipped',
      ]);
      expect(preview.items[0]).toMatchObject({
        code: 'AUTH_PERM_001',
        message: expect.stringContaining('no tiene permiso para crearla'),
      });

      const result = await t.service.apply(dto([1, 2, 3]));
      expect(result).toMatchObject({ successful: 2, failed: 1 });
      expect(t.notes.createFromOrdersBatch).not.toHaveBeenCalled();
      expect(t.routes.create.mock.calls[0][0].stops).toHaveLength(1);
    });

    it('si ya la lleva otro día, lo dice', async () => {
      const t = build([order(1, { dispatch_notes: [onRoute(30, 9)] })]);
      const same = await t.service.preview(dto([1]));
      expect(same.items[0].message).toBe('Ya la lleva Ana Ruiz');
      const other = await t.service.preview({
        ...dto([1]),
        planned_date: '2026-12-30',
      });
      expect(other.items[0]).toMatchObject({
        status: 'skipped',
        message: expect.stringContaining('en la ruta R-30 del 28/12/2026'),
      });
    });

    it('con la ruta creada, un fallo al retirar la oferta no la da por fallida', async () => {
      const t = build([order(1)]);
      t.prisma.orders.updateMany.mockRejectedValue(new Error('corte'));
      const result = await t.service.apply(dto([1]));
      expect(result).toMatchObject({ successful: 1, failed: 0 });
      expect(result.results[0].message).toContain('R-1');
    });

    it('crea las remisiones de a 100', async () => {
      const ids = Array.from({ length: 250 }, (_, i) => i + 1);
      const t = build(ids.map((id) => order(id)));
      const result = await t.service.apply(dto(ids));
      expect(
        t.notes.createFromOrdersBatch.mock.calls.map(([c]) => c.orders.length),
      ).toEqual([100, 100, 50]);
      expect(t.routes.create).toHaveBeenCalledTimes(1);
      expect(result.successful).toBe(250);
    });

    it('un borrador con un plato sin terminar no frena la ruta de las demás', async () => {
      const t = build([
        order(1),
        order(2, { dispatch_notes: [looseNote(20)] }),
        order(3),
      ]);
      t.routes.create.mockRejectedValueOnce(
        new VendixHttpException(
          ErrorCodes.ORDER_HAS_PENDING_KITCHEN_ITEMS,
          'Falta que la cocina marque listo: Sopa.',
          { dishes: [{ order_item_id: 77, name: 'Sopa', status: 'pending' }] },
        ),
      );
      t.prisma.order_items = {
        findMany: jest.fn().mockResolvedValue([{ order_id: 2 }]),
      };
      const result = await t.service.apply(dto([1, 2, 3]));

      expect(t.routes.create).toHaveBeenCalledTimes(2);
      expect(
        t.routes.create.mock.calls[1][0].stops.map((stop: any) => [
          stop.dispatch_note_id,
          stop.stop_sequence,
        ]),
      ).toEqual([
        [1001, 1],
        [1003, 2],
      ]);
      expect(result).toMatchObject({ successful: 2, failed: 1 });
      expect(result.results.find((row) => row.id === 2)).toMatchObject({
        status: 'error',
        code: 'ORDER_HAS_PENDING_KITCHEN_ITEMS',
        message: 'Falta que la cocina marque listo: Sopa.',
      });
      expect(t.prisma.orders.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: { in: [1, 3] } }),
        }),
      );
    });

    it('si la cocina frena todas, cada una lo dice y no hay ruta', async () => {
      const t = build([order(1)]);
      t.routes.create.mockRejectedValue(
        new VendixHttpException(
          ErrorCodes.ORDER_HAS_PENDING_KITCHEN_ITEMS,
          'Falta que la cocina marque listo: Sopa.',
          { dishes: [{ order_item_id: 77, name: 'Sopa', status: 'pending' }] },
        ),
      );
      t.prisma.order_items = {
        findMany: jest.fn().mockResolvedValue([{ order_id: 1 }]),
      };
      const result = await t.service.apply(dto([1]));
      expect(t.routes.create).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ successful: 0, failed: 1 });
      expect(result.results).toHaveLength(1);
      expect(t.prisma.orders.updateMany).not.toHaveBeenCalled();
    });

    it('si la ruta falla lo dice por orden, sin darlas por hechas', async () => {
      const t = build([order(1)]);
      t.routes.create.mockRejectedValue(new Error('sin número'));
      const result = await t.service.apply(dto([1]));
      expect(result).toMatchObject({ successful: 0, failed: 1 });
      expect(result.results[0].message).toContain('sin número');
    });
  });

  describe('fecha programada', () => {
    const start = '2026-12-28T15:00:00.000Z';
    const end = '2026-12-28T16:00:00.000Z';
    const dto = (ids: number[]): BulkEditOrdersDto => ({
      ids,
      action: 'schedule',
      start,
      end,
    });
    const scheduled = (id: number, at: string, status = 'scheduled') =>
      order(id, {
        fulfillment_schedule: {
          status,
          scheduled_start: new Date(at),
          scheduled_end: new Date(new Date(at).getTime() + 3_600_000),
        },
      });

    it('respeta el cupo, omite las que ya están y explica las demás', async () => {
      const t = build([
        scheduled(1, start),
        scheduled(2, '2026-12-29T15:00:00.000Z'),
        scheduled(3, '2026-12-29T15:00:00.000Z'),
        scheduled(4, '2026-12-29T15:00:00.000Z', 'delivered'),
        order(5, { fulfillment_schedule: null }),
      ]);
      t.availability.getAvailability.mockResolvedValue([
        {
          day_capacity: null,
          day_taken: 1,
          slots: [{ start, end, capacity: 2, taken: 1 }],
        },
      ]);
      const preview = await t.service.preview(dto([1, 2, 3, 4, 5]));
      expect(preview.items.map((item) => item.status)).toEqual([
        'skipped',
        'ok',
        'error',
        'error',
        'error',
      ]);
      expect(preview.items[2].code).toBe('SCHED_SLOT_FULL');

      await t.service.apply(dto([1, 2, 3, 4, 5]));
      expect(t.scheduled.reschedule.mock.calls).toEqual([[70, { start, end }]]);
    });

    it('si otra pestaña ya la movió a esa franja, no la registra dos veces', async () => {
      const t = build([scheduled(2, '2026-12-29T15:00:00.000Z')]);
      t.availability.getAvailability.mockResolvedValue([
        {
          day_capacity: null,
          day_taken: 0,
          slots: [{ start, end, capacity: 2, taken: 0 }],
        },
      ]);
      t.prisma.order_fulfillment_schedules.findFirst.mockResolvedValue({
        id: 70,
        scheduled_start: new Date(start),
        scheduled_end: new Date(end),
      });
      const result = await t.service.apply(dto([2]));
      expect(result).toMatchObject({ successful: 1, failed: 0 });
      expect(t.scheduled.reschedule).not.toHaveBeenCalled();
    });

    it('la vista previa admite la selección completa; guardar, 300 por petición', () => {
      const body = (count: number) => ({
        ...dto(Array.from({ length: count }, (_, i) => i + 1)),
      });
      const errors = (type: new () => object, count: number) =>
        validateSync(plainToInstance(type, body(count)), {
          whitelist: true,
          forbidNonWhitelisted: true,
        }).map((error) => error.property);
      expect(errors(BulkEditOrdersPreviewDto, 1000)).toEqual([]);
      expect(errors(BulkEditOrdersPreviewDto, 1001)).toEqual(['ids']);
      expect(errors(BulkEditOrdersDto, 300)).toEqual([]);
      expect(errors(BulkEditOrdersDto, 301)).toEqual(['ids']);
    });
  });

  describe('nota interna', () => {
    const dto: BulkEditOrdersDto = {
      ids: [1, 2],
      action: 'note',
      note: 'Llamar antes',
    };

    it('la agrega con historial y no la repite', async () => {
      const t = build([
        order(1, { internal_notes: 'Portería' }),
        order(2, { internal_notes: 'Portería\nLlamar antes' }),
      ]);
      t.prisma.$queryRaw.mockResolvedValue([{ internal_notes: 'Portería' }]);
      await t.service.apply(dto);
      expect(t.prisma.orders.updateMany).toHaveBeenCalledTimes(1);
      expect(t.prisma.orders.updateMany.mock.calls[0][0]).toMatchObject({
        where: { id: 1, store_id: 1 },
        data: { internal_notes: 'Portería\nLlamar antes' },
      });
      expect(t.history.record).toHaveBeenCalledTimes(1);
    });
  });
});

describe('compareNotesWithOrder: lo que falta y lo que sobra', () => {
  it('lo reembolsado no queda pendiente', () => {
    const line = {
      id: 1, product_id: 5, product_variant_id: null, quantity: 10, refunded_qty: 2, cancelled_at: null,
    };
    expect(compareNotesWithOrder([line], []).pending).toMatchObject([{ id: 1, pending: 8 }]);
  });

  const line = (id: number, quantity: number, extra: object = {}) => ({
    id,
    quantity,
    refunded_qty: 0,
    cancelled_at: null,
    product_id: 100 + id,
    product_variant_id: null,
    ...extra,
  });
  const item = (
    lineId: number | null,
    quantity: number,
    product_id = 100 + (lineId ?? 0),
  ) => ({
    sales_order_item_id: lineId,
    product_id,
    product_variant_id: null,
    dispatched_quantity: quantity,
    product: { name: `P${product_id}` },
  });
  const note = (
    id: number,
    items: ReturnType<typeof item>[],
    extra: Partial<OrderNoteLoad> = {},
  ): OrderNoteLoad => ({
    id,
    dispatch_number: `D-${id}`,
    status: 'confirmed',
    direction: 'outbound',
    subtype: 'customer_delivery',
    reason: null,
    related_dispatch_id: null,
    dispatch_note_items: items,
    dispatch_route_stops: [],
    ...extra,
  });
  const cancelled = { cancelled_at: new Date() };
  const onRouteNow = { dispatch_route_stops: [{}] };

  it('una remisión sana no sobra, y dice lo que falta', () => {
    const result = compareNotesWithOrder(
      [line(1, 5), line(2, 3, cancelled)],
      [note(1, [item(1, 3)]), note(2, [item(1, 1)], { status: 'delivered' })],
    );
    expect(result).toMatchObject({ looseExcess: null, routedExcess: null });
    expect(result.pending.map((row) => [row.id, row.pending])).toEqual([[1, 1]]);
  });

  it('unidades reducidas después de la remisión', () => {
    const { looseExcess } = compareNotesWithOrder(
      [line(1, 3)],
      [note(1, [item(1, 5)])],
    );
    expect(looseExcess).toContain(
      'Su remisión D-1 lleva 5 de «P101» y la orden solo necesita 3',
    );
  });

  it('dos remisiones correctas por separado que juntas se pasan', () => {
    const { looseExcess } = compareNotesWithOrder(
      [line(1, 5)],
      [note(1, [item(1, 3)]), note(2, [item(1, 3)])],
    );
    expect(looseExcess).toBe(
      'Sus remisiones D-1 y D-2 suman 6 de «P101» y la orden solo necesita 5. Anula la que sobra y repite la acción',
    );
  });

  it('lo entregado y lo que va en ruta ocupa cupo: sobra la suelta', () => {
    for (const first of [{ status: 'delivered' }, onRouteNow]) {
      const result = compareNotesWithOrder(
        [line(1, 5)],
        [note(1, [item(1, 5)], first), note(2, [item(1, 5)])],
      );
      expect(result.looseExcess).toContain(
        'Su remisión D-2 lleva «P101», que ya va completo en otra remisión',
      );
      expect(result.looseExcess).toContain('no necesita otra remisión');
      expect(result.routedExcess).toBeNull();
    }
  });

  it('lo cancelado en una remisión entregada no frena la suelta sana', () => {
    const { looseExcess } = compareNotesWithOrder(
      [line(1, 5, cancelled), line(2, 2)],
      [note(1, [item(1, 5)], { status: 'delivered' }), note(2, [item(2, 2)])],
    );
    expect(looseExcess).toBeNull();
  });

  it('no cuentan las anuladas, las devoluciones ni las reposiciones sin cobro', () => {
    const { looseExcess, routedExcess } = compareNotesWithOrder(
      [line(1, 5)],
      [
        note(1, [item(1, 5)]),
        note(2, [item(1, 5)], { status: 'voided' }),
        note(3, [item(1, 2)], {
          direction: 'inbound',
          subtype: 'customer_return',
        }),
        note(4, [item(null, 2, 101)], {
          reason: 'replacement_shipment',
          related_dispatch_id: 3,
        }),
      ],
    );
    expect({ looseExcess, routedExcess }).toEqual({
      looseExcess: null,
      routedExcess: null,
    });
  });

  it('suma decimales sin inventar un sobrante', () => {
    const lines = [line(1, 0.3)];
    const parts = [note(1, [item(1, 0.1)]), note(2, [item(1, 0.2)])];
    expect(compareNotesWithOrder(lines, parts).looseExcess).toBeNull();
  });

  it('un kit y la misma línea repartida en lotes cuentan por la línea de la orden', () => {
    const lines = [line(1, 2), line(2, 4)];
    const { looseExcess } = compareNotesWithOrder(lines, [
      note(1, [item(1, 2), item(2, 1), item(2, 3)]),
    ]);
    expect(looseExcess).toBeNull();
  });

  it('las líneas que no son del catálogo no se confunden con otras', () => {
    const { looseExcess } = compareNotesWithOrder(
      [line(1, 1, { product_id: null, ...cancelled }), line(2, 2)],
      [note(1, [item(2, 2)])],
    );
    expect(looseExcess).toBeNull();
  });

  it('lo agregado a mano: pasa si cabe o es de otro producto, sobra si se canceló', () => {
    const lines = [line(1, 2), line(2, 1, cancelled)];
    const byHand = (items: ReturnType<typeof item>[]) =>
      compareNotesWithOrder(lines, [note(1, items)]).looseExcess;
    expect(byHand([item(null, 2, 101)])).toBeNull();
    expect(byHand([item(1, 2), item(null, 1, 999)])).toBeNull();
    expect(byHand([item(null, 1, 102)])).toContain('que se canceló');
    expect(byHand([item(1, 2), item(null, 1, 101)])).toContain(
      'lleva 3 de «P101» y la orden solo necesita 2',
    );
  });
});

describe('nota interna dentro del sobre del flujo', () => {
  it('conserva la metadata y sobrevive al siguiente cambio de estado', () => {
    const raw = JSON.stringify({
      _flow_metadata: { shipped_at: 'x', original_notes: 'Portería' },
      notes: 'Portería',
    });
    const next = JSON.parse(appendInternalNote(raw, 'Llamar'));
    expect(next).toEqual({
      _flow_metadata: { shipped_at: 'x', original_notes: 'Portería\nLlamar' },
      notes: 'Portería\nLlamar',
    });
    expect(hasInternalNote(JSON.stringify(next), 'Llamar')).toBe(true);
    expect(hasInternalNote(JSON.stringify(next), 'Llam')).toBe(false);
  });

  it('trata un texto que parece JSON como nota escrita a mano', () => {
    expect(visibleInternalNote('123')).toBe('123');
    expect(appendInternalNote('123', 'Hola')).toBe('123\nHola');
  });
});

describe('filtros de la edición masiva', () => {
  const parse = (raw: object) => plainToInstance(OrderQueryDto, raw);
  const errorsOf = (raw: object) =>
    validateSync(parse(raw), {
      whitelist: true,
      forbidNonWhitelisted: true,
    }).map((error) => error.property);

  it('acepta varios valores, repetidos o con coma, y el valor único de antes', () => {
    expect(parse({ route_ids: '3' }).route_ids).toEqual([3]);
    expect(parse({ route_ids: ['3', '4'] }).route_ids).toEqual([3, 4]);
    expect(parse({ invoice_status: 'none,rejected' }).invoice_status).toEqual([
      'none',
      'rejected',
    ]);
    // El nombre de una zona puede traer coma.
    expect(parse({ table_zones: 'Patio, fondo' }).table_zones).toEqual([
      'Patio, fondo',
    ]);
    expect(errorsOf({ invoice_status: 'none', min_total: '0' })).toEqual([]);
  });

  it('rechaza lo que no entiende en vez de ignorarlo', () => {
    expect(
      errorsOf({
        route_ids: 'x',
        min_total: 'abc',
        invoice_status: 'none,otra',
        category_ids: Array.from({ length: 51 }, (_, i) => i + 1),
      }).sort(),
    ).toEqual(['category_ids', 'invoice_status', 'min_total', 'route_ids']);
  });

  it('sin filtros no agrega condiciones; varios filtros se cruzan', () => {
    expect(bulkOrderFilterConditions(parse({}), 1)).toEqual([]);
    const and = bulkOrderFilterConditions(
      parse({
        invoice_status: 'none,invoiced',
        delivery_type: 'pickup',
        min_total: '10',
        max_total: '20',
        credit_balance: 'true',
      }),
      1,
    );
    expect(and).toHaveLength(5);
    expect(and[0].OR).toHaveLength(2);
    expect(and[2]).toEqual({ grand_total: { gte: 10, lte: 20 } });
    expect(and[3]).toEqual({ payment_form: '2' });
  });

  it('mesas y zonas juntas: solo las mesas pedidas de esas zonas', () => {
    const tables = (raw: object, zoneTables?: number[]) =>
      bulkOrderFilterConditions(parse(raw), 1, undefined, zoneTables);
    const some = (ids: number[]) => [
      { table_sessions: { some: { table_id: { in: ids } } } },
    ];
    expect(tables({ table_ids: '1,2' })).toEqual(some([1, 2]));
    expect(tables({ table_zones: 'Terraza' }, [2, 3])).toEqual(some([2, 3]));
    expect(tables({ table_ids: '1,2' }, [2, 3])).toEqual(some([2]));
    expect(tables({ table_zones: 'Otra' }, [])).toEqual(some([]));
  });

  it('un segmento sin clientes no trae todas las órdenes', () => {
    expect(bulkOrderFilterConditions(parse({}), 1, [])).toEqual([
      { customer_id: { in: [] } },
    ]);
  });
});

describe('OrdersBulkEditController: permisos', () => {
  const request = (...names: string[]) => ({
    user: {
      roles: ['cashier'],
      permissions: names.map((name) => ({ name, status: 'active' })),
    },
  });
  const edit = jest.fn().mockResolvedValue({ failed: 0 });
  const controller = new OrdersBulkEditController(
    { apply: edit } as any,
    {} as any,
    { updated: (data: unknown) => data } as any,
  );
  const dto: BulkEditOrdersDto = { ids: [1], action: 'seller', seller_user_id: 2 };

  it('exige el permiso del cambio individual además del masivo', async () => {
    await expect(
      controller.edit(dto, request('store:orders:bulk_update')),
    ).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
    expect(edit).not.toHaveBeenCalled();
    await controller.edit(
      dto,
      request('store:orders:bulk_update', 'store:orders:seller:update'),
    );
    expect(edit).toHaveBeenCalledTimes(1);
  });
});
