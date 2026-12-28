import { OrderFlowService } from './order-flow.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from 'src/common/errors';
import { BadRequestException } from '@nestjs/common';

/**
 * QUI-557 — Carril FORZADO de la máquina de estados
 * ({@link OrderFlowService.forceOrderState}).
 *
 * Los botones "manuales" de la página de detalle pegan a
 * `PATCH /store/orders/:id {"state":...}`, y ese endpoint escribía
 * `orders.state` en crudo: sin efectos, sin eventos y sin liberar reservas.
 * `cancelled` dejaba `stock_reservations` activas restando de
 * `quantity_available` (el falso "sin stock" del ticket), y `shipped` nunca
 * emitía `order.shipped`, así que el OrderAutoFulfillmentListener jamás
 * consumía la reserva original de una orden de alcance ORGANIZATION.
 *
 * La invariante que fijan estos tests, y la razón por la que el fix no es un
 * comentario sino código compartido: **forzar saltea precondiciones, NUNCA
 * efectos**. `forceOrderState` despacha a los MISMOS métodos canónicos con
 * `force = true`, así que la cadena de efectos no es una copia que haya que
 * mantener sincronizada.
 *
 * Contraparte igual de importante: el carril estricto (`/flow/*`) sigue
 * rechazando lo que rechazaba. Sin esos dos tests, un `force` mal cableado
 * (p. ej. con default `true`) pasaría desapercibido.
 */
