import { Test } from '@nestjs/testing';
import { OrdersBulkService } from './orders-bulk.service';
import { OrdersService } from './orders.service';
import { OrderFlowService } from './order-flow/order-flow.service';
import { DispatchNotesService } from '../dispatch-notes/dispatch-notes.service';
import { DispatchRoutesService } from '../dispatch-routes/dispatch-routes.service';
import { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '@common/errors';
import { StockValidatorService } from '../inventory/shared/services/stock-validator.service';
import { createHash } from 'crypto';
import { OrderLeaseService } from '@common/locks/order-lease.service';
import { ErrorCodes } from '@common/errors';

describe('OrdersBulkService', () => {
  let service: OrdersBulkService;
  let orderFlowService: {
    forceOrderState: jest.Mock;
    finishCashSessionOrders: jest.Mock;
    fastTrackOrder: jest.Mock;
  };
  let dispatchNotesService: {
    createFromOrdersBatch: jest.Mock;
    findStockBlockers: jest.Mock;
  };
  let dispatchRoutesService: { addStops: jest.Mock };
  let prisma: {
    orders: { findMany: jest.Mock; findFirst: jest.Mock };
    dispatch_notes: { findMany: jest.Mock };
    cash_register_sessions: { findFirst: jest.Mock };
    store_settings: { findUnique: jest.Mock; findFirst: jest.Mock };
  };
  let lease_keys: Map<string, string>;
  let ordersServiceMock: { assignShipping: jest.Mock };
  let stockValidator: {
    resolveInventoryPolicy: jest.Mock;
    assertLinesAvailable: jest.Mock;
  };

  beforeEach(async () => {
    orderFlowService = {
      forceOrderState: jest.fn(),
      finishCashSessionOrders: jest.fn(),
      fastTrackOrder: jest.fn(),
    };
    dispatchNotesService = {
      createFromOrdersBatch: jest.fn(),
      findStockBlockers: jest.fn().mockResolvedValue(new Map()),
    };
    dispatchRoutesService = {
      addStops: jest.fn(),
    };
    prisma = {
      orders: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn(),
      },
      dispatch_notes: { findMany: jest.fn().mockResolvedValue([]) },
      cash_register_sessions: { findFirst: jest.fn() },
      store_settings: { findUnique: jest.fn(), findFirst: jest.fn() },
    };
    ordersServiceMock = {
      assignShipping: jest.fn().mockResolvedValue(undefined),
    };
    stockValidator = {
      resolveInventoryPolicy: jest
        .fn()
        .mockResolvedValue({ allowOversell: false }),
      assertLinesAvailable: jest.fn().mockResolvedValue([]),
    };

    lease_keys = new Map();
    const lease = new OrderLeaseService({
      set: jest.fn(async (k: string, v: string) => {
        if (lease_keys.has(k)) return null;
        lease_keys.set(k, v);
        return 'OK';
      }),
      get: jest.fn(async (k: string) => lease_keys.get(k) ?? null),
      eval: jest.fn(async (_s: string, _n: number, k: string, t: string) => {
        if (lease_keys.get(k) === t) lease_keys.delete(k);
        return 1;
      }),
    } as any);
    const moduleRef = await Test.createTestingModule({
      providers: [
        OrdersBulkService,
        { provide: StorePrismaService, useValue: prisma },
        { provide: OrderFlowService, useValue: orderFlowService },
        { provide: OrdersService, useValue: ordersServiceMock },
        { provide: DispatchNotesService, useValue: dispatchNotesService },
        { provide: DispatchRoutesService, useValue: dispatchRoutesService },
        { provide: StockValidatorService, useValue: stockValidator },
        { provide: OrderLeaseService, useValue: lease },
      ],
    }).compile();

    service = moduleRef.get(OrdersBulkService);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('QUI-1361: la vista previa bloquea un crédito cancelado; el contado sigue como transición forzada', async () => {
    prisma.orders.findMany.mockResolvedValue([
      { id: 1, order_number: 'CR-1', state: 'cancelled', payment_form: '2' },
      { id: 2, order_number: 'CO-2', state: 'cancelled', payment_form: '1' },
      { id: 3, order_number: 'CR-3', state: 'processing', payment_form: '2' },
    ]);
    const preview = await service.previewTransition({ ids: [1, 2, 3], targetState: 'finished' } as any);
    expect(preview).toMatchObject({ ok: 1, warnings: 1, errors: 1 });
    expect(preview.items[0]).toMatchObject({
      id: 1, status: 'error', code: 'ORD_CREDIT_REACTIVATE_REQUIRED_001', message: expect.stringContaining('«Reactivar»'),
    });

    // También hacia un destino que para el contado es un paso normal.
    const toProcessing = await service.previewTransition({ ids: [1, 2], targetState: 'processing' } as any);
    expect(toProcessing.items.map((item) => item.status)).toEqual(['error', 'ok']);
  });

  it('QUI-1361: al aplicar, el crédito cancelado falla con su mensaje y las demás órdenes siguen', async () => {
    orderFlowService.forceOrderState
      .mockRejectedValueOnce(new VendixHttpException(ErrorCodes.ORD_CREDIT_REACTIVATE_REQUIRED_001))
      .mockResolvedValueOnce(undefined);
    const result = await service.bulkTransition({ ids: [1, 2], targetState: 'finished' } as any);
    expect(result).toMatchObject({ successful: 1, failed: 1 });
    expect(result.results[0]).toMatchObject({
      status: 'error', code: 'ORD_CREDIT_REACTIVATE_REQUIRED_001', message: expect.stringContaining('«Reactivar»'),
    });
  });

  describe('bulkTransition', () => {
    it('calls forceOrderState per id and returns a partial result on mixed outcomes', async () => {
      orderFlowService.forceOrderState
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('kitchen items pending'));

      const result = await service.bulkTransition({
        ids: [1, 2],
        targetState: 'finished',
      } as any);

      expect(orderFlowService.forceOrderState).toHaveBeenCalledTimes(2);
      expect(orderFlowService.forceOrderState).toHaveBeenCalledWith(
        1,
        'finished',
        expect.objectContaining({ reason: expect.any(String) }),
      );

      expect(result.total).toBe(2);
      expect(result.successful).toBe(1);
      expect(result.failed).toBe(1);
      expect(result.results[0]).toEqual({
        id: 1,
        status: 'ok',
        message: expect.stringContaining('finished'),
      });
      expect(result.results[1].status).toBe('error');
      expect(result.results[1].id).toBe(2);
    });

    it('uses a default reason when none is provided', async () => {
      orderFlowService.forceOrderState.mockResolvedValue(undefined);

      const result = await service.bulkTransition({
        ids: [10],
        targetState: 'shipped',
      } as any);

      expect(result.successful).toBe(1);
      expect(orderFlowService.forceOrderState).toHaveBeenCalledWith(
        10,
        'shipped',
        expect.objectContaining({ reason: expect.stringContaining('QUI-599') }),
      );
    });

    it('QUI-1151: la cancelación masiva deja un motivo de negocio y entrega los avisos de cada orden', async () => {
      orderFlowService.forceOrderState
        .mockResolvedValueOnce({
          id: 1,
          state: 'cancelled',
          warnings: ['La reserva BKG-7 tiene anticipo; cancélala desde Reservas.'],
        })
        .mockResolvedValueOnce({ id: 2, state: 'cancelled' });

      const result = await service.bulkTransition({
        ids: [1, 2],
        targetState: 'cancelled',
      } as any);

      expect(orderFlowService.forceOrderState).toHaveBeenCalledWith(1, 'cancelled', {
        reason: 'Cancelación masiva desde Órdenes',
      });
      expect(result.successful).toBe(2);
      expect(result.results[0]).toEqual({
        id: 1,
        status: 'ok',
        message: expect.stringContaining('cancelled'),
        warnings: ['La reserva BKG-7 tiene anticipo; cancélala desde Reservas.'],
      });
      // Sin avisos, la fila queda exactamente como antes.
      expect(result.results[1]).toEqual({
        id: 2,
        status: 'ok',
        message: expect.stringContaining('cancelled'),
      });
    });

    it('QUI-1151: el motivo del operador sigue mandando en la cancelación masiva', async () => {
      orderFlowService.forceOrderState.mockResolvedValue(undefined);

      await service.bulkTransition({
        ids: [3],
        targetState: 'cancelled',
        reason: '  Cliente desistió  ',
      } as any);

      expect(orderFlowService.forceOrderState).toHaveBeenCalledWith(3, 'cancelled', {
        reason: 'Cliente desistió',
      });
    });
  });

  describe('previewCashSessionFinish', () => {
    const makeOrder = (overrides: Record<string, unknown> = {}) => ({
      id: 12,
      store_id: 3,
      origin_cash_session_id: 8,
      order_number: 'POS-12',
      state: 'processing',
      remaining_balance: 0,
      grand_total: 20,
      payment_form: '1',
      updated_at: new Date('2026-10-07T10:00:00.000Z'),
      shipping_method_id: null,
      delivery_type: 'direct_delivery',
      dispatch_fulfillment: 'none',
      payments: [{ state: 'succeeded', amount: 20 }],
      stores: { industries: [] },
      order_items: [],
      ...overrides,
    });
    const fingerprintFor = (row: ReturnType<typeof makeOrder>) =>
      createHash('sha256')
        .update(
          `${row.id}:${row.state}:${Number(row.remaining_balance).toFixed(2)}:${row.updated_at?.toISOString() ?? ''}`,
        )
        .digest('hex');

    beforeEach(() => {
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ store_id: 3 } as any);
      prisma.cash_register_sessions.findFirst.mockResolvedValue({
        id: 8,
        store_id: 3,
      });
    });

    it('previews only the same-session pending order and fingerprints the result without mutation', async () => {
      const row = makeOrder();
      prisma.orders.findMany.mockResolvedValue([row]);

      const result = await service.previewCashSessionFinish({
        session_id: 8,
        orders: [
          {
            id: row.id,
            version: row.updated_at!.toISOString(),
            fingerprint: fingerprintFor(row),
          },
        ],
      } as any);

      expect(prisma.orders.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            store_id: 3,
            origin_cash_session_id: 8,
          }),
        }),
      );
      expect(result).toMatchObject({
        session_id: 8,
        total: 1,
        eligible: 1,
        ineligible: 0,
        items: [
          {
            id: 12,
            current_state: 'processing',
            target_state: 'finished',
            eligible: true,
            reasons: [],
          },
        ],
      });
      expect(result.fingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(result.eligible_fingerprint).toBe(result.fingerprint);
      expect(orderFlowService.forceOrderState).not.toHaveBeenCalled();
    });

    describe('QUI-1311 — orden sin ítems activos', () => {
      const cancelled = {
        id: 1, product_id: null, product_variant_id: null, quantity: 1, refunded_qty: null,
        cancelled_at: new Date(), inventory_committed: false, products: null, kitchen_ticket_items: [],
      };
      const preview = async (over: Record<string, unknown>) => {
        const row = makeOrder({ grand_total: 0, order_items: [cancelled], ...over });
        prisma.orders.findMany.mockResolvedValue([row]);
        const result = await service.previewCashSessionFinish({
          session_id: 8,
          orders: [{ id: row.id, version: row.updated_at!.toISOString(), fingerprint: fingerprintFor(row) }],
        } as any);
        return result.items[0];
      };
      const reason = 'La orden no tiene ítems activos: cancélala para anular la deuda o devolver el dinero.';

      it.each([
        ['con dinero por devolver', {
          payments: [{ state: 'succeeded', amount: 8000, gateway_response: { overpaid_amount: 8000 } }],
        }],
        ['a crédito', { payment_form: '2', payments: [] }],
      ])('%s: no es elegible y dice por qué', async (_name, over) => {
        expect(await preview(over)).toMatchObject({ eligible: false, reasons: [reason] });
        const { select } = prisma.orders.findMany.mock.calls.at(-1)![0];
        expect(select.order_items.where).toBeUndefined();
        expect(select.order_items.select.refunded_qty).toBe(true);
        expect(select.payments.select.gateway_response).toBe(true);
      });

      it('sin dinero ni deuda sigue elegible, y la línea cancelada no pide inventario', async () => {
        expect(await preview({ payments: [] })).toMatchObject({ eligible: true, reasons: [] });
      });
    });

    it('does not require a delivery confirmation for a dine-in table order', async () => {
      const row = makeOrder({
        delivery_type: 'dine_in',
        shipping_method_id: 14,
      });
      prisma.orders.findMany.mockResolvedValue([row]);

      const result = await service.previewCashSessionFinish({
        session_id: 8,
        orders: [
          {
            id: row.id,
            version: row.updated_at!.toISOString(),
            fingerprint: fingerprintFor(row),
          },
        ],
      } as any);

      expect(result.items[0].eligible).toBe(true);
      expect(result.items[0].reasons).not.toContain(
        'El envío asignado aún no está confirmado como entregado.',
      );
    });

    it('still requires delivery confirmation for a home-delivery order with a shipping method', async () => {
      const row = makeOrder({
        delivery_type: 'home_delivery',
        shipping_method_id: 14,
      });
      prisma.orders.findMany.mockResolvedValue([row]);

      const result = await service.previewCashSessionFinish({
        session_id: 8,
        orders: [
          {
            id: row.id,
            version: row.updated_at!.toISOString(),
            fingerprint: fingerprintFor(row),
          },
        ],
      } as any);

      expect(result.items[0].eligible).toBe(false);
      expect(result.items[0].reasons).toContain(
        'El envío asignado aún no está confirmado como entregado.',
      );
    });

    it('rejects stale versions and ids outside the authoritative session set', async () => {
      const row = makeOrder();
      prisma.orders.findMany.mockResolvedValue([row]);
      await expect(
        service.previewCashSessionFinish({
          session_id: 8,
          orders: [{ id: 12, version: 'stale', fingerprint: 'stale' }],
        } as any),
      ).rejects.toBeInstanceOf(VendixHttpException);

      prisma.orders.findMany.mockResolvedValue([]);
      await expect(
        service.previewCashSessionFinish({
          session_id: 8,
          orders: [{ id: 99, version: 'v1', fingerprint: 'x'.repeat(64) }],
        } as any),
      ).rejects.toBeInstanceOf(VendixHttpException);
    });

    it('marks unpaid, noncanonical, kitchen-blocked, and serial-unverifiable rows ineligible', async () => {
      const row = makeOrder({
        state: 'cancelled',
        remaining_balance: 8,
        payments: [],
        order_items: [
          {
            id: 1,
            product_id: 44,
            product_variant_id: null,
            quantity: 1,
            product_name: 'Plato',
            cancelled_at: null,
            skip_kds: false,
            inventory_committed: false,
            products: {
              product_type: 'physical',
              track_inventory: true,
              requires_serial_numbers: true,
            },
            product_variants: null,
            kitchen_ticket_items: [{ status: 'pending' }],
          },
        ],
      });
      prisma.orders.findMany.mockResolvedValue([row]);
      const result = await service.previewCashSessionFinish({
        session_id: 8,
        orders: [
          {
            id: row.id,
            version: row.updated_at!.toISOString(),
            fingerprint: fingerprintFor(row),
          },
        ],
      } as any);

      expect(result.items[0].eligible).toBe(false);
      expect(result.items[0].reasons).toEqual(
        expect.arrayContaining([
          expect.stringContaining('transición canónica'),
          expect.stringContaining('Saldo pendiente'),
          expect.stringContaining('cocina'),
          expect.stringContaining('seriales'),
        ]),
      );
      expect(result.eligible_fingerprint).toBe(
        createHash('sha256').update('8:').digest('hex'),
      );
    });
  });

  describe('processCashSessionOrder', () => {
    it('requires an open tracked session and delegates the order to canonical fast-track', async () => {
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ store_id: 3 } as any);
      prisma.cash_register_sessions.findFirst.mockResolvedValue({ id: 8 });
      prisma.orders.findFirst.mockResolvedValue({
        id: 12,
        state: 'processing',
        updated_at: new Date('2026-10-08T12:00:00.000Z'),
      });
      orderFlowService.fastTrackOrder.mockResolvedValue({
        id: 12,
        state: 'finished',
      });
      const flow = { payment: { amount_received: 100 } };
      const shipping = { shipping_method_id: 2, shipping_cost: 5000 };

      await expect(
        service.processCashSessionOrder({
          session_id: 8,
          order_id: 12,
          expected_version: '2026-10-08T12:00:00.000Z',
          flow,
          shipping,
        } as any),
      ).resolves.toEqual({ id: 12, state: 'finished' });
      expect(prisma.orders.findFirst).toHaveBeenCalledWith({
        where: { id: 12, store_id: 3, origin_cash_session_id: 8 },
        select: { id: true, updated_at: true, state: true },
      });
      expect(ordersServiceMock.assignShipping).toHaveBeenCalledWith(
        12,
        shipping,
      );
      expect(orderFlowService.fastTrackOrder).toHaveBeenCalledWith(12, flow);
    });

    it('rejects a stale order version before executing any flow step', async () => {
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ store_id: 3 } as any);
      prisma.cash_register_sessions.findFirst.mockResolvedValue({ id: 8 });
      prisma.orders.findFirst.mockResolvedValue({
        id: 12,
        state: 'processing',
        updated_at: new Date('2026-10-08T12:00:00.000Z'),
      });
      await expect(
        service.processCashSessionOrder({
          session_id: 8,
          order_id: 12,
          expected_version: 'old-version',
          flow: {},
        } as any),
      ).rejects.toMatchObject({
        errorCode: 'ORD_CASH_SESSION_ORDER_STALE_001',
      });
      expect(orderFlowService.fastTrackOrder).not.toHaveBeenCalled();
    });
  });

  describe('finishCashSessionOrders', () => {
    it('delegates the full selection atomically with the authenticated store and actor', async () => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
        store_id: 3,
        user_id: 7,
      } as any);
      orderFlowService.finishCashSessionOrders.mockResolvedValue({
        finished: 1,
        order_ids: [12],
        idempotent: false,
      });
      const dto = {
        session_id: 8,
        orders: [{ id: 12, version: 'v1', fingerprint: 'a'.repeat(64) }],
        fingerprint: 'b'.repeat(64),
        reason: 'Cierre de caja',
      };

      await expect(
        service.finishCashSessionOrders(dto as any),
      ).resolves.toMatchObject({
        finished: 1,
        idempotent: false,
      });
      expect(orderFlowService.finishCashSessionOrders).toHaveBeenCalledWith({
        storeId: 3,
        sessionId: 8,
        selected: dto.orders,
        expectedFingerprint: dto.fingerprint,
        reason: dto.reason,
        actorId: 7,
      });
      expect(orderFlowService.forceOrderState).not.toHaveBeenCalled();
    });
  });

  describe('lease por orden (S6b)', () => {
    beforeEach(() => {
      jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(1);
    });

    it('transition: la orden en proceso falla con ORDERS_BULK_LOCKED_001 y las demás siguen', async () => {
      lease_keys.set('lease:order:1:1', 'otra-operacion');
      orderFlowService.forceOrderState.mockResolvedValue(undefined);

      const result = await service.bulkTransition({
        ids: [1, 2],
        targetState: 'finished',
      } as any);

      expect(orderFlowService.forceOrderState).toHaveBeenCalledTimes(1);
      expect(orderFlowService.forceOrderState).toHaveBeenCalledWith(2, 'finished', expect.anything());
      expect(result.results[0]).toMatchObject({
        id: 1,
        status: 'error',
        code: ErrorCodes.ORDERS_BULK_LOCKED_001.code,
        message: 'Esta orden se está procesando en otra operación; inténtalo cuando termine.',
      });
      expect(result.results[1]).toMatchObject({ id: 2, status: 'ok' });
      expect(lease_keys.get('lease:order:1:1')).toBe('otra-operacion');
    });

    it('transition: libera la lease tras éxito y tras fallo', async () => {
      orderFlowService.forceOrderState
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('boom'));
      await service.bulkTransition({ ids: [1, 2], targetState: 'finished' } as any);
      expect(lease_keys.size).toBe(0);
    });

    it('assign-route: la orden en proceso se reporta con el código y no entra al lote', async () => {
      lease_keys.set('lease:order:1:1', 'otra-operacion');
      dispatchNotesService.createFromOrdersBatch.mockResolvedValue({
        results: [
          { status: 'created', order_id: 2, dispatch_note_id: 502, dispatch_number: 'DSP-502' },
        ],
      });
      dispatchRoutesService.addStops.mockResolvedValue(undefined);

      const result = await service.bulkAssignRoute({ ids: [1, 2], route_id: 7 } as any);

      expect(dispatchNotesService.createFromOrdersBatch).toHaveBeenCalledWith(
        expect.objectContaining({ orders: [2] }),
        // Va a una planilla: la orden no queda enviada hasta que salga.
        { awaiting_carrier: true },
      );
      expect(result).toMatchObject({ total: 2, successful: 1, failed: 1 });
      expect(result.results.find((r) => r.id === 1)).toMatchObject({
        status: 'error',
        code: ErrorCodes.ORDERS_BULK_LOCKED_001.code,
      });
      expect(lease_keys.size).toBe(1); // only the foreign lease remains
    });

    it('assign-route: libera las leases tras terminar y también si el lote falla', async () => {
      dispatchNotesService.createFromOrdersBatch.mockRejectedValue(new Error('boom'));
      await service.bulkAssignRoute({ ids: [1, 2], route_id: 7 } as any);
      expect(lease_keys.size).toBe(0);
    });
  });

  describe('previewAssignRoute', () => {
    const line = (extra: object = {}) => ({
      id: 1,
      quantity: 2,
      product_id: 5,
      product_variant_id: null,
      product_name: 'Pizza',
      cancelled_at: null,
      skip_kds: false,
      inventory_committed: false,
      inventory_consumed_at_fire: false,
      products: { product_type: 'physical' },
      kitchen_ticket_items: [],
      ...extra,
    });
    const order = (id: number, items: object[], extra: object = {}) => ({
      id,
      order_number: `O-${id}`,
      state: 'processing',
      delivery_type: 'home_delivery',
      shipping_address_snapshot: { address_line1: 'Calle 1' },
      shipping_address_id: null,
      shipping_method_id: null,
      stores: { industries: ['restaurant'] },
      order_items: items,
      ...extra,
    });
    const preview = async (rows: Array<{ id: number }>) => {
      prisma.orders.findMany.mockResolvedValue(rows);
      const result = await service.previewAssignRoute({
        ids: rows.map((row) => row.id),
        route_id: 0,
      });
      return result.items;
    };

    it('frena lo que la cocina no ha entregado y deja pasar lo entregado', async () => {
      const prepared = { products: { product_type: 'prepared' } };
      const ticket = (status: string) => ({
        ...prepared,
        kitchen_ticket_items: [{ status }],
      });
      const items = await preview([
        order(1, [line(prepared)]),
        order(2, [line(ticket('ready'))]),
        order(3, [line(ticket('cancelled'))]),
        order(4, [line(ticket('delivered'))]),
      ]);
      expect(items.map((item) => item.status)).toEqual([
        'error',
        'error',
        'error',
        'ok',
      ]);
      expect(items[0]).toMatchObject({
        code: 'ORDER_HAS_PENDING_KITCHEN_ITEMS',
        message: 'Cocina todavía no ha entregado «Pizza»',
      });
      expect(items[2].message).toContain('comanda cancelada');
    });

    it('despacho rápido: anticipa lo mismo que hará la remisión según el ajuste y la cocina', async () => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1 } as any);
      const dish = (status: string) =>
        line({ products: { product_type: 'prepared' }, kitchen_ticket_items: [{ status }] });
      const rows = [order(1, [dish('in_preparation')]), order(2, [dish('ready')])];
      const statuses = async (kitchen_mode: string, deliver_dishes_on_dispatch: boolean) => {
        prisma.store_settings.findFirst.mockResolvedValue({
          settings: { restaurant: { kitchen_mode }, dispatch: { deliver_dishes_on_dispatch } },
        });
        return preview(rows);
      };

      expect((await statuses('physical', true)).map((item) => item.status)).toEqual(['ok', 'ok']);
      const screen = await statuses('virtual', true);
      expect(screen.map((item) => item.status)).toEqual(['error', 'ok']);
      expect(screen[0].message).toContain('Falta que la cocina marque listo: Pizza');
      const off = await statuses('physical', false);
      expect(off.map((item) => item.message)).toEqual([
        'Cocina todavía no ha entregado «Pizza»',
        'Cocina todavía no ha entregado «Pizza»',
      ]);
    });

    it('frena envío sin método, dirección vacía y productos fuera del catálogo', async () => {
      const items = await preview([
        order(1, [line()], { delivery_type: 'other' }),
        order(2, [line()], { delivery_type: 'other', shipping_method_id: 3 }),
        order(3, [line()], { shipping_address_snapshot: { phone: '300' } }),
        order(4, [line({ product_id: null })]),
        // Con otro producto, el ítem libre no frena la orden.
        order(5, [line(), line({ product_id: null })]),
      ]);
      expect(items.map((item) => item.code)).toEqual([
        'ORD_SHIP_REQUIRED_001',
        undefined,
        'DISPATCH_NOTE_NO_SHIPPING_ADDRESS',
        'ORD_BULK_CUSTOM_LINE',
        undefined,
      ]);
    });

    it('frena la orden cuya remisión suelta sobra; la que va en ruta solo se avisa', async () => {
      const note = (order_id: number, stops: object[], units = 3) => ({
        id: order_id + 500,
        order_id,
        dispatch_number: `D-${order_id}`,
        status: 'confirmed',
        dispatch_note_items: [
          {
            sales_order_item_id: order_id * 10,
            product_id: 5,
            product_variant_id: null,
            dispatched_quantity: units,
            product: { name: 'Pizza' },
          },
        ],
        dispatch_route_stops: stops,
      });
      prisma.dispatch_notes.findMany.mockResolvedValue([
        note(1, []),
        note(2, [{ id: 1 }]),
        note(3, [{ id: 2 }]),
        note(4, [], 1),
      ]);
      const items = await preview([
        order(1, [line({ id: 10 }), line({ id: 11 })]),
        order(2, [line({ id: 20 })]),
        order(3, [line({ id: 30 }), line({ id: 31 })]),
        order(4, [line({ id: 40 })]),
      ]);
      expect(items.map((item) => item.status)).toEqual([
        'error',
        'skipped',
        'ok',
        'ok',
      ]);
      expect(items[0]).toMatchObject({
        code: 'ORD_BULK_NOTE_EXCESS',
        message: expect.stringContaining(
          'Su remisión D-1 lleva 3 de «Pizza» y la orden solo necesita 2',
        ),
      });
      expect(items[1].message).toContain('Ya va en ruta');
      expect(items[2].message).toContain('Ya va en ruta');
      expect(items[3].message).not.toContain('Ya va en ruta');
    });

    it('lo reembolsado no queda por remitir', async () => {
      prisma.dispatch_notes.findMany.mockResolvedValue([
        { order_id: 1, dispatch_note_items: [{ sales_order_item_id: 1, dispatched_quantity: 1 }] },
      ]);
      const row = order(1, [line({ refunded_qty: 1 })]);
      // Como la base: solo devuelve los campos pedidos.
      prisma.orders.findMany.mockImplementation(async ({ select }: any) => [
        {
          ...row,
          order_items: row.order_items.map((item) =>
            Object.fromEntries(
              Object.entries(item).filter(([field]) => select.order_items.select[field]),
            ),
          ),
        },
      ]);
      const { items } = await service.previewAssignRoute({ ids: [1], route_id: 0 });
      expect(items[0]).toMatchObject({ status: 'skipped', code: 'ORD_BULK_ALREADY_DISPATCHED' });
    });

    it('pregunta existencias solo por lo pendiente sin descontar', async () => {
      prisma.dispatch_notes.findMany.mockResolvedValue([
        {
          order_id: 1,
          dispatch_note_items: [
            { sales_order_item_id: 1, dispatched_quantity: 1 },
          ],
        },
      ]);
      dispatchNotesService.findStockBlockers.mockResolvedValue(
        new Map([[1, 'No alcanza']]),
      );
      const items = await preview([
        order(1, [
          line(),
          line({ id: 2, inventory_committed: true }),
          line({ id: 3, inventory_consumed_at_fire: true }),
        ]),
      ]);
      expect(dispatchNotesService.findStockBlockers).toHaveBeenCalledWith([
        {
          id: 1,
          lines: [{ product_id: 5, product_variant_id: null, quantity: 1 }],
        },
      ]);
      expect(items[0]).toMatchObject({
        status: 'error',
        code: 'DISPATCH_NOTE_INSUFFICIENT_STOCK',
        message: 'No alcanza',
      });
    });
  });

  describe('bulkAssignRoute', () => {
    it('maps created notes to ok and calls addStops once with all note ids', async () => {
      dispatchNotesService.createFromOrdersBatch.mockResolvedValue({
        results: [
          {
            status: 'created',
            order_id: 1,
            dispatch_note_id: 501,
            dispatch_number: 'DSP-501',
          },
          {
            status: 'created',
            order_id: 2,
            dispatch_note_id: 502,
            dispatch_number: 'DSP-502',
          },
        ],
        partial: false,
      });
      dispatchRoutesService.addStops.mockResolvedValue(undefined);

      const result = await service.bulkAssignRoute({
        ids: [1, 2],
        route_id: 7,
      } as any);

      expect(dispatchNotesService.createFromOrdersBatch).toHaveBeenCalledWith(
        expect.objectContaining({ orders: [1, 2], target_status: 'confirmed' }),
        { awaiting_carrier: true },
      );
      expect(dispatchRoutesService.addStops).toHaveBeenCalledTimes(1);
      expect(dispatchRoutesService.addStops).toHaveBeenCalledWith(
        7,
        expect.objectContaining({
          stops: [{ dispatch_note_id: 501 }, { dispatch_note_id: 502 }],
        }),
      );

      expect(result.total).toBe(2);
      expect(result.successful).toBe(2);
      expect(result.failed).toBe(0);
    });

    describe('remisión con un producto cancelado', () => {
      const row = (id: number, cancelled_at: Date | null) => ({
        id,
        order_items: [
          {
            id: id * 10,
            quantity: 2,
            cancelled_at,
            product_id: 5,
            product_variant_id: null,
          },
        ],
      });
      const note = (order_id: number) => ({
        id: order_id + 500,
        order_id,
        dispatch_number: `DSP-${order_id + 500}`,
        status: 'confirmed',
        dispatch_note_items: [
          {
            sales_order_item_id: order_id * 10,
            product_id: 5,
            product_variant_id: null,
            dispatched_quantity: 2,
            product: { name: 'Pizza' },
          },
        ],
        dispatch_route_stops: [],
      });
      beforeEach(() => {
        dispatchNotesService.createFromOrdersBatch.mockImplementation(
          async ({ orders }: { orders: number[] }) => ({
            results: orders.map((order_id) => ({
              status: 'created',
              order_id,
              dispatch_note_id: order_id + 500,
              dispatch_number: `DSP-${order_id + 500}`,
            })),
          }),
        );
        dispatchRoutesService.addStops.mockResolvedValue(undefined);
      });
      const expectOnlySecondOnRoute = (result: {
        total: number;
        successful: number;
        failed: number;
        results: Array<{ id: number }>;
      }) => {
        expect(result).toMatchObject({ total: 2, successful: 1, failed: 1 });
        expect(result.results.find((r) => r.id === 1)).toMatchObject({
          status: 'error',
          code: 'ORD_BULK_NOTE_EXCESS',
          message: expect.stringContaining('que se canceló en la orden'),
        });
        expect(dispatchRoutesService.addStops.mock.calls[0][1].stops).toEqual([
          { dispatch_note_id: 502 },
        ]);
      };

      it('cancelado antes de guardar: no crea otra remisión y las demás siguen', async () => {
        prisma.orders.findMany.mockResolvedValue([
          row(1, new Date()),
          row(2, null),
        ]);
        prisma.dispatch_notes.findMany.mockResolvedValue([note(1)]);
        const result = await service.bulkAssignRoute({
          ids: [1, 2],
          route_id: 7,
        } as any);
        expect(
          dispatchNotesService.createFromOrdersBatch.mock.calls[0][0].orders,
        ).toEqual([2]);
        expectOnlySecondOnRoute(result);
      });

      it('cancelado mientras se creaba el lote: su remisión no entra a la ruta', async () => {
        prisma.orders.findMany
          .mockResolvedValueOnce([row(1, null), row(2, null)])
          .mockResolvedValueOnce([row(1, new Date()), row(2, null)]);
        prisma.dispatch_notes.findMany
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([note(1), note(2)]);
        const result = await service.bulkAssignRoute({
          ids: [1, 2],
          route_id: 7,
        } as any);
        expectOnlySecondOnRoute(result);
      });
    });

    it('reports failed rows when a note creation fails', async () => {
      dispatchNotesService.createFromOrdersBatch.mockResolvedValue({
        results: [
          {
            status: 'failed',
            order_id: 1,
            error_code: 'DSP_ORDER_FAIL',
            message: 'order not found',
          },
          {
            status: 'created',
            order_id: 2,
            dispatch_note_id: 502,
            dispatch_number: 'DSP-502',
          },
        ],
        partial: true,
      });
      dispatchRoutesService.addStops.mockResolvedValue(undefined);

      const result = await service.bulkAssignRoute({
        ids: [1, 2],
        route_id: 7,
      } as any);

      expect(result.successful).toBe(1);
      expect(result.failed).toBe(1);
      expect(result.results[0].status).toBe('error');
      expect(result.results[1].status).toBe('ok');
    });

    it('warns on ok rows when addStops fails after notes were created', async () => {
      dispatchNotesService.createFromOrdersBatch.mockResolvedValue({
        results: [
          {
            status: 'created',
            order_id: 1,
            dispatch_note_id: 501,
            dispatch_number: 'DSP-501',
          },
        ],
        partial: false,
      });
      dispatchRoutesService.addStops.mockRejectedValue(
        new Error('route not editable'),
      );

      const result = await service.bulkAssignRoute({
        ids: [1],
        route_id: 7,
      } as any);

      expect(result.successful).toBe(1);
      expect(result.results[0].status).toBe('ok');
      expect(result.results[0].message).toContain('ADVERTENCIA');
    });
  });

  // ─── Print ───────────────────────────────────────────────────────────

  describe('partitionPrintable', () => {
    /**
     * `partitionPrintable` es privado a propósito (es un detalle del reparto,
     * no API del service). Se prueba a través del índice porque es la única
     * pieza donde un error de orden o de clasificación es invisible en el
     * resultado agregado: `printable + skipped.length === total` se cumple
     * igual con las órdenes en el orden equivocado.
     */
    const partition = (ids: number[], orders: any[]) =>
      (service as any).partitionPrintable(ids, orders);

    it('respects the order of `ids`, not the order returned by findMany', () => {
      const orders = [
        { id: 3, order_number: 'ORD-3', state: 'delivered' },
        { id: 1, order_number: 'ORD-1', state: 'finished' },
        { id: 2, order_number: 'ORD-2', state: 'processing' },
      ];

      const { printable, skipped } = partition([1, 2, 3], orders);

      expect(printable.map((o: any) => o.id)).toEqual([1, 2, 3]);
      expect(skipped).toEqual([]);
    });

    it('classifies both skip reasons and keeps the invariant', () => {
      const orders = [
        { id: 1, order_number: 'ORD-1', state: 'finished' },
        { id: 2, order_number: 'ORD-2', state: 'cancelled' },
        { id: 3, order_number: 'ORD-3', state: 'refunded' },
        // el id 4 no vuelve del findMany: borrado o de otra tienda
      ];

      const { printable, skipped } = partition([1, 2, 3, 4], orders);

      expect(printable.map((o: any) => o.id)).toEqual([1]);
      expect(skipped).toEqual([
        expect.objectContaining({ id: 2, reason: 'non_printable_state' }),
        expect.objectContaining({ id: 3, reason: 'non_printable_state' }),
        expect.objectContaining({ id: 4, reason: 'not_found' }),
      ]);
      // `not_found` no puede nombrar la orden: no hubo fila que leer.
      expect(skipped[2].order_number).toBeUndefined();
      expect(skipped[0].order_number).toBe('ORD-2');
      expect(printable.length + skipped.length).toBe(4);
    });

    it('keeps `draft` printable — a draft is an order under construction', () => {
      const { printable, skipped } = partition(
        [1],
        [{ id: 1, order_number: 'ORD-1', state: 'draft' }],
      );

      expect(printable).toHaveLength(1);
      expect(skipped).toEqual([]);
    });
  });

  describe('bulkPrint', () => {
    const row = (id: number, state = 'finished') => ({
      id,
      order_number: `ORD-${id}`,
      state,
      order_items: [],
      users: null,
      payments: [],
      invoices: [],
      stores: { id: 10, name: 'Tienda' },
    });

    beforeEach(() => {
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ store_id: 10 } as any);
      prisma.store_settings.findUnique.mockResolvedValue({
        settings: { receipts: { pos_ticket_format: 'thermal_58' } },
      });
    });

    it('returns the printable orders, the paper format and the full skip list', async () => {
      prisma.orders.findMany.mockResolvedValue([
        row(1),
        row(2, 'cancelled'),
        row(3, 'delivered'),
      ]);

      const result = await service.bulkPrint({ ids: [1, 2, 3, 99] } as any);

      expect(result.total).toBe(4);
      expect(result.printable).toBe(2);
      expect(result.orders.map((o: any) => o.id)).toEqual([1, 3]);
      expect(result.orders).toHaveLength(result.printable);
      expect(result.pos_ticket_format).toBe('thermal_58');
      // El detalle va COMPLETO en el body: ya no se trunca como en la cabecera.
      expect(result.skipped).toHaveLength(2);
      expect(result.printable + result.skipped.length).toBe(result.total);
    });

    it('de un crédito solo envía cuándo nacieron sus cuotas, no el plan', async () => {
      const born = new Date('2026-08-27T14:15:00.000Z');
      prisma.orders.findMany.mockResolvedValue([
        { ...row(1), order_installments: [{ created_at: born }] },
        { ...row(2), order_installments: [] },
      ]);
      const { orders } = await service.bulkPrint({ ids: [1, 2] } as any);
      expect(orders).toEqual([{ ...row(1), credit_since: born }, row(2)]);
    });

    it('asks Prisma for payments, the accepted DIAN invoice and users.phone', async () => {
      prisma.orders.findMany.mockResolvedValue([row(1)]);

      await service.bulkPrint({ ids: [1] } as any);

      const args = prisma.orders.findMany.mock.calls[0][0];

      // Sin `payments` el tiquete pierde "Efectivo recibido" / "Cambio".
      expect(args.include.payments).toEqual(
        expect.objectContaining({ where: { state: 'succeeded' } }),
      );
      expect(args.include.payments.select).toEqual(
        expect.objectContaining({ gateway_response: true }),
      );

      // El NOMBRE del método de pago no está en `gateway_response`: el cobro
      // POS guarda el método como FK. Sin esta relación el tiquete imprime
      // "Método de pago: N/A" aunque `payments` esté incluido.
      expect(args.include.payments.select.store_payment_method).toBeDefined();

      // El pie afirma "validada por la DIAN": solo `accepted` lo respalda, y
      // solo la factura de la orden (las de cuenta de una division financiera
      // llevan `financial_account_id` y no son la de la orden). Las notas
      // credito/debito llevan el `order_id` de la orden: tampoco cuentan.
      expect(args.include.invoices).toEqual(
        expect.objectContaining({
          where: {
            invoice_type: { in: ['sales_invoice', 'pos_equivalent_document'] },
            dian_status: 'accepted',
            financial_account_id: null,
          },
          take: 1,
        }),
      );

      expect(args.include.users.select.phone).toBe(true);

      // El tiquete imprime «Reembolsado» con el envío y la propina devueltos:
      // sin el desglose por línea contaría 0 y mostraría mal el neto (QUI-1293).
      expect(args.include.refunds.select).toEqual({
        state: true,
        amount: true,
        // QUI-1397: lo que quedó como descuento ya no está en el total.
        order_effect: true,
        order_discount_amount: true,
        order_effect_at: true,
        refund_items: { select: { refund_amount: true } },
      });

      // Lo que el layout de factura de PDFKit arrastraba y el tiquete no lee.
      expect(
        args.include.addresses_orders_billing_address_idToaddresses,
      ).toBeUndefined();
      expect(args.include.stores.select.organizations).toBeUndefined();
      expect(args.include.stores.select.store_settings).toBeUndefined();
    });

    it('throws ORD_BULK_PRINT_001 when nothing in the selection is printable', async () => {
      prisma.orders.findMany.mockResolvedValue([
        row(1, 'cancelled'),
        row(2, 'refunded'),
      ]);

      await expect(
        service.bulkPrint({ ids: [1, 2] } as any),
      ).rejects.toMatchObject({
        errorCode: 'ORD_BULK_PRINT_001',
      });
      await expect(
        service.bulkPrint({ ids: [1, 2] } as any),
      ).rejects.toBeInstanceOf(VendixHttpException);

      // No se pide el formato: no hay nada que imprimir.
      expect(prisma.store_settings.findUnique).not.toHaveBeenCalled();
    });

    it('falls back to thermal_80 — never letter — when the setting is absent or invalid', async () => {
      prisma.orders.findMany.mockResolvedValue([row(1)]);
      prisma.store_settings.findUnique.mockResolvedValue({
        settings: { receipts: { invoice_format: 'letter' } },
      });

      const result = await service.bulkPrint({ ids: [1] } as any);

      // `invoice_format` NO participa: el documento es el tiquete POS.
      expect(result.pos_ticket_format).toBe('thermal_80');
      // Sin `pos_ticket_copies` en settings, una copia.
      expect(result.pos_ticket_copies).toBe(1);
    });

    it('returns pos_ticket_copies clamped to [1, 5]', async () => {
      prisma.orders.findMany.mockResolvedValue([row(1)]);

      // 0 significa "no imprimir automáticamente tras la venta"; quien pulsa
      // Imprimir pidió papel, así que el piso es 1 y no 0.
      for (const [configured, expected] of [
        [3, 3],
        [0, 1],
        [-2, 1],
        [9, 5],
        [2.7, 2],
        ['nope', 1],
        [null, 1],
      ] as const) {
        prisma.store_settings.findUnique.mockResolvedValue({
          settings: {
            receipts: {
              pos_ticket_format: 'thermal_80',
              pos_ticket_copies: configured,
            },
          },
        });

        const result = await service.bulkPrint({ ids: [1] } as any);

        expect(result.pos_ticket_copies).toBe(expected);
      }
    });

    it('reads copies from the DB, not from the caller-supplied dto', async () => {
      prisma.orders.findMany.mockResolvedValue([row(1)]);
      prisma.store_settings.findUnique.mockResolvedValue({
        settings: { receipts: { pos_ticket_copies: 2 } },
      });

      // `copies` quedó @deprecated en el DTO: el backend ya no dibuja, y las
      // copias canónicas son las de la tienda. Un cliente que lo mande no debe
      // poder cambiar el gasto de papel.
      const result = await service.bulkPrint({ ids: [1], copies: 5 } as any);

      expect(result.pos_ticket_copies).toBe(2);
    });

    it('throws STORE_CONTEXT_001 without a store in context', async () => {
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue(undefined as any);

      await expect(
        service.bulkPrint({ ids: [1] } as any),
      ).rejects.toMatchObject({ errorCode: 'STORE_CONTEXT_001' });
      expect(prisma.orders.findMany).not.toHaveBeenCalled();
    });
  });
});
