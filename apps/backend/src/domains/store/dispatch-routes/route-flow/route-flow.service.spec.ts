import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RouteFlowService } from './route-flow.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '@common/errors';

describe('RouteFlowService — settleStop (cash settlement event fan-out)', () => {
  let service: RouteFlowService;
  let prismaMock: any;
  let eventEmitterMock: any;
  let cashSettlementMock: any;
  let pdfExportMock: any;
  let orderFlowServiceMock: any;
  let context: any;

  const STORE_ID = 100;
  const ROUTE_ID = 7;
  const STOP_ID = 55;
  const USER_ID = 1;

  // A dispatched route in a state that allows settling.
  const buildRoute = (overrides: any = {}) => ({
    id: ROUTE_ID,
    store_id: STORE_ID,
    status: 'in_transit',
    route_number: 'PLN2606190001',
    stops: [],
    ...overrides,
  });

  // A stop whose dispatch_note has a $200 grand_total.
  const buildStop = (overrides: any = {}) => ({
    id: STOP_ID,
    route_id: ROUTE_ID,
    status: 'in_progress',
    is_prepaid: false,
    dispatch_note_id: 900,
    dispatch_note: {
      id: 900,
      dispatch_number: 'REM-1',
      grand_total: new Prisma.Decimal(200),
      customer_id: 42,
      sales_order_id: 5000,
      // Default remisión status. settleStop transitions confirmed → delivered;
      // dispatch() confirms draft → confirmed. Keep 'confirmed' as the default
      // so the pre-existing settle tests still pass unchanged.
      status: 'confirmed',
      order_id: null,
      sales_order: { id: 5000, order_number: 'SO-1', status: 'confirmed' },
    },
    ...overrides,
  });

  beforeEach(() => {
    context = {
      store_id: STORE_ID,
      organization_id: 1,
      user_id: USER_ID,
      is_super_admin: false,
    };

    prismaMock = {
      dispatch_routes: {
        findFirst: jest.fn(),
        findFirstOrThrow: jest.fn(),
        update: jest.fn(),
      },
      // D11: close() bloquea ruta y sesión con SELECT ... FOR UPDATE.
      lockedRouteStatus: 'in_transit',
      lockedSessionRows: [] as any[],
      $queryRaw: jest.fn((strings: TemplateStringsArray) =>
        strings.join('?').includes('FROM dispatch_routes')
          ? [{ id: ROUTE_ID, status: prismaMock.lockedRouteStatus }]
          : strings.join('?').includes('FROM orders')
            ? [{ id: 7777, state: 'shipped' }]
            : prismaMock.lockedSessionRows,
      ),
      dispatch_route_stops: {
        findFirst: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
        // `findMany` is now called by `refreshRouteTotals` (added in the
        // live-totals fix) to recompute the parent aggregates after each
        // settle/release. Return an empty list by default; individual tests
        // override the mock when they need to assert the recompute path.
        findMany: jest.fn().mockResolvedValue([]),
      },
      dispatch_route_stop_history: {
        create: jest.fn(),
      },
      // dispatch_notes is touched by markDispatchNoteDeliveredInTx (settle) and
      // the confirm-on-dispatch path. Echo back the merged row so the tx body
      // resolves; tests assert on the call args, not the return shape.
      dispatch_notes: {
        update: jest
          .fn()
          .mockImplementation((a: any) => ({ id: a.where.id, ...a.data })),
      },
      // store_settings drives the `dispatch.order_state_update_mode` lookup at
      // the top of settleStop. Default: no row → merge defaults → 'on_close'.
      store_settings: {
        findFirst: jest.fn().mockResolvedValue(null),
      },
      // orders must NEVER be written by the route anymore: the single
      // reconciler (OrderFlowService.reconcileOrderFromDispatch, invoked by the
      // dispatch_note.delivered listener) owns orders.state. Kept here only so
      // the tests can assert updateMany is never called.
      orders: {
        findFirst: jest.fn(),
        updateMany: jest.fn(),
      },
      // $transaction executes the callback with the same mock acting as `tx`.
      $transaction: jest.fn(async (cb: any) => cb(prismaMock)),
    };

    eventEmitterMock = { emit: jest.fn() };

    cashSettlementMock = {
      recordCashMovement: jest.fn().mockResolvedValue(null),
      emitCashMovementRecorded: jest.fn(),
      isCashRegisterRequired: jest.fn().mockResolvedValue(false),
      recordRouteCloseMovements: jest.fn().mockResolvedValue([]),
      listOpenSessions: jest.fn().mockResolvedValue([]),
      emitPaymentReceived: jest.fn(),
      emitCreditSale: jest.fn(),
      emitWithholding: jest.fn(),
    };

    pdfExportMock = { generate: jest.fn() };

    // Single order-state writer: the route defers to this reconciler (invoked by
    // the dispatch_note.delivered listener), never writing orders.state itself.
    orderFlowServiceMock = {
      reconcileOrderFromDispatch: jest.fn(),
      applyDispatchCodPayment: jest.fn().mockResolvedValue(null),
    };

    jest.spyOn(RequestContextService, 'getContext').mockReturnValue(context);

    service = new RouteFlowService(
      prismaMock as any,
      eventEmitterMock as any,
      cashSettlementMock as any,
      pdfExportMock as any,
      orderFlowServiceMock as any,
      {
        deliverDraftDishesInTx: jest.fn().mockResolvedValue([]),
        announceKitchen: jest.fn().mockResolvedValue(undefined),
      } as any, // DispatchNoteFlowService
      {} as any, // DispatchNumberGenerator (only partial deliveries)
    );

    // Stub history/stop update so the transaction body resolves.
    // Conditional write (status guard): one row matched by default.
    prismaMock.dispatch_route_stops.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.dispatch_route_stop_history.create.mockResolvedValue({});
  });

  afterEach(() => jest.clearAllMocks());

  it.each([
    ['con dinero informa la orden cobrada', 200, false, 7777],
    ['prepagada no informa orden', 0, true, undefined],
  ])('ticket al cobrar: %s', async (_name, collected, prepaid, expected) => {
    prismaMock.dispatch_routes.findFirst.mockResolvedValue(buildRoute());
    prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(
      buildStop({
        dispatch_note: {
          ...buildStop().dispatch_note,
          order_id: 7777,
          ...(prepaid ? { invoice: { payment_date: new Date() } } : {}),
        },
      }),
    );

    const result = await service.settleStop(ROUTE_ID, STOP_ID, {
      result: 'delivered',
      collected_amount: collected,
      payment_method: 'cash',
    } as any);

    expect(result?.collected_order_id).toBe(expected);
  });

  // ── a) CONTADO (cash, fully delivered) ─────────────────────────────
  it('a) cash stop (collected fully, delivered): emits payment_received, not credit_sale', async () => {
    prismaMock.dispatch_routes.findFirst.mockResolvedValue(buildRoute());
    prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(buildStop());

    await service.settleStop(ROUTE_ID, STOP_ID, {
      result: 'delivered',
      collected_amount: 200,
      payment_method: 'cash',
    } as any);

    expect(cashSettlementMock.emitPaymentReceived).toHaveBeenCalledTimes(1);
    expect(cashSettlementMock.emitPaymentReceived).toHaveBeenCalledWith(
      expect.objectContaining({
        store_id: STORE_ID,
        route_id: ROUTE_ID,
        stop_id: STOP_ID,
        customer_id: 42,
        amount: 200, // collected + anticipo
        payment_method: 'cash',
      }),
      expect.objectContaining({ cashMovementHandled: true }),
    );
    // D8: la liquidación en ruta NO registra movimiento de caja (se difiere al cierre).
    expect(cashSettlementMock.recordCashMovement).not.toHaveBeenCalled();
    expect(cashSettlementMock.recordRouteCloseMovements).not.toHaveBeenCalled();
    expect(cashSettlementMock.emitCreditSale).not.toHaveBeenCalled();
    expect(cashSettlementMock.emitWithholding).not.toHaveBeenCalled();

    // The stop is updated with the right result/amounts.
    expect(prismaMock.dispatch_route_stops.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        // Only while the stop is still in the validated status.
        where: { id: STOP_ID, route_id: ROUTE_ID, status: 'in_progress' },
        data: expect.objectContaining({
          status: 'delivered',
          result: 'delivered',
          collected_amount: 200,
          withholding_amount: 0,
        }),
      }),
    );
    // `credit_amount` ya NO se escribe: sin crédito en ruta, la columna queda en
    // su `@default(0)`. Este assert es el guardián de esa regla — si vuelve a
    // aparecer en el payload, alguien reintrodujo el crédito.
    const stopUpdateData =
      prismaMock.dispatch_route_stops.updateMany.mock.calls[0][0].data;
    expect(stopUpdateData).not.toHaveProperty('credit_amount');
  });

  // ── b) PARCIAL sin ítems ───────────────────────────────────────────
  it('b) partial result is accepted but needs its undelivered items: without them throws DISPATCH_ROUTE_PARTIAL_INVALID and never settles', async () => {
    prismaMock.dispatch_routes.findFirst.mockResolvedValue(buildRoute());
    prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(buildStop());

    // QUI-1127: 'partial' is a valid result now (full coverage lives in
    // route-flow.partial-delivery.spec.ts); with no partial_items it is a 400.
    await expect(
      service.settleStop(ROUTE_ID, STOP_ID, {
        result: 'partial',
        collected_amount: 120,
        payment_method: 'cash',
      } as any),
    ).rejects.toMatchObject({ errorCode: 'DISPATCH_ROUTE_PARTIAL_INVALID' });

    // The stop is never updated and no credit-sale / payment is emitted.
    expect(prismaMock.dispatch_route_stops.updateMany).not.toHaveBeenCalled();
    expect(cashSettlementMock.emitCreditSale).not.toHaveBeenCalled();
    expect(cashSettlementMock.emitPaymentReceived).not.toHaveBeenCalled();
  });

  // ── QUI-1130: parada rechazada que ya no aparta la remisión ─────────
  it('QUI-1130: re-settling a rejected stop as delivered is blocked when the note is on another planilla', async () => {
    prismaMock.dispatch_routes.findFirst.mockResolvedValue(buildRoute());
    prismaMock.dispatch_route_stops.findFirst
      .mockResolvedValueOnce(buildStop({ status: 'rejected' }))
      .mockResolvedValueOnce({ route: { route_number: 'PLN-77' } });

    await expect(
      service.settleStop(ROUTE_ID, STOP_ID, {
        result: 'delivered',
        collected_amount: 200,
        payment_method: 'cash',
      } as any),
    ).rejects.toMatchObject({ errorCode: 'DSP_ROUTE_STOP_CONFLICT_001' });

    // The other-planilla lookup uses the single active-stop rule.
    expect(prismaMock.dispatch_route_stops.findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          dispatch_note_id: 900,
          id: { not: STOP_ID },
          status: { notIn: ['released', 'rejected'] },
        },
      }),
    );
    expect(prismaMock.dispatch_route_stops.updateMany).not.toHaveBeenCalled();
    expect(cashSettlementMock.emitPaymentReceived).not.toHaveBeenCalled();
  });

  it('QUI-1130: re-settling a rejected stop as delivered still works when the note was not planned again', async () => {
    prismaMock.dispatch_routes.findFirst.mockResolvedValue(buildRoute());
    prismaMock.dispatch_route_stops.findFirst
      .mockResolvedValueOnce(buildStop({ status: 'rejected' }))
      .mockResolvedValueOnce(null);

    await service.settleStop(ROUTE_ID, STOP_ID, {
      result: 'delivered',
      collected_amount: 200,
      payment_method: 'cash',
    } as any);

    expect(prismaMock.dispatch_route_stops.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: STOP_ID, route_id: ROUTE_ID, status: 'rejected' },
        data: expect.objectContaining({ status: 'delivered' }),
      }),
    );
  });

  // ── c) RETENCIÓN (withholding) ─────────────────────────────────────
  it('c) stop with withholding + breakdown: emits withholding with net_amount and the provided breakdown', async () => {
    prismaMock.dispatch_routes.findFirst.mockResolvedValue(buildRoute());
    prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(buildStop());

    // net=200, collected=185, withholding=15 → total_paid+withholding = 200 (covers net).
    await service.settleStop(ROUTE_ID, STOP_ID, {
      result: 'delivered',
      collected_amount: 185,
      withholding_amount: 15,
      withholding_breakdown: { retefuente: 10, reteiva: 5 },
      payment_method: 'cash',
    } as any);

    expect(cashSettlementMock.emitWithholding).toHaveBeenCalledTimes(1);
    expect(cashSettlementMock.emitWithholding).toHaveBeenCalledWith(
      expect.objectContaining({
        store_id: STORE_ID,
        route_id: ROUTE_ID,
        stop_id: STOP_ID,
        customer_id: 42,
        net_amount: 200,
        breakdown: { retefuente: 10, reteiva: 5 },
      }),
    );

    expect(prismaMock.dispatch_route_stops.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ withholding_amount: 15 }),
      }),
    );
  });

  it('c2) withholding without breakdown: falls back to { retefuente: withholding }', async () => {
    prismaMock.dispatch_routes.findFirst.mockResolvedValue(buildRoute());
    prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(buildStop());

    await service.settleStop(ROUTE_ID, STOP_ID, {
      result: 'delivered',
      collected_amount: 185,
      withholding_amount: 15,
      payment_method: 'cash',
    } as any);

    expect(cashSettlementMock.emitWithholding).toHaveBeenCalledWith(
      expect.objectContaining({
        net_amount: 200,
        breakdown: { retefuente: 15 },
      }),
    );
  });

  // ── d) PREPAID ─────────────────────────────────────────────────────
  it('d) prepaid stop: emits NONE of the cash settlement events', async () => {
    prismaMock.dispatch_routes.findFirst.mockResolvedValue(buildRoute());
    // Prepaid is DERIVED (deriveStopIsPrepaid), never the frozen stop.is_prepaid.
    // A paid invoice (payment_date set) is what classifies the stop as prepaid,
    // so we must seed the note's invoice — not just the persisted boolean.
    prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(
      buildStop({
        is_prepaid: true,
        dispatch_note: {
          ...buildStop().dispatch_note,
          invoice: { payment_date: new Date('2026-01-01T00:00:00Z') },
        },
      }),
    );

    // Derived-prepaid bypasses the collection-coverage check even with collected=0.
    await service.settleStop(ROUTE_ID, STOP_ID, {
      result: 'delivered',
      collected_amount: 0,
    } as any);

    expect(cashSettlementMock.emitPaymentReceived).not.toHaveBeenCalled();
    expect(cashSettlementMock.emitCreditSale).not.toHaveBeenCalled();
    expect(cashSettlementMock.emitWithholding).not.toHaveBeenCalled();

    // The stop is still updated (settlement recorded) even when prepaid.
    expect(prismaMock.dispatch_route_stops.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'delivered' }),
      }),
    );
  });

  // ── d2) PREPAGO SOBREVENIDO: la orden se pagó DESPUÉS de armar la ruta ──
  // La remisión nació contra entrega (`needs_collection: true`, congelado al
  // crearla) y el cliente pagó luego por otro canal. El saldo vivo es 0, así
  // que la parada ya NO debe exigir recaudo: entregarla con 0 es válido y no
  // genera movimiento de caja (el dinero ya entró fuera de la ruta).
  it('d2) COD note whose order was paid afterwards: settles delivered with collected=0 and emits no cash events', async () => {
    prismaMock.dispatch_routes.findFirst.mockResolvedValue(buildRoute());
    prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(
      buildStop({
        // El booleano persistido sigue mintiendo (congelado en la creación).
        is_prepaid: false,
        dispatch_note: {
          ...buildStop().dispatch_note,
          needs_collection: true,
          invoice: null,
          order: { remaining_balance: new Prisma.Decimal(0) },
        },
      }),
    );

    await expect(
      service.settleStop(ROUTE_ID, STOP_ID, {
        result: 'delivered',
        collected_amount: 0,
      } as any),
    ).resolves.toBeDefined();

    expect(cashSettlementMock.emitPaymentReceived).not.toHaveBeenCalled();
    expect(cashSettlementMock.emitWithholding).not.toHaveBeenCalled();
    expect(prismaMock.dispatch_route_stops.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'delivered',
          collected_amount: 0,
        }),
      }),
    );
  });

  // ── d3) NO REGRESIÓN: con saldo vivo el recaudo se sigue exigiendo ──────
  it('d3) COD note with a live balance still demands the full collection (contra entrega intacto)', async () => {
    prismaMock.dispatch_routes.findFirst.mockResolvedValue(buildRoute());
    prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(
      buildStop({
        dispatch_note: {
          ...buildStop().dispatch_note,
          needs_collection: true,
          invoice: null,
          order: { remaining_balance: new Prisma.Decimal(200) },
        },
      }),
    );

    await expect(
      service.settleStop(ROUTE_ID, STOP_ID, {
        result: 'delivered',
        collected_amount: 0,
      } as any),
    ).rejects.toThrow(/debe cubrir el saldo pendiente/);

    expect(prismaMock.dispatch_route_stops.updateMany).not.toHaveBeenCalled();
  });

  // ── d4) Retenedor + prepago: sin retención que practicar ───────────────
  // La retención se practica sobre el pago, y ese pago ocurrió fuera de la
  // ruta. Exigir el desglose aquí era exigir recaudo sobre una orden saldada
  // (y el modal ni siquiera muestra los campos cuando la parada es prepaga).
  it('d4) withholding-agent customer on a prepaid stop: settles without a withholding breakdown', async () => {
    prismaMock.dispatch_routes.findFirst.mockResolvedValue(buildRoute());
    prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(
      buildStop({
        dispatch_note: {
          ...buildStop().dispatch_note,
          needs_collection: true,
          invoice: null,
          order: { remaining_balance: new Prisma.Decimal(0) },
          customer: { is_withholding_agent: true },
        },
      }),
    );

    await expect(
      service.settleStop(ROUTE_ID, STOP_ID, {
        result: 'delivered',
        collected_amount: 0,
      } as any),
    ).resolves.toBeDefined();

    expect(cashSettlementMock.emitWithholding).not.toHaveBeenCalled();
  });

  // ── e) Single source of truth: route NEVER writes orders.state ─────
  it('e) linked COD order (live mode): settle does NOT write orders.state; emits dispatch_note.delivered carrying order_id for the single reconciler', async () => {
    prismaMock.dispatch_routes.findFirst.mockResolvedValue(buildRoute());
    prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(
      buildStop({
        dispatch_note: { ...buildStop().dispatch_note, order_id: 7777 },
      }),
    );
    prismaMock.store_settings.findFirst.mockResolvedValue({
      settings: { dispatch: { order_state_update_mode: 'live' } },
    });

    await service.settleStop(ROUTE_ID, STOP_ID, {
      result: 'delivered',
      collected_amount: 200,
      payment_method: 'cash',
    } as any);

    // The route is an aggregator: it emits dispatch_note.delivered post-commit
    // and its listener drives OrderFlowService.reconcileOrderFromDispatch — the
    // ONLY order-state writer. No parallel orders.state write lives in the route,
    // so the removed advanceOrderTo*/updateMany seam must stay gone.
    expect(prismaMock.orders.updateMany).not.toHaveBeenCalled();
    expect(eventEmitterMock.emit).toHaveBeenCalledWith(
      'dispatch_note.delivered',
      expect.objectContaining({ dispatch_note_id: 900, order_id: 7777 }),
    );
  });

  // ── f) Mode is honored by the reconciler, not the route ────────────
  it('f) on_close mode (default) + linked COD order: settle still does NOT write orders.state (mode enforced downstream in the reconciler)', async () => {
    prismaMock.dispatch_routes.findFirst.mockResolvedValue(buildRoute());
    prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(
      buildStop({
        dispatch_note: { ...buildStop().dispatch_note, order_id: 7777 },
      }),
    );
    // store_settings default mock → null → 'on_close'.

    await service.settleStop(ROUTE_ID, STOP_ID, {
      result: 'delivered',
      collected_amount: 200,
      payment_method: 'cash',
    } as any);

    // order_state_update_mode (live vs on_close) is applied inside the reconciler
    // (covered by order-flow.service.spec.ts), never at settle: the route writes
    // no orders.state in either mode.
    expect(prismaMock.orders.updateMany).not.toHaveBeenCalled();
  });

  // ── g) DELIVERED → remisión transitions to 'delivered' + emits event ─
  it("g) result 'delivered' on a confirmed note: updates dispatch_note → delivered and emits dispatch_note.delivered", async () => {
    prismaMock.dispatch_routes.findFirst.mockResolvedValue(buildRoute());
    prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(buildStop());

    await service.settleStop(ROUTE_ID, STOP_ID, {
      result: 'delivered',
      collected_amount: 200,
      payment_method: 'cash',
    } as any);

    // The remisión is transitioned to 'delivered' inside the settle tx.
    expect(prismaMock.dispatch_notes.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 900 },
        data: expect.objectContaining({ status: 'delivered' }),
      }),
    );
    // The delivered event is emitted post-commit for the inventory primitive,
    // tagged as the route-settle emitter (QUI-750) so listeners can tell it
    // apart from the canonical DispatchNoteFlowService.deliver path.
    expect(eventEmitterMock.emit).toHaveBeenCalledWith(
      'dispatch_note.delivered',
      expect.objectContaining({ dispatch_note_id: 900, origin: 'route_settle' }),
    );
  });

  it('g2) un evento post-commit que lanza no rompe el settleStop manual: la parada queda liquidada y los demás eventos salen', async () => {
    prismaMock.dispatch_routes.findFirst.mockResolvedValue(buildRoute());
    prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(buildStop());
    cashSettlementMock.emitPaymentReceived.mockRejectedValueOnce(
      new Error('listener de contabilidad caído'),
    );
    const loggerError = jest
      .spyOn((service as any).logger, 'error')
      .mockImplementation(() => undefined);

    await expect(
      service.settleStop(ROUTE_ID, STOP_ID, {
        result: 'delivered',
        collected_amount: 200,
        payment_method: 'cash',
      } as any),
    ).resolves.toBeDefined();

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(cashSettlementMock.emitPaymentReceived).toHaveBeenCalledTimes(1);
    // The failing payment event does not skip the inventory event.
    expect(eventEmitterMock.emit).toHaveBeenCalledWith(
      'dispatch_note.delivered',
      expect.objectContaining({ dispatch_note_id: 900 }),
    );
    expect(loggerError).toHaveBeenCalledWith(
      expect.stringContaining("falló el evento post-commit 'payment.received'"),
      expect.any(String),
    );
  });

  it('g3) un listener síncrono de dispatch_note.delivered que lanza tampoco rompe el settleStop manual', async () => {
    prismaMock.dispatch_routes.findFirst.mockResolvedValue(buildRoute());
    prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(buildStop());
    eventEmitterMock.emit.mockImplementationOnce(() => {
      throw new Error('listener de inventario caído');
    });
    const loggerError = jest
      .spyOn((service as any).logger, 'error')
      .mockImplementation(() => undefined);

    await expect(
      service.settleStop(ROUTE_ID, STOP_ID, {
        result: 'delivered',
        collected_amount: 200,
        payment_method: 'cash',
      } as any),
    ).resolves.toBeDefined();

    expect(loggerError).toHaveBeenCalledWith(
      expect.stringContaining("'dispatch_note.delivered'"),
      expect.any(String),
    );
  });

  // ── h) PARTIAL sin ítems → no entrega la remisión ──────────────────
  it("h) result 'partial' without items is rejected: does NOT transition the remisión to delivered nor emit the event", async () => {
    prismaMock.dispatch_routes.findFirst.mockResolvedValue(buildRoute());
    prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(buildStop());

    // The whole settle is aborted before any side effect.
    await expect(
      service.settleStop(ROUTE_ID, STOP_ID, {
        result: 'partial',
        collected_amount: 120,
        payment_method: 'cash',
      } as any),
    ).rejects.toBeInstanceOf(VendixHttpException);

    const deliveredUpdate = prismaMock.dispatch_notes.update.mock.calls.find(
      (c: any[]) => c[0]?.data?.status === 'delivered',
    );
    expect(deliveredUpdate).toBeUndefined();
    expect(eventEmitterMock.emit).not.toHaveBeenCalledWith(
      'dispatch_note.delivered',
      expect.anything(),
    );
  });

  // ── i) REJECTED → does NOT deliver the remisión ────────────────────
  it("i) result 'rejected': does NOT transition the remisión to delivered nor emit the event", async () => {
    prismaMock.dispatch_routes.findFirst.mockResolvedValue(buildRoute());
    prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(buildStop());

    // rejected has no coverage requirement; collected=0 keeps cash emits silent.
    await service.settleStop(ROUTE_ID, STOP_ID, {
      result: 'rejected',
      collected_amount: 0,
      payment_method: 'cash',
    } as any);

    // No dispatch_note.update with status: 'delivered'.
    const deliveredUpdate = prismaMock.dispatch_notes.update.mock.calls.find(
      (c: any[]) => c[0]?.data?.status === 'delivered',
    );
    expect(deliveredUpdate).toBeUndefined();
    // No delivered event emitted.
    expect(eventEmitterMock.emit).not.toHaveBeenCalledWith(
      'dispatch_note.delivered',
      expect.anything(),
    );
  });

  // ── j) IDEMPOTENT: note already 'delivered' → no re-transition/re-emit ─
  it("j) note already 'delivered' + result 'delivered': idempotent, no re-update to delivered nor re-emit", async () => {
    prismaMock.dispatch_routes.findFirst.mockResolvedValue(buildRoute());
    // settleStop throws if stop.status === 'delivered', so keep the stop
    // 'in_progress' but the dispatch_note already 'delivered'.
    prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(
      buildStop({
        status: 'in_progress',
        dispatch_note: { ...buildStop().dispatch_note, status: 'delivered' },
      }),
    );

    await service.settleStop(ROUTE_ID, STOP_ID, {
      result: 'delivered',
      collected_amount: 200,
      payment_method: 'cash',
    } as any);

    // Idempotent: the helper returns null for an already-delivered note, so no
    // dispatch_notes.update with status delivered and no delivered event.
    const deliveredUpdate = prismaMock.dispatch_notes.update.mock.calls.find(
      (c: any[]) => c[0]?.data?.status === 'delivered',
    );
    expect(deliveredUpdate).toBeUndefined();
    expect(eventEmitterMock.emit).not.toHaveBeenCalledWith(
      'dispatch_note.delivered',
      expect.anything(),
    );
  });

  // ── j2) RECAUDO EN ÓRDENES A CRÉDITO (Parte B) ─────────────────────
  describe('recaudo por tipo de orden (contra entrega / crédito libre / cuotas)', () => {
    const creditStop = (creditType: string | null, paymentForm: string | null = '2') =>
      buildStop({
        dispatch_note: {
          ...buildStop().dispatch_note,
          order_id: 321,
          needs_collection: true,
          invoice: null,
          order: {
            remaining_balance: new Prisma.Decimal(200),
            payment_form: paymentForm,
            credit_type: creditType,
          },
        },
      });

    beforeEach(() => {
      prismaMock.dispatch_routes.findFirst.mockResolvedValue(buildRoute());
      // Orden de la venta a crédito, leída bajo bloqueo al liquidar.
      prismaMock.$queryRaw.mockResolvedValue([{ id: 321, state: 'shipped' }]);
    });

    it('cuotas con recaudo parcial: queda delivered y el recaudo se emite para abonar cuotas/CxC', async () => {
      prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(creditStop('installments'));

      await service.settleStop(ROUTE_ID, STOP_ID, {
        result: 'delivered',
        collected_amount: 50,
        payment_method: 'cash',
      } as any);

      expect(prismaMock.dispatch_route_stops.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'delivered', collected_amount: 50 }),
        }),
      );
      expect(cashSettlementMock.emitPaymentReceived).toHaveBeenCalledWith(
        expect.objectContaining({ stop_id: STOP_ID, amount: 50 }),
        expect.objectContaining({ cashMovementHandled: true }),
      );
      const stopUpdateData = prismaMock.dispatch_route_stops.updateMany.mock.calls[0][0].data;
      expect(stopUpdateData).not.toHaveProperty('credit_amount');
    });

    it('cuotas con recaudo 0: delivered sin pago emitido', async () => {
      prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(creditStop('installments'));

      await service.settleStop(ROUTE_ID, STOP_ID, { result: 'delivered', collected_amount: 0 } as any);

      expect(prismaMock.dispatch_route_stops.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'delivered' }) }),
      );
      expect(cashSettlementMock.emitPaymentReceived).not.toHaveBeenCalled();
    });

    it('cuotas con recaudo 0 y retención: delivered y el pago (monto 0 + retención) se emite', async () => {
      prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(creditStop('installments'));

      await service.settleStop(ROUTE_ID, STOP_ID, {
        result: 'delivered',
        collected_amount: 0,
        withholding_amount: 20,
        withholding_breakdown: { retefuente: 20 },
      } as any);

      expect(cashSettlementMock.emitPaymentReceived).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 0, withholding_breakdown: { retefuente: 20 } }),
        expect.objectContaining({ cashMovementHandled: true }),
      );
    });

    it('crédito libre con recaudo parcial: 400 y nada se liquida', async () => {
      prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(creditStop('free'));

      await expect(
        service.settleStop(ROUTE_ID, STOP_ID, { result: 'delivered', collected_amount: 50 } as any),
      ).rejects.toMatchObject({ errorCode: 'DISPATCH_ROUTE_COLLECTION_MISMATCH' });
      expect(prismaMock.dispatch_route_stops.updateMany).not.toHaveBeenCalled();
      expect(cashSettlementMock.emitPaymentReceived).not.toHaveBeenCalled();
    });

    it('crédito sin credit_type (null) con recaudo parcial: 400 como crédito libre', async () => {
      prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(creditStop(null));

      await expect(
        service.settleStop(ROUTE_ID, STOP_ID, { result: 'delivered', collected_amount: 50 } as any),
      ).rejects.toMatchObject({ errorCode: 'DISPATCH_ROUTE_COLLECTION_MISMATCH' });
    });

    it('contra entrega con recaudo parcial: 400 (comportamiento previo)', async () => {
      prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(creditStop(null, '1'));

      await expect(
        service.settleStop(ROUTE_ID, STOP_ID, { result: 'delivered', collected_amount: 50 } as any),
      ).rejects.toThrow(/contra entrega o a cr[eé]dito libre/);
      expect(prismaMock.dispatch_route_stops.updateMany).not.toHaveBeenCalled();
    });

    it('contra entrega con sobre-recaudo: 400 COLLECTION_MISMATCH', async () => {
      prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(creditStop(null, '1'));

      await expect(
        service.settleStop(ROUTE_ID, STOP_ID, { result: 'delivered', collected_amount: 250 } as any),
      ).rejects.toMatchObject({ errorCode: 'DISPATCH_ROUTE_COLLECTION_MISMATCH' });
      expect(cashSettlementMock.emitPaymentReceived).not.toHaveBeenCalled();
    });

    it('cuotas con sobre-recaudo: 400 COLLECTION_MISMATCH', async () => {
      prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(creditStop('installments'));

      await expect(
        service.settleStop(ROUTE_ID, STOP_ID, { result: 'delivered', collected_amount: 250 } as any),
      ).rejects.toMatchObject({ errorCode: 'DISPATCH_ROUTE_COLLECTION_MISMATCH' });
    });

    it('parada ya entregada con otro resultado: 409 STOP_ALREADY_SETTLED', async () => {
      prismaMock.dispatch_route_stops.findFirst.mockResolvedValue({
        ...creditStop('installments'),
        status: 'delivered',
      });

      await expect(
        service.settleStop(ROUTE_ID, STOP_ID, { result: 'rejected' } as any),
      ).rejects.toMatchObject({ errorCode: 'DISPATCH_ROUTE_STOP_ALREADY_SETTLED' });
    });

    const paidStop = () => {
      const stop = creditStop(null, '1');
      (stop.dispatch_note.order as any).remaining_balance = new Prisma.Decimal(0);
      return stop;
    };

    it('orden ya pagada con recaudo 0: delivered y sin pago emitido', async () => {
      prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(paidStop());

      await service.settleStop(ROUTE_ID, STOP_ID, { result: 'delivered', collected_amount: 0 } as any);

      expect(prismaMock.dispatch_route_stops.updateMany).toHaveBeenCalled();
      expect(cashSettlementMock.emitPaymentReceived).not.toHaveBeenCalled();
    });

    it('orden ya pagada con recaudo > 0: 400 STOP_ALREADY_PAID', async () => {
      prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(paidStop());

      await expect(
        service.settleStop(ROUTE_ID, STOP_ID, { result: 'delivered', collected_amount: 10 } as any),
      ).rejects.toMatchObject({ errorCode: 'DISPATCH_ROUTE_STOP_ALREADY_PAID' });
      expect(prismaMock.dispatch_route_stops.updateMany).not.toHaveBeenCalled();
    });

    it('crédito libre con recaudo total: delivered y pago emitido', async () => {
      prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(creditStop('free'));

      await service.settleStop(ROUTE_ID, STOP_ID, {
        result: 'delivered',
        collected_amount: 200,
        payment_method: 'cash',
      } as any);

      expect(cashSettlementMock.emitPaymentReceived).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 200 }),
        expect.objectContaining({ cashMovementHandled: true }),
      );
    });

    it('reintento de la misma parada ya entregada: respuesta idempotente y sin segundo pago', async () => {
      prismaMock.dispatch_route_stops.findFirst.mockResolvedValue({
        ...creditStop('installments'),
        status: 'delivered',
      });

      await expect(
        service.settleStop(ROUTE_ID, STOP_ID, { result: 'delivered', collected_amount: 50 } as any),
      ).resolves.toBeDefined();
      expect(cashSettlementMock.emitPaymentReceived).not.toHaveBeenCalled();
    });
  });

  // ── k) CIERRE CON ENTREGAS INCOMPLETAS ─────────────────────────────
  //
  // La regla es por NIVEL y estos dos casos la fijan:
  //   - PARADA: se entrega solo con pago total (cubierto en b/h — `partial` 400).
  //   - RUTA:   cierra con normalidad mezclando delivered / rejected / released.
  //             No lograr entregar todo NO es un error.
  // Sin estas pruebas, un refactor futuro puede endurecer `close()` por accidente
  // y bloquear el cierre de cualquier ruta con una entrega fallida.
  describe('close() — parcialidad a nivel de RUTA', () => {
    const buildClosableStop = (id: number, overrides: any = {}) => ({
      id,
      route_id: ROUTE_ID,
      is_prepaid: false,
      payment_method: 'cash',
      collected_amount: new Prisma.Decimal(0),
      anticipo_amount: new Prisma.Decimal(0),
      change_amount: new Prisma.Decimal(0),
      withholding_amount: new Prisma.Decimal(0),
      credit_amount: new Prisma.Decimal(0),
      dispatch_note: null,
      ...overrides,
    });

    it('k) cierra una ruta con paradas delivered + rejected + released', async () => {
      const stops = [
        buildClosableStop(1, {
          status: 'delivered',
          result: 'delivered',
          collected_amount: new Prisma.Decimal(200),
        }),
        buildClosableStop(2, { status: 'rejected', result: 'rejected' }),
        buildClosableStop(3, { status: 'released', result: 'released' }),
      ];
      const route = buildRoute({
        stops,
        vehicle_id: null,
        external_carrier_supplier_id: null,
        shipping_method_id: null,
      });
      prismaMock.dispatch_routes.findFirst.mockResolvedValue(route);
      prismaMock.dispatch_routes.findFirstOrThrow.mockResolvedValue(route);
      prismaMock.dispatch_routes.update.mockImplementation((args: any) => ({
        ...route,
        ...args.data,
        stops,
      }));

      const result = await service.close(ROUTE_ID, {
        declared_cash: 200,
      } as any);

      expect(result.status).toBe('closed');
      // Solo la parada entregada aporta al recaudo; rejected/released no.
      expect(prismaMock.dispatch_routes.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'closed',
            total_collected: 200,
            cash_variance: 0,
          }),
        }),
      );
      expect(eventEmitterMock.emit).toHaveBeenCalledWith(
        'dispatch_route.closed',
        expect.objectContaining({ route_id: ROUTE_ID, total_collected: 200 }),
      );
      // Solo reconcilia la orden de la parada ENTREGADA.
      expect(
        orderFlowServiceMock.reconcileOrderFromDispatch,
      ).not.toHaveBeenCalled();
    });

    it('k2) rechaza el cierre si queda una parada NO terminal (in_progress)', async () => {
      const stops = [
        buildClosableStop(1, { status: 'delivered', result: 'delivered' }),
        buildClosableStop(2, { status: 'in_progress', result: null }),
      ];
      prismaMock.dispatch_routes.findFirst.mockResolvedValue(
        buildRoute({ stops }),
      );

      await expect(
        service.close(ROUTE_ID, { declared_cash: 0 } as any),
      ).rejects.toThrow(/parada\(s\) sin liquidar/);

      expect(prismaMock.dispatch_routes.update).not.toHaveBeenCalled();
    });
  });

  // ── D2: any user with the permission may dispatch ─────────────────────
  describe('dispatch() — encargado u otro usuario con permiso (D2)', () => {
    const dispatchableStop = () =>
      buildStop({
        dispatch_note: {
          ...buildStop().dispatch_note,
          customer_address: { address_line1: 'Calle 1', city: 'Bogota' },
        },
      });
    const draftRoute = (overrides: any = {}) =>
      buildRoute({
        status: 'draft',
        stops: [dispatchableStop()],
        is_primary_driver_external: false,
        driver_user_id: 9,
        driver_user: { id: 9, first_name: 'Ana', last_name: 'Ruiz' },
        ...overrides,
      });

    it('another permitted user (not the responsible) can dispatch', async () => {
      context.user_id = 42;
      const route = draftRoute();
      prismaMock.dispatch_routes.findFirst.mockResolvedValue(route);
      prismaMock.dispatch_routes.update.mockResolvedValue({
        ...route,
        status: 'dispatched',
      });
      const res = await service.dispatch(ROUTE_ID);
      expect(res.status).toBe('dispatched');
      expect(prismaMock.dispatch_routes.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'dispatched',
            dispatched_by_user_id: 42,
          }),
        }),
      );
    });

    it('encargado: despacha OK', async () => {
      context.user_id = 9;
      const route = draftRoute();
      prismaMock.dispatch_routes.findFirst.mockResolvedValue(route);
      prismaMock.dispatch_routes.update.mockResolvedValue({
        ...route,
        status: 'dispatched',
      });
      const res = await service.dispatch(ROUTE_ID);
      expect(res.status).toBe('dispatched');
    });

    it('una parada liberada no confirma su remisión: ya no va en la ruta', async () => {
      const stop = dispatchableStop();
      const released = {
        ...stop,
        id: 701,
        status: 'released',
        dispatch_note: { ...stop.dispatch_note, id: 901, status: 'draft' },
      };
      const route = draftRoute({ stops: [stop, released] });
      prismaMock.dispatch_routes.findFirst.mockResolvedValue(route);
      prismaMock.dispatch_routes.update.mockResolvedValue({ ...route, status: 'dispatched' });
      const confirm = jest
        .spyOn(service as any, 'confirmDraftNotesInTx')
        .mockResolvedValue([]);
      await service.dispatch(ROUTE_ID);
      expect((confirm.mock.calls[0][1] as any[]).map((note) => note.id)).toEqual([900]);
    });

    it('conductor externo: cualquier usuario con permiso despacha', async () => {
      const route = draftRoute({
        is_primary_driver_external: true,
        driver_user_id: null,
        driver_user: null,
        external_driver_name: 'Pedro',
        external_driver_id_number: '123',
      });
      prismaMock.dispatch_routes.findFirst.mockResolvedValue(route);
      prismaMock.dispatch_routes.update.mockResolvedValue({
        ...route,
        status: 'dispatched',
      });
      const res = await service.dispatch(ROUTE_ID);
      expect(res.status).toBe('dispatched');
    });
  });

  // ── D8: settle sin caja ───────────────────────────────────────────────
  it('settle con caja habilitada y sin sesión: OK y sin movimiento de caja', async () => {
    cashSettlementMock.isCashRegisterRequired.mockResolvedValue(true);
    prismaMock.dispatch_routes.findFirst.mockResolvedValue(buildRoute());
    prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(buildStop());
    await service.settleStop(ROUTE_ID, STOP_ID, {
      result: 'delivered',
      collected_amount: 200,
      payment_method: 'cash',
    } as any);
    expect(cashSettlementMock.recordCashMovement).not.toHaveBeenCalled();
    expect(cashSettlementMock.emitPaymentReceived).toHaveBeenCalledTimes(1);
  });

  // ── D9–D11: cierre contra caja ────────────────────────────────────────
  describe('close() — contra caja elegida', () => {
    const stops = [
      {
        id: 1,
        route_id: ROUTE_ID,
        status: 'delivered',
        result: 'delivered',
        is_prepaid: false,
        payment_method: 'cash',
        collected_amount: new Prisma.Decimal(200),
        anticipo_amount: new Prisma.Decimal(0),
        change_amount: new Prisma.Decimal(0),
        withholding_amount: new Prisma.Decimal(0),
        credit_amount: new Prisma.Decimal(0),
        dispatch_note: null,
      },
    ];
    const route = () =>
      buildRoute({
        stops,
        vehicle_id: null,
        external_carrier_supplier_id: null,
        shipping_method_id: null,
      });
    beforeEach(() => {
      const r = route();
      prismaMock.dispatch_routes.findFirst.mockResolvedValue(r);
      prismaMock.dispatch_routes.findFirstOrThrow.mockResolvedValue(r);
      prismaMock.dispatch_routes.update.mockImplementation((a: any) => ({
        ...r,
        ...a.data,
      }));
    });

    it('caja requerida sin sesión: 400 DISPATCH_ROUTE_CASH_SESSION_REQUIRED', async () => {
      cashSettlementMock.isCashRegisterRequired.mockResolvedValue(true);
      const err: any = await service
        .close(ROUTE_ID, { declared_cash: 200 } as any)
        .catch((e) => e);
      expect(err.errorCode).toBe('DISPATCH_ROUTE_CASH_SESSION_REQUIRED');
      expect(err.getStatus()).toBe(400);
      expect(prismaMock.dispatch_routes.update).not.toHaveBeenCalled();
    });

    it('sesión no abierta / de otra tienda: 409 DISPATCH_ROUTE_CASH_SESSION_INVALID', async () => {
      prismaMock.lockedSessionRows = [];
      const err: any = await service
        .close(ROUTE_ID, {
          declared_cash: 200,
          cash_register_session_id: 77,
        } as any)
        .catch((e) => e);
      expect(err.errorCode).toBe('DISPATCH_ROUTE_CASH_SESSION_INVALID');
      expect(err.getStatus()).toBe(409);
      expect(cashSettlementMock.recordRouteCloseMovements).not.toHaveBeenCalled();
      expect(prismaMock.dispatch_routes.update).not.toHaveBeenCalled();
    });

    it('cierre válido: movimientos con responsable = opened_by (el que liquida) y persiste sesión/responsable', async () => {
      prismaMock.lockedSessionRows = [{ id: 77, opened_by: USER_ID }];
      await service.close(ROUTE_ID, {
        declared_cash: 200,
        cash_register_session_id: 77,
      } as any);
      expect(cashSettlementMock.recordRouteCloseMovements).toHaveBeenCalledWith(
        prismaMock,
        expect.objectContaining({
          store_id: STORE_ID,
          route_id: ROUTE_ID,
          session_id: 77,
          responsible_user_id: USER_ID,
        }),
      );
      expect(prismaMock.dispatch_routes.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'closed',
            settlement_cash_session_id: 77,
            settlement_cash_user_id: USER_ID,
            cash_settled_at: expect.any(Date),
          }),
        }),
      );
    });

    it('B20: la sesión de otro usuario se rechaza con CASH_SESSION_REQUIRED_001 y no asienta nada', async () => {
      prismaMock.lockedSessionRows = [{ id: 77, opened_by: USER_ID + 1 }];
      const err: any = await service
        .close(ROUTE_ID, { declared_cash: 200, cash_register_session_id: 77 } as any)
        .catch((e) => e);
      expect(err.errorCode).toBe('CASH_SESSION_REQUIRED_001');
      expect(err.getStatus()).toBe(409);
      expect(cashSettlementMock.recordRouteCloseMovements).not.toHaveBeenCalled();
      expect(prismaMock.dispatch_routes.update).not.toHaveBeenCalled();
    });

    it('sin caja requerida y sin sesión: cierra sin movimientos', async () => {
      await service.close(ROUTE_ID, { declared_cash: 200 } as any);
      expect(cashSettlementMock.recordRouteCloseMovements).not.toHaveBeenCalled();
      const data = prismaMock.dispatch_routes.update.mock.calls[0][0].data;
      expect(data.settlement_cash_session_id).toBeUndefined();
    });

    it('doble close: ruta ya cerrada bajo lock => 409 DISPATCH_ROUTE_ALREADY_CLOSED', async () => {
      prismaMock.lockedRouteStatus = 'closed';
      const err: any = await service
        .close(ROUTE_ID, { declared_cash: 200 } as any)
        .catch((e) => e);
      expect(err.errorCode).toBe('DISPATCH_ROUTE_ALREADY_CLOSED');
      expect(err.getStatus()).toBe(409);
      expect(cashSettlementMock.recordRouteCloseMovements).not.toHaveBeenCalled();
      expect(prismaMock.dispatch_routes.update).not.toHaveBeenCalled();
    });
  });

  // ── QUI-492: existencia de la parada (404) antes que estado de planilla (400) ──
  describe('orden de validación: parada inexistente (404) antes que estado de planilla (400)', () => {
    const cases: Array<[string, string, (s: RouteFlowService) => Promise<any>]> = [
      [
        'settleStop',
        'closed',
        (s) => s.settleStop(ROUTE_ID, 99999999, { result: 'delivered' } as any),
      ],
      ['startStop', 'closed', (s) => s.startStop(ROUTE_ID, 99999999)],
      [
        'releaseStop',
        'closed',
        (s) => s.releaseStop(ROUTE_ID, 99999999, { reason: 'x' } as any),
      ],
    ];

    it.each(cases)(
      '%s: planilla %s + parada inexistente => NotFoundException',
      async (_name, status, call) => {
        prismaMock.dispatch_routes.findFirst.mockResolvedValue(
          buildRoute({ status }),
        );
        prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(null);
        await expect(call(service)).rejects.toBeInstanceOf(NotFoundException);
      },
    );

    it.each(cases)(
      '%s: planilla %s + parada existente => BadRequestException por estado de planilla',
      async (_name, status, call) => {
        prismaMock.dispatch_routes.findFirst.mockResolvedValue(
          buildRoute({ status }),
        );
        prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(buildStop());
        const err: any = await call(service).catch((e) => e);
        expect(err).toBeInstanceOf(BadRequestException);
        expect(err.message).toContain(`'${status}'`);
        expect(prismaMock.dispatch_route_stops.updateMany).not.toHaveBeenCalled();
      },
    );
  });
  describe('datáfono pendiente: no está pagada y no se recauda en ruta', () => {
    const cardStop = (payment_state: string) =>
      buildStop({
        dispatch_note: {
          ...buildStop().dispatch_note,
          grand_total: new Prisma.Decimal(100),
          order: {
            state: 'shipped',
            grand_total: new Prisma.Decimal(100),
            remaining_balance: new Prisma.Decimal(0),
            payments: [
              {
                state: payment_state,
                amount: new Prisma.Decimal(100),
                withheld_amount: new Prisma.Decimal(0),
                store_payment_method: { system_payment_method: { type: 'voucher' } },
              },
            ],
          },
        },
      });

    it('con recaudo: pide «Registrar pago» en la orden, sin decir que está pagada', async () => {
      prismaMock.dispatch_routes.findFirst.mockResolvedValue(buildRoute());
      prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(cardStop('pending'));

      const err: any = await service
        .settleStop(ROUTE_ID, STOP_ID, { result: 'delivered', collected_amount: 100 } as any)
        .catch((e) => e);

      expect(err.errorCode).toBe('DISPATCH_ROUTE_STOP_CARD_TERMINAL_DUE');
      expect(err.message).toContain('datáfono');
      expect(err.message).toContain('«Registrar pago»');
      expect(err.message).not.toContain('ya está pagada');
      expect(prismaMock.dispatch_route_stops.updateMany).not.toHaveBeenCalled();
    });

    it('pago ya confirmado: vuelve el mensaje de orden pagada', async () => {
      prismaMock.dispatch_routes.findFirst.mockResolvedValue(buildRoute());
      prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(cardStop('succeeded'));

      await expect(
        service.settleStop(ROUTE_ID, STOP_ID, {
          result: 'delivered',
          collected_amount: 100,
        } as any),
      ).rejects.toMatchObject({ errorCode: 'DISPATCH_ROUTE_STOP_ALREADY_PAID' });
    });

    it.each([
      ['pending', 100],
      ['succeeded', 0],
    ])('la planilla leída con el pago %s expone card_due_amount %d y sigue sin recaudo', (state, due) => {
      const route = (service as any).withDerivedStopPrepaid({ stops: [cardStop(state)] });
      expect(route.stops[0]).toMatchObject({
        is_prepaid: true,
        pending_amount: 0,
        card_due_amount: due,
      });
    });
  });
  describe('prepagada: nunca se cobra, sea cual sea el resultado', () => {
    // Order already paid → DERIVED prepaid.
    const prepaidStop = () =>
      buildStop({
        dispatch_note: {
          ...buildStop().dispatch_note,
          order: { remaining_balance: new Prisma.Decimal(0) },
        },
      });

    it.each([['delivered'], ['rejected']])(
      '%s con recaudo sobre una prepagada → DISPATCH_ROUTE_STOP_ALREADY_PAID sin escribir',
      async (result) => {
        prismaMock.dispatch_routes.findFirst.mockResolvedValue(buildRoute());
        prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(prepaidStop());

        await expect(
          service.settleStop(ROUTE_ID, STOP_ID, {
            result,
            collected_amount: 50,
          } as any),
        ).rejects.toMatchObject({ errorCode: 'DISPATCH_ROUTE_STOP_ALREADY_PAID' });
        expect(prismaMock.dispatch_route_stops.updateMany).not.toHaveBeenCalled();
        expect(cashSettlementMock.emitPaymentReceived).not.toHaveBeenCalled();
      },
    );

    it('prepagada entregada con recaudo 0 se liquida sin evento de pago', async () => {
      prismaMock.dispatch_routes.findFirst.mockResolvedValue(buildRoute());
      prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(prepaidStop());

      await service.settleStop(ROUTE_ID, STOP_ID, {
        result: 'delivered',
        collected_amount: 0,
        payment_method: 'prepaid',
      } as any);

      expect(prismaMock.dispatch_route_stops.updateMany).toHaveBeenCalledTimes(1);
      expect(cashSettlementMock.emitPaymentReceived).not.toHaveBeenCalled();
    });
  });

  it('rechazo con motivo: el motivo queda en el historial (mismo campo que la liberación)', async () => {
    prismaMock.dispatch_routes.findFirst.mockResolvedValue(buildRoute());
    prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(buildStop());

    await service.settleStop(ROUTE_ID, STOP_ID, {
      result: 'rejected',
      collected_amount: 0,
      reason: 'Local cerrado',
    } as any);

    expect(prismaMock.dispatch_route_stop_history.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'settle',
        to_status: 'rejected',
        reason: 'Local cerrado',
      }),
    });
  });

  describe('settleStopsAtomically — carga con IA, todo o nada', () => {
    const stopsById: Record<number, any> = {};
    beforeEach(() => {
      stopsById[55] = buildStop({ id: 55 });
      stopsById[56] = buildStop({ id: 56, dispatch_note_id: 901 });
      prismaMock.dispatch_routes.findFirst.mockResolvedValue(buildRoute());
      prismaMock.dispatch_route_stops.findFirst.mockImplementation(
        (args: any) => stopsById[args.where.id] ?? null,
      );
    });

    it('valida todo antes de escribir: una parada inválida → 400 y nada aplicado', async () => {
      const extra = jest.fn();
      await expect(
        service.settleStopsAtomically(
          ROUTE_ID,
          [
            { kind: 'settle', stop_id: 55, dto: { result: 'delivered', collected_amount: 200 } as any },
            // Cobro corto en contra entrega → COLLECTION_MISMATCH.
            { kind: 'settle', stop_id: 56, dto: { result: 'delivered', collected_amount: 10 } as any },
          ],
          extra,
        ),
      ).rejects.toMatchObject({ errorCode: 'DISPATCH_ROUTE_BATCH_INVALID' });

      expect(prismaMock.$transaction).not.toHaveBeenCalled();
      expect(prismaMock.dispatch_route_stops.updateMany).not.toHaveBeenCalled();
      expect(extra).not.toHaveBeenCalled();
      expect(cashSettlementMock.emitPaymentReceived).not.toHaveBeenCalled();
    });

    it('fallo a mitad de la transacción: se propaga, sin eventos post-commit', async () => {
      // Real rollback is Postgres; here we assert the writes share ONE
      // transaction and that a mid-batch failure emits nothing.
      const extra = jest.fn().mockRejectedValue(new Error('P2020'));
      await expect(
        service.settleStopsAtomically(
          ROUTE_ID,
          [
            { kind: 'settle', stop_id: 55, dto: { result: 'delivered', collected_amount: 200 } as any },
            { kind: 'release', stop_id: 56, reason: 'Reprogramada' },
          ],
          extra,
        ),
      ).rejects.toThrow('P2020');

      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
      expect(cashSettlementMock.emitPaymentReceived).not.toHaveBeenCalled();
      expect(eventEmitterMock.emit).not.toHaveBeenCalled();
    });

    it('todo en UNA transacción y eventos solo después del commit', async () => {
      const extra = jest.fn().mockResolvedValue(undefined);
      const settled = await service.settleStopsAtomically(
        ROUTE_ID,
        [
          { kind: 'settle', stop_id: 55, dto: { result: 'delivered', collected_amount: 200, payment_method: 'cash' } as any },
          { kind: 'release', stop_id: 56, reason: 'Reprogramada' },
        ],
        extra,
      );

      expect(settled).toEqual([
        { stop_id: 55, result: 'delivered' },
        { stop_id: 56, result: 'released' },
      ]);
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
      expect(extra).toHaveBeenCalledTimes(1);
      expect(prismaMock.dispatch_route_stop_history.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          stop_id: 56,
          action: 'release',
          to_status: 'released',
          reason: 'Reprogramada',
        }),
      });
      expect(cashSettlementMock.emitPaymentReceived).toHaveBeenCalledTimes(1);
      expect(eventEmitterMock.emit).toHaveBeenCalledWith(
        'dispatch_note.delivered',
        expect.objectContaining({ dispatch_note_id: 900 }),
      );
    });
    it('stop_id repetido en el lote → 400 sin transacción ni eventos', async () => {
      await expect(
        service.settleStopsAtomically(ROUTE_ID, [
          { kind: 'settle', stop_id: 55, dto: { result: 'delivered', collected_amount: 200 } as any },
          { kind: 'settle', stop_id: 55, dto: { result: 'delivered', collected_amount: 200 } as any },
        ]),
      ).rejects.toMatchObject({ errorCode: 'DISPATCH_ROUTE_BATCH_INVALID' });
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
      expect(cashSettlementMock.emitPaymentReceived).not.toHaveBeenCalled();
    });

    it('concurrencia: si la parada cambió de estado (count 0) se revierte todo sin eventos', async () => {
      prismaMock.dispatch_route_stops.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });
      const extra = jest.fn();
      await expect(
        service.settleStopsAtomically(
          ROUTE_ID,
          [
            { kind: 'settle', stop_id: 55, dto: { result: 'delivered', collected_amount: 200 } as any },
            { kind: 'settle', stop_id: 56, dto: { result: 'delivered', collected_amount: 200 } as any },
          ],
          extra,
        ),
      ).rejects.toMatchObject({ errorCode: 'DISPATCH_ROUTE_STOP_ALREADY_SETTLED' });
      expect(extra).not.toHaveBeenCalled();
      expect(cashSettlementMock.emitPaymentReceived).not.toHaveBeenCalled();
      expect(eventEmitterMock.emit).not.toHaveBeenCalled();
    });

    describe('dos remisiones de la misma orden con abono (QUI-1376)', () => {
      // Orden de 400 con abono de 100: se deben 300 entre dos remisiones de 200.
      beforeEach(() => {
        for (const [id, dispatch_note_id] of [[55, 900], [56, 901]]) {
          const stop = buildStop({ id, dispatch_note_id });
          stopsById[id] = {
            ...stop,
            dispatch_note: {
              ...stop.dispatch_note,
              id: dispatch_note_id,
              order_id: 77,
              order: { remaining_balance: 300, payment_form: '1' },
            },
          };
        }
      });
      const settle = (...amounts: number[]) =>
        service.settleStopsAtomically(
          ROUTE_ID,
          amounts.map((collected_amount, i) => ({
            kind: 'settle',
            stop_id: 55 + i,
            dto: { result: 'delivered', collected_amount, payment_method: 'cash' } as any,
          })),
        );

      it('pide 200 y 100, no 200 y 200', async () => {
        await expect(settle(200, 200)).rejects.toMatchObject({
          errorCode: 'DISPATCH_ROUTE_BATCH_INVALID',
        });
        expect(prismaMock.$transaction).not.toHaveBeenCalled();
        await expect(settle(200, 100)).resolves.toHaveLength(2);
      });

      it('la que ya no debe nada queda como pagada, sin recaudo', async () => {
        stopsById[55].dispatch_note.order.remaining_balance = 200;
        stopsById[56].dispatch_note.order.remaining_balance = 200;
        await settle(200, 0);
        const written = prismaMock.dispatch_route_stops.updateMany.mock.calls.map(
          ([{ data }]: any) => [data.collected_amount, data.payment_method],
        );
        expect(written).toEqual([[200, 'cash'], [0, 'prepaid']]);
      });
    });

    it('un error inesperado al validar (no HTTP) se propaga tal cual', async () => {
      prismaMock.dispatch_route_stops.findFirst.mockRejectedValueOnce(new Error('db down'));
      await expect(
        service.settleStopsAtomically(ROUTE_ID, [
          { kind: 'settle', stop_id: 55, dto: { result: 'delivered', collected_amount: 200 } as any },
        ]),
      ).rejects.toThrow('db down');
    });

    it('un evento post-commit que falla no impide los de las demás paradas', async () => {
      cashSettlementMock.emitPaymentReceived
        .mockRejectedValueOnce(new Error('bus caído'))
        .mockResolvedValueOnce(undefined);
      const settled = await service.settleStopsAtomically(ROUTE_ID, [
        { kind: 'settle', stop_id: 55, dto: { result: 'delivered', collected_amount: 200, payment_method: 'cash' } as any },
        { kind: 'settle', stop_id: 56, dto: { result: 'delivered', collected_amount: 200, payment_method: 'cash' } as any },
      ]);
      expect(settled).toHaveLength(2);
      expect(cashSettlementMock.emitPaymentReceived).toHaveBeenCalledTimes(2);
    });
  });

  // ── QUI-660 r3 (P2-1): conductor esperado bajo el lock de la fila ─────
  describe('expectedDriverUserId — el motor re-exige el conductor bajo FOR UPDATE', () => {
    const DRIVER = 9;
    let lockedDriver: number | null;
    const driverLockCalls = () =>
      prismaMock.$queryRaw.mock.calls.filter((c: [TemplateStringsArray]) =>
        c[0].join('?').includes('SELECT driver_user_id'),
      );
    const routeWithDriver = (overrides: any = {}) =>
      buildRoute({
        is_carrier_route: false,
        is_primary_driver_external: false,
        driver_user_id: DRIVER,
        ...overrides,
      });
    const dispatchableStop = () =>
      buildStop({
        status: 'pending',
        dispatch_note: {
          ...buildStop().dispatch_note,
          customer_address: { address_line1: 'Calle 1', city: 'Bogota' },
        },
      });
    const closedStops = [
      {
        id: 1,
        route_id: ROUTE_ID,
        status: 'delivered',
        result: 'delivered',
        is_prepaid: false,
        payment_method: 'cash',
        collected_amount: new Prisma.Decimal(200),
        anticipo_amount: new Prisma.Decimal(0),
        change_amount: new Prisma.Decimal(0),
        withholding_amount: new Prisma.Decimal(0),
        credit_amount: new Prisma.Decimal(0),
        dispatch_note: null,
      },
    ];

    /** Each case: arrange the route, then call the method with `opts`. */
    const cases: Array<
      [string, () => void, (opts?: { expectedDriverUserId?: number }) => Promise<unknown>]
    > = [
      [
        'dispatch',
        () => {
          const r = routeWithDriver({ status: 'draft', stops: [dispatchableStop()] });
          prismaMock.dispatch_routes.findFirst.mockResolvedValue(r);
          prismaMock.dispatch_routes.update.mockResolvedValue({ ...r, status: 'dispatched' });
        },
        (opts) => service.dispatch(ROUTE_ID, opts),
      ],
      [
        'startStop',
        () => {
          prismaMock.dispatch_routes.findFirst.mockResolvedValue(
            routeWithDriver({ status: 'dispatched' }),
          );
          prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(
            buildStop({ status: 'pending' }),
          );
        },
        (opts) => service.startStop(ROUTE_ID, STOP_ID, opts),
      ],
      [
        'settleStop',
        () => {
          prismaMock.dispatch_routes.findFirst.mockResolvedValue(routeWithDriver());
          prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(buildStop());
        },
        (opts) =>
          service.settleStop(
            ROUTE_ID,
            STOP_ID,
            { result: 'delivered', collected_amount: 200, payment_method: 'cash' } as any,
            opts,
          ),
      ],
      [
        'releaseStop',
        () => {
          prismaMock.dispatch_routes.findFirst.mockResolvedValue(routeWithDriver());
          prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(buildStop());
        },
        (opts) => service.releaseStop(ROUTE_ID, STOP_ID, { reason: 'x' } as any, opts),
      ],
      [
        'reorderStops',
        () => {
          prismaMock.dispatch_routes.findFirst.mockResolvedValue(
            routeWithDriver({ status: 'dispatched' }),
          );
          prismaMock.dispatch_route_stops.findMany.mockResolvedValue([{ id: STOP_ID }]);
        },
        (opts) =>
          service.reorderStops(ROUTE_ID, { order: [{ stopId: STOP_ID, sequence: 1 }] }, opts),
      ],
      [
        'close',
        () => {
          const r = routeWithDriver({
            stops: closedStops,
            vehicle_id: null,
            external_carrier_supplier_id: null,
            shipping_method_id: null,
          });
          prismaMock.dispatch_routes.findFirst.mockResolvedValue(r);
          prismaMock.dispatch_routes.findFirstOrThrow.mockResolvedValue(r);
          prismaMock.dispatch_routes.update.mockImplementation((a: any) => ({
            ...r,
            ...a.data,
          }));
        },
        (opts) => service.close(ROUTE_ID, { declared_cash: 200 } as any, opts),
      ],
    ];

    const writeMocks = () => [
      prismaMock.dispatch_routes.update,
      prismaMock.dispatch_route_stops.update,
      prismaMock.dispatch_route_stops.updateMany,
      prismaMock.dispatch_route_stop_history.create,
    ];

    beforeEach(() => {
      lockedDriver = DRIVER;
      const defaultQueryRaw = prismaMock.$queryRaw.getMockImplementation();
      prismaMock.$queryRaw.mockImplementation((strings: TemplateStringsArray, ...rest: unknown[]) =>
        strings.join('?').includes('SELECT driver_user_id')
          ? [{ driver_user_id: lockedDriver, is_primary_driver_external: false }]
          : defaultQueryRaw(strings, ...rest),
      );
    });

    it.each(cases)(
      '%s: conductor bloqueado distinto al esperado → 404 CARRIER_NO_ACTIVE_ROUTE y sin escritura',
      async (_name, arrange, call) => {
        arrange();
        lockedDriver = 8; // la tienda reasignó entre la lectura y la escritura
        const err: any = await call({ expectedDriverUserId: DRIVER }).catch((e) => e);
        expect(err).toBeInstanceOf(VendixHttpException);
        expect(err.errorCode).toBe('CARRIER_NO_ACTIVE_ROUTE');
        expect(err.getStatus()).toBe(404);
        expect(driverLockCalls()).toHaveLength(1);
        const sql = driverLockCalls()[0][0].join('?');
        expect(sql).toContain('FOR UPDATE');
        expect(sql).toContain('store_id');
        for (const write of writeMocks()) expect(write).not.toHaveBeenCalled();
        expect(eventEmitterMock.emit).not.toHaveBeenCalled();
      },
    );

    it.each(cases)('%s: conductor bloqueado igual al esperado → escribe', async (_name, arrange, call) => {
      arrange();
      await call({ expectedDriverUserId: DRIVER });
      expect(driverLockCalls()).toHaveLength(1);
      expect(writeMocks().some((w) => w.mock.calls.length > 0)).toBe(true);
    });

    it.each(cases)('%s: sin opts no consulta el conductor (panel igual que antes)', async (_name, arrange, call) => {
      arrange();
      await call();
      expect(driverLockCalls()).toHaveLength(0);
      expect(writeMocks().some((w) => w.mock.calls.length > 0)).toBe(true);
    });
  });

  // ── QUI-660 r3 (P2-2): aviso «planilla actualizada» al repartidor ────
  describe('dispatch_route.carrier_route_updated', () => {
    const updatedEvents = () =>
      eventEmitterMock.emit.mock.calls.filter(
        (c: [string]) => c[0] === 'dispatch_route.carrier_route_updated',
      );
    const draftAssigned = (overrides: any = {}) =>
      buildRoute({
        status: 'draft',
        is_carrier_route: false,
        is_primary_driver_external: false,
        driver_user_id: 9,
        stops: [
          buildStop({
            status: 'pending',
            dispatch_note: {
              ...buildStop().dispatch_note,
              customer_address: { address_line1: 'Calle 1', city: 'Bogota' },
            },
          }),
        ],
        ...overrides,
      });

    it('la tienda despacha una planilla asignada → avisa al conductor (dispatched)', async () => {
      context.user_id = 42;
      const r = draftAssigned();
      prismaMock.dispatch_routes.findFirst.mockResolvedValue(r);
      prismaMock.dispatch_routes.update.mockResolvedValue({ ...r, status: 'dispatched' });
      await service.dispatch(ROUTE_ID);
      expect(updatedEvents()).toEqual([
        [
          'dispatch_route.carrier_route_updated',
          {
            store_id: STORE_ID,
            route_id: ROUTE_ID,
            route_number: 'PLN2606190001',
            driver_user_id: 9,
            change: 'dispatched',
          },
        ],
      ]);
    });

    it('el propio conductor despacha → sin aviso', async () => {
      context.user_id = 9;
      const r = draftAssigned();
      prismaMock.dispatch_routes.findFirst.mockResolvedValue(r);
      prismaMock.dispatch_routes.update.mockResolvedValue({ ...r, status: 'dispatched' });
      await service.dispatch(ROUTE_ID);
      expect(updatedEvents()).toHaveLength(0);
    });

    it('liquidar desde el panel → stop_updated', async () => {
      context.user_id = 42;
      prismaMock.dispatch_routes.findFirst.mockResolvedValue(
        buildRoute({ is_carrier_route: false, is_primary_driver_external: false, driver_user_id: 9 }),
      );
      prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(buildStop());
      await service.settleStop(ROUTE_ID, STOP_ID, {
        result: 'delivered',
        collected_amount: 200,
        payment_method: 'cash',
      } as any);
      expect(updatedEvents()).toHaveLength(1);
      expect(updatedEvents()[0][1].change).toBe('stop_updated');
    });

    // QUI-660 r5 (P3): iniciar una parada desde el panel también avisa.
    const arrangeStart = () => {
      prismaMock.dispatch_routes.findFirst.mockResolvedValue(
        buildRoute({
          status: 'dispatched',
          is_carrier_route: false,
          is_primary_driver_external: false,
          driver_user_id: 9,
        }),
      );
      prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(
        buildStop({ status: 'pending' }),
      );
    };

    it('iniciar una parada desde el panel → stop_updated', async () => {
      context.user_id = 42;
      arrangeStart();
      await service.startStop(ROUTE_ID, STOP_ID);
      expect(updatedEvents()).toEqual([
        [
          'dispatch_route.carrier_route_updated',
          {
            store_id: STORE_ID,
            route_id: ROUTE_ID,
            route_number: 'PLN2606190001',
            driver_user_id: 9,
            change: 'stop_updated',
          },
        ],
      ]);
    });

    it('el propio conductor inicia la parada → sin aviso', async () => {
      context.user_id = 9;
      arrangeStart();
      await service.startStop(ROUTE_ID, STOP_ID);
      expect(updatedEvents()).toHaveLength(0);
    });
  });
});