describe('OrderFlowService — carril forzado (QUI-557)', () => {
  let service: OrderFlowService;
  let prismaMock: any;
  let eventEmitterMock: { emit: jest.Mock };
  let stockLevelManagerMock: { releaseReservationsByReference: jest.Mock };

  const ORDER_ID = 607;
  const STORE_ID = 10;

  /** Orden mínima con la forma que consumen los tres métodos canónicos. */
  const buildOrder = (state: string, extra: Record<string, any> = {}) => ({
    id: ORDER_ID,
    order_number: 'ORD607',
    state,
    store_id: STORE_ID,
    delivery_type: 'home_delivery',
    shipping_method_id: null,
    internal_notes: null,
    payments: [],
    stores: { id: STORE_ID, organization_id: 1 },
    ...extra,
  });

  /** Fija el estado que verán `forceOrderState` y el canónico al que despacha. */
  const withOrder = (state: string, extra: Record<string, any> = {}) => {
    const order = buildOrder(state, extra);
    jest.spyOn(service as any, 'getOrder').mockResolvedValue(order);
    return order;
  };

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(42);

    prismaMock = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: ORDER_ID, state: 'processing' }]),
      orders: {
        findFirst: jest.fn().mockResolvedValue({
          id: ORDER_ID,
          store_id: STORE_ID,
          stores: { organization_id: 1 },
        }),
        findUnique: jest.fn().mockResolvedValue({ internal_notes: null }),
        update: jest.fn().mockResolvedValue({ id: ORDER_ID, store_id: STORE_ID }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      payments: { update: jest.fn() },
      // `cancelOrder` pre-clasifica los ítems del KDS antes del claim
      // (`d741eab7f`). Sin esta entrada el mock devolvía `undefined` y los dos
      // tests de cancelación forzada morían en `order_items.findMany`. Lista
      // vacía = ninguna línea disparada, que es el escenario que estos tests
      // miden (liberación de reservas + claim atómico), no la rama KDS.
      order_items: { findMany: jest.fn().mockResolvedValue([]) },
      kitchen_ticket_items: { findMany: jest.fn().mockResolvedValue([]) },
      // ADR-12 (I.2): `cancelOrder` interroga el gate fiscal y la CxC in-tx
      // antes del claim. Vacíos = orden sin factura ni fiado, el escenario
      // que estos tests miden (claim atómico + precondiciones forzadas).
      invoices: { findMany: jest.fn().mockResolvedValue([]) },
      dispatch_notes: { findFirst: jest.fn().mockResolvedValue(null) },
      accounts_receivable: { findMany: jest.fn().mockResolvedValue([]) },
      refunds: { findMany: jest.fn().mockResolvedValue([]) },
      order_installments: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      $transaction: jest.fn((cb: any) => cb(prismaMock)),
    };

    eventEmitterMock = { emit: jest.fn() };
    stockLevelManagerMock = {
      releaseReservationsByReference: jest.fn().mockResolvedValue(undefined),
      updateStock: jest.fn(),
    } as any;

    // 9 args del constructor, en orden: prisma, eventEmitter, settings,
    // sessions, movements, stockLevelManager, orderEta, orderStockCommit, auditService.
    service = new OrderFlowService(
      prismaMock as unknown as StorePrismaService,
      eventEmitterMock as any,
      {} as any,
      {} as any,
      {} as any,
      stockLevelManagerMock as any,
      {} as any,
      {} as any,
      { log: jest.fn(), logCustom: jest.fn() } as any,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  describe('la transición ilegal se escribe igual, pero por el único escritor', () => {
    it('delivered -> processing por carril genérico exige motivo y se audita forced:true', async () => {
      withOrder('delivered');
      const updateState = jest.spyOn(service as any, 'updateOrderState')
        .mockResolvedValue({ id: ORDER_ID, state: 'processing' });

      await service.forceOrderState(ORDER_ID, 'processing', {
        reason: '  Reabrir por entrega errónea  ',
      });

      expect(updateState).toHaveBeenCalledWith(
        ORDER_ID, 'processing', {},
        expect.objectContaining({ deliveredReversalOwner: 'forced', inTx: expect.anything() }),
      );
      const written = JSON.parse(
        prismaMock.orders.update.mock.calls.at(-1)[0].data.internal_notes,
      );
      expect(written._flow_metadata.forced_transition).toEqual(
        expect.objectContaining({
          from: 'delivered', to: 'processing', forced: true,
          reason: 'Reabrir por entrega errónea', user_id: 42,
        }),
      );
    });

    it('delivered -> processing sin motivo se rechaza antes de escribir', async () => {
      withOrder('delivered');
      const updateState = jest.spyOn(service as any, 'updateOrderState');
      await expect(service.forceOrderState(ORDER_ID, 'processing', {
        reason: '   ',
      })).rejects.toMatchObject({
        errorCode: 'ORD_DELIVERED_REVERSAL_REASON_REQUIRED_001',
      });
      expect(updateState).not.toHaveBeenCalled();
      expect(prismaMock.orders.update).not.toHaveBeenCalled();
    });

    it('no anuncia la arista reservada entre las transiciones genéricas', async () => {
      withOrder('delivered');
      await expect(service.getValidTransitions(ORDER_ID)).resolves.toEqual([
        'finished', 'refunded',
      ]);
    });

    describe('QUI-1361: una venta a crédito cancelada solo vuelve con «Reactivar»', () => {
      const ALL = ['draft', 'created', 'pending_payment', 'processing', 'shipped', 'delivered', 'finished', 'refunded'] as const;

      it.each(ALL)('cancelada -> %s se rechaza sin escribir nada y nombra «Reactivar»', async (target) => {
        withOrder('cancelled', { payment_form: '2' });
        const error: any = await service.forceOrderState(ORDER_ID, target, { reason: 'manual' }).catch((e) => e);
        expect(error).toMatchObject({ errorCode: 'ORD_CREDIT_REACTIVATE_REQUIRED_001' });
        expect(error.message).toContain('«Reactivar»');
        expect(prismaMock.$transaction).not.toHaveBeenCalled();
        expect(prismaMock.orders.update).not.toHaveBeenCalled();
        expect(eventEmitterMock.emit).not.toHaveBeenCalled();
      });

      it('QUI-1406: no se saca de «Cancelada» mientras se le pide a Addi cancelar la compra', async () => {
        withOrder('cancelled', { payments: [{ gateway_response: { late_return: { status: 'asking' } } }] });
        await expect(service.forceOrderState(ORDER_ID, 'processing', { reason: 'manual' })).rejects.toMatchObject({
          errorCode: 'PAY_ADDI_RETURNING_001',
        });
        expect(prismaMock.$transaction).not.toHaveBeenCalled();
      });

      it('una venta de contado cancelada se sigue pudiendo forzar', async () => {
        withOrder('cancelled', { payment_form: '1' });
        const updateState = jest.spyOn(service as any, 'updateOrderState').mockResolvedValue({ id: ORDER_ID });
        await service.forceOrderState(ORDER_ID, 'processing', { reason: 'manual' });
        expect(updateState).toHaveBeenCalled();
      });

      it.each(['processing', 'finished'])(
        'si otra persona la cancela mientras se pasa a %s, el cambio no se escribe',
        async (target) => {
          prismaMock.orders.findUnique.mockResolvedValue({
            state: 'created', store_id: STORE_ID, order_number: 'ORD607', payment_form: '2', payments: [],
          });
          prismaMock.$queryRaw.mockResolvedValue([{ id: ORDER_ID, state: 'cancelled' }]);
          jest.spyOn(service as any, 'findLineAwaitingKitchenDelivery').mockResolvedValue(null);
          await expect((service as any).updateOrderState(ORDER_ID, target))
            .rejects.toMatchObject({ errorCode: 'ORD_CREDIT_REACTIVATE_REQUIRED_001' });
          expect(prismaMock.orders.update).not.toHaveBeenCalled();
        },
      );

      it('ningún otro flujo que use el escritor interno la saca de «Cancelada»; «Reactivar» sí', async () => {
        prismaMock.orders.findUnique.mockResolvedValue({
          state: 'cancelled', store_id: STORE_ID, order_number: 'ORD607', payment_form: '2', payments: [],
        });
        await expect((service as any).updateOrderState(ORDER_ID, 'processing'))
          .rejects.toMatchObject({ errorCode: 'ORD_CREDIT_REACTIVATE_REQUIRED_001' });
        prismaMock.outbox_events = { create: jest.fn().mockResolvedValue({}) };
        (service as any).orderHistoryService = { record: jest.fn().mockResolvedValue(null) };
        await (service as any).updateOrderState(ORDER_ID, 'processing', {}, { creditReactivation: true });
        expect(prismaMock.orders.update).toHaveBeenCalledTimes(1);
      });
    });

    it('bloquea el escritor interno sin dueño KDS ni forzado', async () => {
      prismaMock.orders.findUnique.mockResolvedValueOnce({
        state: 'delivered', store_id: STORE_ID, order_number: 'ORD607',
      });
      await expect((service as any).updateOrderState(ORDER_ID, 'processing'))
        .rejects.toMatchObject({ errorCode: 'ORD_DELIVERED_REVERSAL_OWNER_001' });
      expect(prismaMock.orders.update).not.toHaveBeenCalled();
    });

    it('validateTransition reconoce la arista sólo para el puente KDS', () => {
      expect(() => (service as any).validateTransition('delivered', 'processing'))
        .toThrow(VendixHttpException);
      expect(() => (service as any).validateTransition('delivered', 'processing', 'kitchen_bridge'))
        .not.toThrow();
    });

    it('shipped -> created (arista inexistente) llega a updateOrderState', async () => {
      // VALID_TRANSITIONS.shipped === ['delivered'], así que 'created' es
      // imposible por el carril estricto.
      withOrder('shipped');
      const updateState = jest
        .spyOn(service as any, 'updateOrderState')
        .mockResolvedValue({ id: ORDER_ID, state: 'created' });

      await service.forceOrderState(ORDER_ID, 'created', { reason: 'manual' });

      expect(updateState).toHaveBeenCalledWith(
        ORDER_ID, 'created', {},
        { inTx: { tx: prismaMock, afterCommit: expect.any(Array) } },
      );
    });

    it('estado sin inventario: el cambio y el state_forced van en UNA sola transacción', async () => {
      // Si el state_forced falla, el cambio de estado hace rollback con él:
      // nunca queda un forzado aplicado sin su evento ni su motivo.
      withOrder('shipped');
      const updateState = jest
        .spyOn(service as any, 'updateOrderState')
        .mockResolvedValue({ id: ORDER_ID, state: 'created' });
      const record = jest.fn().mockRejectedValue(new Error('trigger falló'));
      (service as any).orderHistoryService = { record };

      await expect(
        service.forceOrderState(ORDER_ID, 'created', { reason: 'desatascar' }),
      ).rejects.toThrow('trigger falló');

      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
      const txUsed = (updateState.mock.calls[0][3] as any).inTx.tx;
      expect(record.mock.calls[0][0]).toBe(txUsed);
    });

    it('estado sin inventario: order.status_changed se publica solo tras el commit', async () => {
      withOrder('shipped');
      const published = jest.fn();
      jest
        .spyOn(service as any, 'updateOrderState')
        .mockImplementation(async (...args: any[]) => {
          args[3].inTx.afterCommit.push(published);
          expect(published).not.toHaveBeenCalled();
          return { id: ORDER_ID, state: 'created' };
        });

      await service.forceOrderState(ORDER_ID, 'created', { reason: 'manual' });

      expect(published).toHaveBeenCalledTimes(1);
    });

    it('marca forced=true y atribuye la forzada al usuario del contexto', async () => {
      withOrder('shipped');
      jest
        .spyOn(service as any, 'updateOrderState')
        .mockResolvedValue({ id: ORDER_ID });

      await service.forceOrderState(ORDER_ID, 'created', {
        reason: 'desatascar orden',
      });

      // La traza vive en internal_notes._flow_metadata: `orders` no tiene
      // columnas para esto y el ticket no justificaba una migración.
      const written = JSON.parse(
        prismaMock.orders.update.mock.calls.at(-1)[0].data.internal_notes,
      );
      expect(written._flow_metadata.forced_transition).toEqual(
        expect.objectContaining({
          from: 'shipped',
          to: 'created',
          forced: true,
          reason: 'desatascar orden',
          user_id: 42,
        }),
      );
    });

    it('Historial inmutable: escribe state_forced con motivo y autor en la misma transacción que la traza', async () => {
      withOrder('shipped');
      jest.spyOn(service as any, 'updateOrderState').mockResolvedValue({ id: ORDER_ID });
      const record = jest.fn().mockResolvedValue({ id: 1 });
      (service as any).orderHistoryService = { record };

      await service.forceOrderState(ORDER_ID, 'created', { reason: 'desatascar orden' });

      expect(prismaMock.$transaction).toHaveBeenCalled();
      expect(record).toHaveBeenCalledWith(prismaMock, {
        orderId: ORDER_ID,
        storeId: STORE_ID,
        organizationId: null,
        type: 'state_forced',
        fromState: 'shipped',
        toState: 'created',
        actorUserId: 42,
        payload: { forced: true, reason: 'desatascar orden', origin: 'force_state' },
      });
    });

    it('marca forced=false cuando la transición sí era legal', async () => {
      // El PATCH genérico también recibe transiciones válidas; distinguirlas
      // evita que la auditoría grite en casos normales.
      withOrder('processing');
      jest
        .spyOn(service as any, 'deliverOrder')
        .mockImplementation(async (...args: any[]) => {
          await args[3].afterStateWrite(prismaMock);
          return { id: ORDER_ID };
        });

      await service.forceOrderState(ORDER_ID, 'delivered', { reason: 'manual' });

      const written = JSON.parse(
        prismaMock.orders.update.mock.calls.at(-1)[0].data.internal_notes,
      );
      expect(written._flow_metadata.forced_transition.forced).toBe(false);
    });
  });

  describe('los efectos SÍ corren — es el daño que causaba el camino crudo', () => {
    it('shipped forzado emite order.shipped, que es lo que consume la reserva', async () => {
      // Desde 'created' y sin shipping_method_id: el carril estricto revienta
      // con ORD_SHIP_REQUIRED_001 antes de llegar al evento.
      withOrder('created', { shipping_method_id: null });
      jest
        .spyOn(service as any, 'updateOrderState')
        .mockResolvedValue({ id: ORDER_ID, state: 'shipped' });

      await service.forceOrderState(ORDER_ID, 'shipped', { reason: 'manual' });

      expect(eventEmitterMock.emit).toHaveBeenCalledWith(
        'order.shipped',
        expect.objectContaining({
          order_id: ORDER_ID,
          store_id: STORE_ID,
          organization_id: 1,
        }),
      );
    });

    it('force no convierte una entrega en anulación sin devolución', async () => {
      withOrder('delivered');
      await expect(service.forceOrderState(ORDER_ID, 'cancelled', {
        reason: 'anulada tras entrega',
      })).rejects.toMatchObject({ errorCode: 'ORD_CANCEL_STOCK_COMMITTED_001' });
      expect(stockLevelManagerMock.releaseReservationsByReference).not.toHaveBeenCalled();
      expect(prismaMock.orders.updateMany).not.toHaveBeenCalled();
    });

    it('cancelled forzado conserva el claim atómico anclado al estado leído', async () => {
      // Única excepción documentada al "solo updateOrderState escribe state":
      // cancelOrder usa un UPDATE condicional para serializar cancelaciones
      // concurrentes. Forzando NO se vuelve un UPDATE ciego — el WHERE sigue
      // filtrando por estado, ahora por el que se leyó.
      withOrder('processing');

      await service.forceOrderState(ORDER_ID, 'cancelled', { reason: 'manual' });

      expect(prismaMock.orders.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: ORDER_ID, state: { in: ['processing'] } },
          data: expect.objectContaining({ state: 'cancelled' }),
        }),
      );
    });

    it.each([
      ['after_fire_reused'],
      ['after_fire_waste'],
    ])('D9b: una línea entregada ya reversada desde la orden (%s) no bloquea cancelar la orden ni mueve stock otra vez', async (cancellation_type) => {
      // `cancelDeliveredOrderItem` already returned the units (restock) or kept them as waste; cancelling the
      // whole order afterwards (table or station account) only releases live reservations, never restocks again.
      withOrder('processing', {
        order_items: [
          {
            id: 1,
            inventory_committed: true,
            inventory_consumed_at_fire: false,
            delivered_at: new Date('2026-12-08T15:00:00Z'),
            cancelled_at: new Date('2026-12-08T15:05:00Z'),
            cancellation_type,
          },
        ],
      });

      await service.cancelOrder(ORDER_ID, { reason: 'cliente se fue' });

      expect(prismaMock.orders.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ state: 'cancelled' }) }),
      );
      expect((stockLevelManagerMock as any).updateStock).not.toHaveBeenCalled();
      expect(stockLevelManagerMock.releaseReservationsByReference).toHaveBeenCalledWith('order', ORDER_ID, 'cancelled');
    });

    it('D9b: una línea entregada viva sigue bloqueando cancelar la orden', async () => {
      withOrder('processing', {
        order_items: [{ id: 1, inventory_committed: true, delivered_at: new Date('2026-12-08T15:00:00Z'), cancelled_at: null }],
      });
      await expect(service.cancelOrder(ORDER_ID, { reason: 'x' })).rejects.toMatchObject({ errorCode: 'ORD_CANCEL_STOCK_COMMITTED_001' });
      expect(prismaMock.orders.updateMany).not.toHaveBeenCalled();
    });

    it('finished forzado pasa por updateOrderState, que commitea inventario', async () => {
      // updateOrderState es quien enruta el commit de stock por
      // OrderStockCommitService y aplica la guarda de cocina; saltárselo
      // dejaría la venta sin descontar.
      withOrder('created');
      const updateState = jest
        .spyOn(service as any, 'updateOrderState')
        .mockResolvedValue({ id: ORDER_ID, state: 'finished' });

      await service.forceOrderState(ORDER_ID, 'finished', { reason: 'manual' });

      expect(updateState).toHaveBeenCalledWith(
        ORDER_ID,
        'finished',
        expect.objectContaining({ finished_at: expect.any(Date) }),
        { afterStateWrite: expect.any(Function) },
      );
    });
  });

  describe('forzado atómico también en cancelled/shipped/delivered/finished (P2-1)', () => {
    /**
     * Simula la transacción del método canónico: `updateOrderState` abre UNA
     * transacción y ejecuta `afterStateWrite` dentro de ella.
     */
    const canonicalTx = () =>
      jest
        .spyOn(service as any, 'updateOrderState')
        .mockImplementation(async (_id: any, state: any, _meta: any, opts: any) =>
          prismaMock.$transaction(async (tx: any) => {
            await opts?.afterStateWrite?.(tx);
            return { id: ORDER_ID, state };
          }),
        );

    it.each(['shipped', 'delivered', 'finished'] as const)(
      '%s: la traza y el state_forced se escriben dentro de la transacción del cambio de estado',
      async (target) => {
        withOrder(target === 'delivered' ? 'processing' : 'created', {
          stores: { id: STORE_ID, organization_id: 1, industries: [] },
        });
        jest.spyOn(service as any, 'assertKitchenReadyForWholeOrder').mockResolvedValue(undefined);
        jest.spyOn(service as any, 'emitDeliveredOrderInvoiceIfReady').mockResolvedValue(undefined);
        canonicalTx();
        const record = jest.fn().mockResolvedValue({ id: 1 });
        (service as any).orderHistoryService = { record };

        await service.forceOrderState(ORDER_ID, target, { reason: 'manual' });

        // Una sola transacción: no hay una segunda para la traza.
        expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
        expect(record).toHaveBeenCalledWith(
          prismaMock,
          expect.objectContaining({ type: 'state_forced', toState: target }),
        );
      },
    );

    it.each(['shipped', 'delivered', 'finished'] as const)(
      '%s: si el state_forced falla, el cambio de estado hace rollback (el error sale del método canónico)',
      async (target) => {
        withOrder(target === 'delivered' ? 'processing' : 'created', {
          stores: { id: STORE_ID, organization_id: 1, industries: [] },
        });
        jest.spyOn(service as any, 'assertKitchenReadyForWholeOrder').mockResolvedValue(undefined);
        jest.spyOn(service as any, 'emitDeliveredOrderInvoiceIfReady').mockResolvedValue(undefined);
        const updateState = canonicalTx();
        (service as any).orderHistoryService = {
          record: jest.fn().mockRejectedValue(new Error('registro falló')),
        };

        await expect(
          service.forceOrderState(ORDER_ID, target, { reason: 'manual' }),
        ).rejects.toThrow('registro falló');

        // El error nace dentro de la transacción del cambio de estado:
        // updateOrderState no resolvió, así que la orden no cambió.
        await expect(updateState.mock.results[0].value).rejects.toThrow('registro falló');
        expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
        expect(eventEmitterMock.emit).not.toHaveBeenCalledWith('order.shipped', expect.anything());
      },
    );

    it('cancelled: el claim, la traza y el state_forced comparten la transacción de cancelOrder', async () => {
      withOrder('processing');
      const record = jest.fn().mockResolvedValue({ id: 1 });
      (service as any).orderHistoryService = { record };
      // La fila recuerda lo último escrito en internal_notes (como la base).
      let notes: string | null = null;
      prismaMock.orders.update.mockImplementation(async (args: any) => {
        if (args.data?.internal_notes !== undefined) notes = args.data.internal_notes;
        return { id: ORDER_ID, store_id: STORE_ID };
      });
      prismaMock.orders.findUnique.mockImplementation(async () => ({ internal_notes: notes }));

      await service.forceOrderState(ORDER_ID, 'cancelled', { reason: 'cliente desistió' });

      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
      const types = record.mock.calls.map((c: any[]) => c[1].type);
      expect(types).toContain('state_forced');
      const forcedCall = record.mock.calls.find((c: any[]) => c[1].type === 'state_forced');
      expect(forcedCall[0]).toBe(prismaMock);
      expect(forcedCall[1]).toEqual(
        expect.objectContaining({ fromState: 'processing', toState: 'cancelled' }),
      );
      // La traza se escribe DESPUÉS de la metadata de cancelación (no la pisa).
      const written = JSON.parse(
        prismaMock.orders.update.mock.calls.at(-1)[0].data.internal_notes,
      );
      expect(written._flow_metadata).toEqual(
        expect.objectContaining({
          cancellation_reason: 'cliente desistió',
          forced_transition: expect.objectContaining({ to: 'cancelled' }),
        }),
      );
    });

    it('cancelled: si el state_forced falla, la cancelación entera se revierte', async () => {
      withOrder('processing');
      (service as any).orderHistoryService = {
        record: jest.fn(async (_tx: any, evt: any) => {
          if (evt.type === 'state_forced') throw new Error('registro falló');
          return { id: 1 };
        }),
      };

      await expect(
        service.forceOrderState(ORDER_ID, 'cancelled', { reason: 'manual' }),
      ).rejects.toThrow('registro falló');

      // El error salió de la transacción de cancelOrder (la misma del claim).
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
      await expect(prismaMock.$transaction.mock.results[0].value).rejects.toThrow('registro falló');
      // Sin commit no hay efectos posteriores a la cancelación.
      expect(stockLevelManagerMock.releaseReservationsByReference).not.toHaveBeenCalled();
    });
  });

  describe('idempotencia', () => {
    it('forzar al estado actual no escribe ni audita nada', async () => {
      // El botón manual se puede pulsar dos veces; la segunda no debe
      // re-ejecutar efectos ni registrar una forzada que no ocurrió.
      withOrder('shipped');
      const updateState = jest.spyOn(service as any, 'updateOrderState');

      await service.forceOrderState(ORDER_ID, 'shipped', { reason: 'manual' });

      expect(updateState).not.toHaveBeenCalled();
      expect(prismaMock.orders.update).not.toHaveBeenCalled();
      expect(prismaMock.orders.updateMany).not.toHaveBeenCalled();
      expect(eventEmitterMock.emit).not.toHaveBeenCalled();
    });
  });

  describe('el carril estricto sigue estricto', () => {
    it('shipOrder sin force rechaza un estado que no es processing', async () => {
      withOrder('created');

      await expect(service.shipOrder(ORDER_ID, {})).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('shipOrder sin force sigue exigiendo método de envío', async () => {
      withOrder('processing', { shipping_method_id: null });

      // ORD_SHIP_REQUIRED_001 — el portón que motivó el modo manual.
      await expect(service.shipOrder(ORDER_ID, {})).rejects.toBeInstanceOf(
        VendixHttpException,
      );
    });

    it('deliverOrder sin force rechaza un estado que no es shipped', async () => {
      withOrder('processing');

      await expect(service.deliverOrder(ORDER_ID, {})).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('cancelOrder sin force sigue rechazando desde delivered', async () => {
      withOrder('delivered');

      await expect(
        service.cancelOrder(ORDER_ID, { reason: 'nope' }),
      ).rejects.toMatchObject({
        errorCode: 'ORD_STATUS_001',
        status: 400,
      });
      expect(prismaMock.orders.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('appendFlowMetadata preserva lo que ya había', () => {
    it('fusiona con la metadata previa sin borrarla', async () => {
      prismaMock.orders.findUnique.mockResolvedValue({
        internal_notes: JSON.stringify({
          _flow_metadata: { cancelled_at: '2026-07-01', previous_state: 'processing' },
          notes: 'nota del operador',
        }),
      });

      await (service as any).appendFlowMetadata(ORDER_ID, { forced_transition: { to: 'x' } });

      const written = JSON.parse(
        prismaMock.orders.update.mock.calls[0][0].data.internal_notes,
      );
      expect(written._flow_metadata.previous_state).toBe('processing');
      expect(written._flow_metadata.forced_transition).toEqual({ to: 'x' });
      expect(written.notes).toBe('nota del operador');
    });

    it('no pierde una nota en texto plano escrita a mano', async () => {
      prismaMock.orders.findUnique.mockResolvedValue({
        internal_notes: 'el cliente pidió factura aparte',
      });

      await (service as any).appendFlowMetadata(ORDER_ID, { forced_transition: {} });

      const written = JSON.parse(
        prismaMock.orders.update.mock.calls[0][0].data.internal_notes,
      );
      expect(written.notes).toBe('el cliente pidió factura aparte');
    });

    it('no toca state — ese sigue siendo territorio de updateOrderState', async () => {
      await (service as any).appendFlowMetadata(ORDER_ID, { forced_transition: {} });

      expect(prismaMock.orders.update.mock.calls[0][0].data.state).toBeUndefined();
    });
  });
});
