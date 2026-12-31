import { Prisma } from '@prisma/client';
import { RouteFlowService } from './route-flow.service';
import { RequestContextService } from '@common/context/request-context.service';

/**
 * QUI-1127 — partial delivery on a route stop. Both entry points (manual
 * `settleStop` and the batch used by the AI sheet confirm,
 * `settleStopsAtomically`) share prepare/apply/emit, so each rule is asserted
 * through the public methods.
 */
describe('RouteFlowService — partial delivery (QUI-1127)', () => {
  let service: RouteFlowService;
  let prismaMock: any;
  let eventEmitterMock: any;
  let cashSettlementMock: any;
  let dispatchNoteFlowMock: any;
  let numberGeneratorMock: any;
  let orderFlowMock: any;

  const STORE_ID = 100;
  const ROUTE_ID = 7;
  const STOP_ID = 55;
  const USER_ID = 1;
  const RETURN_ID = 901;

  const buildRoute = () => ({
    id: ROUTE_ID,
    store_id: STORE_ID,
    status: 'in_transit',
    route_number: 'PLN2612060001',
    stops: [],
  });

  // Note total 200: item 11 = 2 x 50 (100), item 12 = 1 x 100 (100, tax 19).
  const buildNote = (overrides: any = {}) => ({
    id: 900,
    dispatch_number: 'REM-1',
    grand_total: new Prisma.Decimal(200),
    customer_id: 42,
    customer_name: 'Cliente Uno',
    customer_tax_id: '900123',
    dispatch_location_id: 3,
    sales_order_id: 5000,
    status: 'confirmed',
    order_id: null,
    sales_order: { id: 5000, order_number: 'SO-1', status: 'confirmed' },
    dispatch_note_items: [
      {
        id: 11,
        product_id: 71,
        product_variant_id: null,
        location_id: 3,
        ordered_quantity: 2,
        dispatched_quantity: 2,
        unit_price: new Prisma.Decimal(50),
        discount_amount: new Prisma.Decimal(0),
        tax_amount: new Prisma.Decimal(0),
        total_price: new Prisma.Decimal(100),
      },
      {
        id: 12,
        product_id: 72,
        product_variant_id: 8,
        location_id: 3,
        ordered_quantity: 1,
        dispatched_quantity: 1,
        unit_price: new Prisma.Decimal(81),
        discount_amount: new Prisma.Decimal(0),
        tax_amount: new Prisma.Decimal(19),
        total_price: new Prisma.Decimal(100),
      },
    ],
    ...overrides,
  });

  const buildStop = (overrides: any = {}) => ({
    id: STOP_ID,
    route_id: ROUTE_ID,
    status: 'in_progress',
    is_prepaid: false,
    dispatch_note_id: 900,
    dispatch_note: buildNote(),
    ...overrides,
  });

  const partialDto = (overrides: any = {}) => ({
    result: 'partial',
    collected_amount: 200,
    payment_method: 'cash',
    partial_collection_mode: 'full',
    partial_items: [
      {
        dispatch_note_item_id: 11,
        undelivered_quantity: 1,
        reason: 'damaged',
        disposition: 'discard',
        disposition_reason: 'Producto roto',
      },
    ],
    ...overrides,
  });

  beforeEach(() => {
    prismaMock = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 3000, state: 'shipped' }]),
      orders: { findFirst: jest.fn().mockResolvedValue({ remaining_balance: 200 }) },
      dispatch_routes: {
        findFirst: jest.fn().mockResolvedValue(buildRoute()),
        findFirstOrThrow: jest.fn(),
        update: jest.fn(),
      },
      dispatch_route_stops: {
        findFirst: jest.fn().mockResolvedValue(buildStop()),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      dispatch_route_stop_history: { create: jest.fn().mockResolvedValue({}) },
      dispatch_notes: {
        update: jest.fn().mockResolvedValue({}),
        create: jest
          .fn()
          .mockResolvedValue({
            id: RETURN_ID,
            dispatch_number: 'REM2612060002',
            dispatch_note_items: [{ id: 501 }, { id: 502 }],
          }),
      },
      sales_document_serials: {
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      $transaction: jest.fn(async (cb: any) => cb(prismaMock)),
    };
    eventEmitterMock = { emit: jest.fn() };
    cashSettlementMock = {
      emitPaymentReceived: jest.fn(),
      emitWithholding: jest.fn(),
    };
    dispatchNoteFlowMock = {
      receive: jest.fn().mockResolvedValue({}),
      deliverDraftDishesInTx: jest.fn().mockResolvedValue([]),
      announceKitchen: jest.fn().mockResolvedValue(undefined),
    };
    numberGeneratorMock = {
      generateNextNumber: jest.fn().mockResolvedValue('REM2612060002'),
    };
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      store_id: STORE_ID,
      organization_id: 1,
      user_id: USER_ID,
      is_super_admin: false,
    } as any);

    orderFlowMock = {
      reconcileOrderFromDispatch: jest.fn(),
      applyDispatchCodPayment: jest.fn().mockResolvedValue(null),
      writeOffUndeliveredBalanceInTx: jest.fn().mockResolvedValue(50),
    };
    service = new RouteFlowService(
      prismaMock as any,
      eventEmitterMock as any,
      cashSettlementMock as any,
      {} as any,
      orderFlowMock as any,
      dispatchNoteFlowMock as any,
      numberGeneratorMock as any,
    );
  });

  afterEach(() => jest.clearAllMocks());

  const settle = (dto: any) => service.settleStop(ROUTE_ID, STOP_ID, dto);

  describe('happy path (collection mode full)', () => {
    it('persists the partial stop, delivers the note and creates the return linked to the stop (received at route close)', async () => {
      await settle(partialDto());

      // Stop: status/result partial + collection mode + undelivered value + link.
      expect(prismaMock.dispatch_route_stops.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: STOP_ID, route_id: ROUTE_ID, status: 'in_progress' },
          data: expect.objectContaining({
            status: 'partial',
            result: 'partial',
            collected_amount: 200,
            partial_collection_mode: 'full',
            undelivered_amount: 50,
            return_dispatch_note_id: RETURN_ID,
          }),
        }),
      );

      // The remisión is delivered (goods were received) and the event fires.
      const deliveredUpdate = prismaMock.dispatch_notes.update.mock.calls.find(
        (c: any[]) => c[0]?.data?.status === 'delivered',
      );
      expect(deliveredUpdate).toBeDefined();
      expect(eventEmitterMock.emit).toHaveBeenCalledWith(
        'dispatch_note.delivered',
        expect.objectContaining({ dispatch_note_id: 900, origin: 'route_settle' }),
      );

      // Return note: inbound customer_return, confirmed, linked to the original,
      // ONLY the undelivered line with its reason + disposition.
      expect(numberGeneratorMock.generateNextNumber).toHaveBeenCalledWith(
        STORE_ID,
        prismaMock,
      );
      const created = prismaMock.dispatch_notes.create.mock.calls[0][0].data;
      expect(created).toMatchObject({
        store_id: STORE_ID,
        dispatch_number: 'REM2612060002',
        status: 'confirmed',
        direction: 'inbound',
        subtype: 'customer_return',
        reason: 'defective',
        customer_id: 42,
        customer_name: 'Cliente Uno',
        related_dispatch_id: 900,
        to_location_id: 3,
        subtotal_amount: 50,
        grand_total: 50,
        created_by_user_id: USER_ID,
        confirmed_by_user_id: USER_ID,
      });
      expect(created.dispatch_note_items.create).toHaveLength(1);
      expect(created.dispatch_note_items.create[0]).toMatchObject({
        product_id: 71,
        location_id: 3,
        dispatched_quantity: 1,
        unit_price: 50,
        total_price: 50,
        return_reason: 'damaged',
        return_disposition: 'discard',
        disposition_reason: 'Producto roto',
      });

      // The goods are still on the vehicle: the return is NOT received at
      // settle time (review P2-1), only when the route closes.
      expect(dispatchNoteFlowMock.receive).not.toHaveBeenCalled();
      // Payment of the whole order is recorded.
      expect(cashSettlementMock.emitPaymentReceived).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 200, stop_id: STOP_ID }),
        expect.objectContaining({ cashMovementHandled: true }),
      );
    });

    it('prorates discount and tax of a partially undelivered line and picks the header reason', async () => {
      await settle(
        partialDto({
          partial_items: [
            {
              dispatch_note_item_id: 12,
              undelivered_quantity: 1,
              reason: 'wrong_item',
              disposition: 'restock',
            },
            {
              dispatch_note_item_id: 11,
              undelivered_quantity: 1,
              reason: 'other',
              reason_note: 'no lo quiso',
              disposition: 'restock',
            },
          ],
          collected_amount: 200,
        }),
      );
      const created = prismaMock.dispatch_notes.create.mock.calls[0][0].data;
      expect(created.reason).toBe('wrong_item');
      const lines = created.dispatch_note_items.create;
      expect(lines.map((l: any) => l.product_id)).toEqual([72, 71]);
      // line 12: unit 81 + tax 19 = 100; line 11: 1 of 2 units = 50.
      expect(lines[0]).toMatchObject({ tax_amount: 19, total_price: 100 });
      expect(lines[1]).toMatchObject({
        total_price: 50,
        return_reason_note: 'no lo quiso',
        return_disposition: 'restock',
      });
      expect(
        prismaMock.dispatch_route_stops.updateMany.mock.calls[0][0].data
          .undelivered_amount,
      ).toBe(150);
    });

    it('uses reason cancellation when no line is damaged or wrong', async () => {
      await settle(
        partialDto({
          partial_items: [
            {
              dispatch_note_item_id: 11,
              undelivered_quantity: 1,
              reason: 'rejected_by_customer',
              disposition: 'restock',
            },
          ],
        }),
      );
      expect(prismaMock.dispatch_notes.create.mock.calls[0][0].data.reason).toBe(
        'cancellation',
      );
    });

    it('a failing post-commit payment event does not fail the committed settle', async () => {
      cashSettlementMock.emitPaymentReceived.mockRejectedValue(new Error('boom'));
      await expect(settle(partialDto())).resolves.toBeDefined();
      expect(prismaMock.dispatch_notes.create).toHaveBeenCalledTimes(1);
    });
  });

  describe('collection mode', () => {
    it("'full' expects the whole pending amount: collecting only the delivered value is a mismatch", async () => {
      await expect(settle(partialDto({ collected_amount: 150 }))).rejects.toMatchObject(
        { errorCode: 'DISPATCH_ROUTE_COLLECTION_MISMATCH' },
      );
      expect(prismaMock.dispatch_route_stops.updateMany).not.toHaveBeenCalled();
      expect(prismaMock.dispatch_notes.create).not.toHaveBeenCalled();
    });

    it("'delivered_only' expects pending minus the undelivered value", async () => {
      await settle(
        partialDto({ partial_collection_mode: 'delivered_only', collected_amount: 150 }),
      );
      expect(prismaMock.dispatch_route_stops.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            partial_collection_mode: 'delivered_only',
            undelivered_amount: 50,
            collected_amount: 150,
          }),
        }),
      );
    });

    describe('order balance of the undelivered value (P1 review)', () => {
      it('si la orden se pagó mientras se liquidaba, no cobra de nuevo', async () => {
        prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(codStop());
        prismaMock.orders.findFirst.mockResolvedValue({ remaining_balance: 0 });
        await expect(
          settle(partialDto({ partial_collection_mode: 'delivered_only', collected_amount: 150 })),
        ).rejects.toMatchObject({ errorCode: 'DISPATCH_ROUTE_COLLECTION_MISMATCH' });
        expect(orderFlowMock.applyDispatchCodPayment).not.toHaveBeenCalled();
      });

      // A contra entrega order of 200 linked to the remisión, nothing paid yet.
      const codStop = () =>
        buildStop({
          dispatch_note: buildNote({
            order_id: 3000,
            sales_order_id: null,
            sales_order: null,
            order: {
              remaining_balance: new Prisma.Decimal(200),
              payment_form: '1',
              credit_type: null,
            },
          }),
        });

      it("'delivered_only' removes the undelivered value from the order balance in the settle transaction", async () => {
        prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(codStop());
        await settle(
          partialDto({ partial_collection_mode: 'delivered_only', collected_amount: 150 }),
        );
        expect(orderFlowMock.writeOffUndeliveredBalanceInTx).toHaveBeenCalledTimes(1);
        expect(orderFlowMock.writeOffUndeliveredBalanceInTx).toHaveBeenCalledWith(
          prismaMock,
          {
            orderId: 3000,
            storeId: STORE_ID,
            amount: 50,
            userId: USER_ID,
            payload: {
              dispatch_note_id: 900,
              return_dispatch_note_id: RETURN_ID,
              return_dispatch_number: 'REM2612060002',
              route_id: ROUTE_ID,
              stop_id: STOP_ID,
            },
          },
        );
        // The collected 150 still reaches the order as a route payment.
        expect(cashSettlementMock.emitPaymentReceived).toHaveBeenCalledWith(
          expect.objectContaining({ amount: 150, dispatch_note_id: 900 }),
          expect.anything(),
        );
      });

      it("'full' keeps the order balance untouched (the customer paid everything)", async () => {
        prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(codStop());
        await settle(partialDto());
        expect(orderFlowMock.writeOffUndeliveredBalanceInTx).not.toHaveBeenCalled();
      });

      it('a rejected settle (collection mismatch) adjusts nothing', async () => {
        prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(codStop());
        await expect(
          settle(
            partialDto({ partial_collection_mode: 'delivered_only', collected_amount: 200 }),
          ),
        ).rejects.toMatchObject({ errorCode: 'DISPATCH_ROUTE_COLLECTION_MISMATCH' });
        expect(orderFlowMock.writeOffUndeliveredBalanceInTx).not.toHaveBeenCalled();
      });

      it("'delivered' (complete delivery) never adjusts the balance", async () => {
        prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(codStop());
        await settle({ result: 'delivered', collected_amount: 200, payment_method: 'cash' });
        expect(orderFlowMock.writeOffUndeliveredBalanceInTx).not.toHaveBeenCalled();
      });

      // A credit sale already booked receivable + revenue for the whole order.
      const creditStop = (credit_type: string | null) =>
        buildStop({
          dispatch_note: buildNote({
            order_id: 3000,
            sales_order_id: null,
            sales_order: null,
            order: {
              remaining_balance: new Prisma.Decimal(200),
              payment_form: '2',
              credit_type,
            },
          }),
        });

      it.each([['free'], [null], ['installments']])(
        "a credit sale (credit_type %s) rejects 'delivered_only' and writes nothing (review round 2, P1-1)",
        async (creditType) => {
          prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(creditStop(creditType));
          await expect(
            settle(
              partialDto({ partial_collection_mode: 'delivered_only', collected_amount: 150 }),
            ),
          ).rejects.toMatchObject({
            errorCode: 'DISPATCH_ROUTE_PARTIAL_INVALID',
            message: expect.stringContaining('venta a crédito'),
          });
          expect(prismaMock.dispatch_route_stops.updateMany).not.toHaveBeenCalled();
          expect(prismaMock.dispatch_notes.create).not.toHaveBeenCalled();
          expect(orderFlowMock.writeOffUndeliveredBalanceInTx).not.toHaveBeenCalled();
          expect(cashSettlementMock.emitPaymentReceived).not.toHaveBeenCalled();
        },
      );

      describe('QUI-1361: recaudo en ruta de una venta a crédito cancelada o reembolsada', () => {
        const closedStop = (credit_type: string | null, state: string) => {
          const stop = creditStop(credit_type);
          (stop.dispatch_note.order as any).state = state;
          return stop;
        };
        const nothingWritten = () => {
          expect(prismaMock.dispatch_route_stops.updateMany).not.toHaveBeenCalled();
          expect(cashSettlementMock.emitPaymentReceived).not.toHaveBeenCalled();
        };

        it.each([['free', 'cancelled'], ['installments', 'cancelled'], ['free', 'refunded']])(
          'crédito %s en %s: no se recauda y pide marcar la parada como rechazada',
          async (creditType, state) => {
            prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(closedStop(creditType, state));
            await expect(settle({ result: 'delivered', collected_amount: 200, payment_method: 'cash' }))
              .rejects.toMatchObject({ errorCode: 'ORD_CREDIT_CLOSED_001', message: expect.stringContaining('rechazada') });
            nothingWritten();
          },
        );

        it('si la cancelan mientras se liquida, tampoco queda el recaudo', async () => {
          prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(closedStop('free', 'shipped'));
          prismaMock.$queryRaw.mockResolvedValue([{ id: 3000, state: 'cancelled' }]);
          await expect(settle({ result: 'delivered', collected_amount: 200, payment_method: 'cash' }))
            .rejects.toMatchObject({ errorCode: 'ORD_CREDIT_CLOSED_001' });
          nothingWritten();
        });

        it('la parada se puede marcar como rechazada', async () => {
          prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(closedStop('free', 'cancelled'));
          await settle({ result: 'rejected' });
          expect(prismaMock.dispatch_route_stops.updateMany).toHaveBeenCalled();
        });
      });

      it("a credit sale with 'full' settles the partial and leaves the receivable whole", async () => {
        prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(creditStop('free'));
        await settle(partialDto());
        expect(prismaMock.dispatch_route_stops.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ status: 'partial', partial_collection_mode: 'full' }),
          }),
        );
        expect(prismaMock.dispatch_notes.create).toHaveBeenCalledTimes(1);
        expect(orderFlowMock.writeOffUndeliveredBalanceInTx).not.toHaveBeenCalled();
      });

      it("an advance above the delivered value: 'delivered_only' expects 0 and writes off the undelivered value (capped by the order flow) (review P2-2)", async () => {
        // Order 200 with 170 already paid: pending 30 < undelivered 50.
        prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(
          buildStop({
            dispatch_note: buildNote({
              order_id: 3000,
              sales_order_id: null,
              sales_order: null,
              order: {
                remaining_balance: new Prisma.Decimal(30),
                payment_form: '1',
                credit_type: null,
              },
            }),
          }),
        );
        await expect(
          settle(partialDto({ partial_collection_mode: 'delivered_only', collected_amount: 30 })),
        ).rejects.toMatchObject({ errorCode: 'DISPATCH_ROUTE_COLLECTION_MISMATCH' });
        await settle(partialDto({ partial_collection_mode: 'delivered_only', collected_amount: 0 }));
        expect(orderFlowMock.writeOffUndeliveredBalanceInTx).toHaveBeenCalledWith(
          prismaMock,
          expect.objectContaining({ orderId: 3000, amount: 50 }),
        );
        expect(cashSettlementMock.emitPaymentReceived).not.toHaveBeenCalled();
      });
    });

    it("'delivered_only' rounds per line in integer cents, same formula as the frontend editor", async () => {
      // 1000.01 x 3/6: integer-cents round(100001 x 3 / 6) = 50001 → 500.01
      // undelivered, so the delivered value to collect is exactly 500.00.
      const line = {
        ...buildNote().dispatch_note_items[0],
        dispatched_quantity: 6,
        ordered_quantity: 6,
        total_price: new Prisma.Decimal('1000.01'),
      };
      prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(
        buildStop({
          dispatch_note: buildNote({
            grand_total: new Prisma.Decimal('1000.01'),
            dispatch_note_items: [line],
          }),
        }),
      );
      await settle(
        partialDto({
          partial_collection_mode: 'delivered_only',
          collected_amount: 500,
          partial_items: [
            {
              dispatch_note_item_id: line.id,
              undelivered_quantity: 3,
              reason: 'rejected_by_customer',
              disposition: 'restock',
            },
          ],
        }),
      );
      expect(prismaMock.dispatch_route_stops.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            undelivered_amount: 500.01,
            collected_amount: 500,
          }),
        }),
      );
    });

    describe('sold by dozen or weight (I17)', () => {
      const settleEggs = async (line: object, collected_amount: number) => {
        prismaMock.orders.findFirst.mockResolvedValue({ remaining_balance: 64119 });
        prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(
          buildStop({
            dispatch_note: buildNote({
              grand_total: new Prisma.Decimal(62119),
              dispatch_note_items: [
                {
                  id: 11, product_id: 71, product_variant_id: null, location_id: 3, sales_order_item_id: 22,
                  ordered_quantity: 24, dispatched_quantity: 20, unit_price: 6000,
                  discount_amount: 0, tax_amount: 0, total_price: 10000, ...line,
                },
                {
                  id: 12, product_id: 72, product_variant_id: null, location_id: 3,
                  ordered_quantity: 1, dispatched_quantity: 1, unit_price: 52119,
                  discount_amount: 0, tax_amount: 0, total_price: 52119,
                },
              ],
            }),
          }),
        );
        await settle({
          ...partialDto({ partial_collection_mode: 'delivered_only', collected_amount }),
          partial_items: [
            { dispatch_note_item_id: 11, undelivered_quantity: 10, reason: 'rejected_by_customer', disposition: 'restock' },
          ],
        });
        const data = prismaMock.dispatch_notes.create.mock.calls.at(-1)[0].data;
        return { header: data, line: data.dispatch_note_items.create[0] };
      };

      it('10 of 20 eggs back are worth 5.000 and 62.119 − 5.000 is collected', async () => {
        const { header, line } = await settleEggs({}, 57119);
        expect(line).toMatchObject({ dispatched_quantity: 10, unit_price: 6000, total_price: 5000 });
        expect(line).not.toHaveProperty('line_base');
        expect(header).toMatchObject({ subtotal_amount: 5000, grand_total: 5000 });
      });

      it('with tax and discount the return is worth exactly what stops being collected', async () => {
        // 10.000 − 333,33 + 1.836,67 = 11.503,34; half = 5.751,67.
        const { header, line } = await settleEggs(
          { discount_amount: 333.33, tax_amount: 1836.67, total_price: 11503.34 },
          62119 - 5751.67,
        );
        expect(line.total_price).toBeCloseTo(5751.67, 6);
        expect(header.grand_total).toBeCloseTo(5751.67, 6);
      });

      it('an old inflated remisión settles exactly as before', async () => {
        const { header } = await settleEggs({ total_price: 120000 }, 2119);
        expect(header).toMatchObject({ subtotal_amount: 60000, grand_total: 60000 });
      });
    });

    it("'delivered_only' rejects collecting the whole order", async () => {
      await expect(
        settle(
          partialDto({ partial_collection_mode: 'delivered_only', collected_amount: 200 }),
        ),
      ).rejects.toMatchObject({ errorCode: 'DISPATCH_ROUTE_COLLECTION_MISMATCH' });
    });

    it('requires a collection mode when the stop is not prepaid', async () => {
      await expect(
        settle(partialDto({ partial_collection_mode: undefined })),
      ).rejects.toMatchObject({ errorCode: 'DISPATCH_ROUTE_PARTIAL_INVALID' });
    });

    it('a prepaid stop forces mode full, collects nothing and still creates the return', async () => {
      prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(
        buildStop({
          dispatch_note: buildNote({ order: { remaining_balance: new Prisma.Decimal(0) } }),
        }),
      );
      await settle(
        partialDto({ collected_amount: 0, partial_collection_mode: undefined }),
      );
      expect(prismaMock.dispatch_route_stops.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'partial',
            partial_collection_mode: 'full',
            undelivered_amount: 50,
          }),
        }),
      );
      expect(cashSettlementMock.emitPaymentReceived).not.toHaveBeenCalled();
      expect(prismaMock.dispatch_notes.create).toHaveBeenCalledTimes(1);
    });

    it('a prepaid stop with collection > 0 keeps the existing ALREADY_PAID error', async () => {
      prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(
        buildStop({
          dispatch_note: buildNote({ order: { remaining_balance: new Prisma.Decimal(0) } }),
        }),
      );
      await expect(settle(partialDto({ collected_amount: 50 }))).rejects.toMatchObject({
        errorCode: 'DISPATCH_ROUTE_STOP_ALREADY_PAID',
      });
    });
  });

  describe('validation (DISPATCH_ROUTE_PARTIAL_INVALID, nothing is written)', () => {
    const expectInvalid = async (dto: any) => {
      await expect(settle(dto)).rejects.toMatchObject({
        errorCode: 'DISPATCH_ROUTE_PARTIAL_INVALID',
      });
      expect(prismaMock.dispatch_route_stops.updateMany).not.toHaveBeenCalled();
      expect(prismaMock.dispatch_notes.create).not.toHaveBeenCalled();
      expect(dispatchNoteFlowMock.receive).not.toHaveBeenCalled();
    };

    it('needs at least one item', () => expectInvalid(partialDto({ partial_items: [] })));

    it('rejects when every unit of every line is undelivered (that is a rejection)', () =>
      expectInvalid(
        partialDto({
          partial_items: [
            { dispatch_note_item_id: 11, undelivered_quantity: 2, reason: 'other', disposition: 'restock' },
            { dispatch_note_item_id: 12, undelivered_quantity: 1, reason: 'other', disposition: 'restock' },
          ],
        }),
      ));

    it('rejects a quantity above the dispatched one', () =>
      expectInvalid(
        partialDto({
          partial_items: [
            { dispatch_note_item_id: 11, undelivered_quantity: 3, reason: 'other', disposition: 'restock' },
          ],
        }),
      ));

    it('rejects an item of another remisión', () =>
      expectInvalid(
        partialDto({
          partial_items: [
            { dispatch_note_item_id: 999, undelivered_quantity: 1, reason: 'other', disposition: 'restock' },
          ],
        }),
      ));

    it('rejects a duplicated item', () =>
      expectInvalid(
        partialDto({
          partial_items: [
            { dispatch_note_item_id: 11, undelivered_quantity: 1, reason: 'other', disposition: 'restock' },
            { dispatch_note_item_id: 11, undelivered_quantity: 1, reason: 'other', disposition: 'restock' },
          ],
        }),
      ));

    it('requires a reason to discard', () =>
      expectInvalid(
        partialDto({
          partial_items: [
            { dispatch_note_item_id: 11, undelivered_quantity: 1, reason: 'damaged', disposition: 'discard', disposition_reason: '   ' },
          ],
        }),
      ));

    it("rejects partial_items sent with result 'delivered'", () =>
      expectInvalid(partialDto({ result: 'delivered' })));
  });

  describe('QUI-1376: cierre detallado', () => {
    const expectNothingWritten = () => {
      expect(prismaMock.dispatch_route_stops.updateMany).not.toHaveBeenCalled();
      expect(orderFlowMock.applyDispatchCodPayment).not.toHaveBeenCalled();
      expect(cashSettlementMock.emitPaymentReceived).not.toHaveBeenCalled();
    };
    const delivered = (overrides: any = {}) => ({
      result: 'delivered',
      collected_amount: 200,
      payment_method: 'cash',
      ...overrides,
    });
    const registered = {
      payment_id: 77,
      already_registered: false,
      order_id: 3000,
      order_number: 'ORD-1',
      amount: 200,
      withheld: 0,
      sale: null,
    };

    it.each([['rejected'], ['released']])(
      'una parada %s con dinero se rechaza: no se cobra lo que no se entrega',
      async (result) => {
        await expect(
          settle(delivered({ result, collected_amount: 100, reason: 'x' })),
        ).rejects.toMatchObject({ errorCode: 'DISPATCH_ROUTE_COLLECTION_MISMATCH' });
        expectNothingWritten();
      },
    );

    it('el recaudo se registra en la orden y el aviso lleva ese pago', async () => {
      orderFlowMock.applyDispatchCodPayment.mockResolvedValue(registered);
      await settle(delivered());
      expect(orderFlowMock.applyDispatchCodPayment).toHaveBeenCalledWith(
        expect.objectContaining({
          stopId: STOP_ID,
          amount: 200,
          correlationKey: `dispatch_route_stop:${STOP_ID}`,
          paymentMethod: 'cash',
        }),
      );
      expect(cashSettlementMock.emitPaymentReceived).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 200, registered }),
        expect.objectContaining({ cashMovementHandled: true }),
      );
    });

    it('de contado, si lo único que falta es la retención, también se registra', async () => {
      await settle(
        delivered({
          collected_amount: 0,
          withholding_amount: 200,
          withholding_breakdown: { retefuente: 200 },
        }),
      );
      expect(orderFlowMock.applyDispatchCodPayment).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 0, withholdingAmount: 200 }),
      );
      expect(cashSettlementMock.emitPaymentReceived).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 0, withholding_breakdown: { retefuente: 200 } }),
        expect.objectContaining({ cashMovementHandled: true }),
      );
    });

    it('un pago que ya estaba registrado no se vuelve a avisar', async () => {
      orderFlowMock.applyDispatchCodPayment.mockResolvedValue({
        payment_id: 77,
        already_registered: true,
      });
      await settle(delivered());
      expect(cashSettlementMock.emitPaymentReceived).not.toHaveBeenCalled();
    });

    it('si otro pago ya saldó la orden, no se avisa una venta repetida', async () => {
      orderFlowMock.applyDispatchCodPayment.mockResolvedValue({ ...registered, amount: 0 });
      await settle(delivered());
      expect(cashSettlementMock.emitPaymentReceived).not.toHaveBeenCalled();
    });

    it('las vueltas no crean una devolución de dinero', async () => {
      await settle(delivered({ change_amount: 5 }));
      expect(eventEmitterMock.emit).not.toHaveBeenCalledWith(
        'refund.completed',
        expect.anything(),
      );
    });

    it('cobro combinado: un pago por medio y la parada queda «mixed»', async () => {
      await settle(
        delivered({ payment_method: undefined, payment_breakdown: { cash: 120, transfer: 80 } }),
      );
      expect(
        prismaMock.dispatch_route_stops.updateMany.mock.calls[0][0].data,
      ).toMatchObject({
        payment_method: 'mixed',
        collected_amount: 200,
        payment_breakdown: { cash: 120, transfer: 80 },
      });
      expect(
        orderFlowMock.applyDispatchCodPayment.mock.calls.map(([p]: any[]) => [
          p.paymentMethod,
          p.amount,
          p.correlationKey,
        ]),
      ).toEqual([
        ['cash', 120, `dispatch_route_stop:${STOP_ID}`],
        ['transfer', 80, `dispatch_route_stop:${STOP_ID}:transfer`],
      ]);
    });

    it('cobro combinado que no suma el recaudo: se rechaza', async () => {
      await expect(
        settle(delivered({ payment_breakdown: { cash: 120, transfer: 70 } })),
      ).rejects.toMatchObject({ errorCode: 'DISPATCH_ROUTE_COLLECTION_MISMATCH' });
      expectNothingWritten();
    });

    it('no se liquida una parada de una planilla que otro equipo ya cerró', async () => {
      prismaMock.$queryRaw.mockResolvedValue([{ status: 'closed' }]);
      await expect(settle(delivered())).rejects.toMatchObject({
        errorCode: 'DISPATCH_ROUTE_STOP_ALREADY_SETTLED',
      });
      expectNothingWritten();
    });

    describe('seriales', () => {
      const serialLinks = [801, 802].map((id) => ({
        document_item_id: 11,
        serial_number_id: id,
        serial: { serial_number: `SN-${id}`, products: { name: 'Taladro' } },
      }));
      const withSerials = (serial_number_ids?: number[]) =>
        partialDto({
          partial_items: [{ ...partialDto().partial_items[0], serial_number_ids }],
        });

      beforeEach(() =>
        prismaMock.sales_document_serials.findMany.mockResolvedValue(serialLinks),
      );

      it('pide cuál serial vuelve si vuelve solo una parte', async () => {
        await expect(settle(withSerials())).rejects.toMatchObject({
          errorCode: 'DISPATCH_ROUTE_PARTIAL_INVALID',
          // Nombra el producto y cuántos hay que elegir.
          message: expect.stringMatching(/«Taladro».*elegir cuáles vuelven \(1\)/),
        });
        expectNothingWritten();
      });

      it('el serial elegido pasa a la línea de la devolución', async () => {
        await settle(withSerials([802]));
        expect(prismaMock.sales_document_serials.updateMany).toHaveBeenCalledTimes(1);
        expect(prismaMock.sales_document_serials.updateMany).toHaveBeenCalledWith({
          where: expect.objectContaining({
            document_item_id: 11,
            serial_number_id: { in: [802] },
          }),
          data: { document_item_id: 501 },
        });
        expect(
          prismaMock.dispatch_notes.create.mock.calls[0][0].data.dispatch_note_items
            .create[0].lot_serial,
        ).toBe('SN-802');
      });
    });
  });

  describe('state gates', () => {
    it('a stop already partial cannot be settled again with another result', async () => {
      prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(
        buildStop({ status: 'partial' }),
      );
      await expect(
        settle({ result: 'delivered', collected_amount: 200 }),
      ).rejects.toMatchObject({ errorCode: 'DISPATCH_ROUTE_STOP_ALREADY_SETTLED' });
    });

    it('re-sending the same partial settle is idempotent (no second return)', async () => {
      prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(
        buildStop({ status: 'partial' }),
      );
      await settle(partialDto());
      expect(prismaMock.dispatch_notes.create).not.toHaveBeenCalled();
      expect(dispatchNoteFlowMock.receive).not.toHaveBeenCalled();
    });

    it("'delivered' still delivers without creating any return", async () => {
      await settle({ result: 'delivered', collected_amount: 200, payment_method: 'cash' });
      expect(prismaMock.dispatch_notes.create).not.toHaveBeenCalled();
      expect(dispatchNoteFlowMock.receive).not.toHaveBeenCalled();
      const data = prismaMock.dispatch_route_stops.updateMany.mock.calls[0][0].data;
      expect(data.status).toBe('delivered');
      expect(data).not.toHaveProperty('partial_collection_mode');
      expect(data).not.toHaveProperty('return_dispatch_note_id');
    });
  });

  describe('batch path (AI sheet confirm) behaves the same', () => {
    it('settleStopsAtomically applies the partial exactly like settleStop', async () => {
      const out = await service.settleStopsAtomically(ROUTE_ID, [
        { kind: 'settle', stop_id: STOP_ID, dto: partialDto() as any },
      ]);
      expect(out).toEqual([{ stop_id: STOP_ID, result: 'partial' }]);
      expect(prismaMock.dispatch_route_stops.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'partial',
            undelivered_amount: 50,
            return_dispatch_note_id: RETURN_ID,
          }),
        }),
      );
      expect(prismaMock.dispatch_notes.create).toHaveBeenCalledTimes(1);
      expect(dispatchNoteFlowMock.receive).not.toHaveBeenCalled();
    });

    it('an invalid partial aborts the whole batch with BATCH_INVALID and writes nothing', async () => {
      await expect(
        service.settleStopsAtomically(ROUTE_ID, [
          {
            kind: 'settle',
            stop_id: STOP_ID,
            dto: partialDto({ partial_items: [] }) as any,
          },
        ]),
      ).rejects.toMatchObject({ errorCode: 'DISPATCH_ROUTE_BATCH_INVALID' });
      expect(prismaMock.dispatch_route_stops.updateMany).not.toHaveBeenCalled();
      expect(prismaMock.dispatch_notes.create).not.toHaveBeenCalled();
    });
  });

  describe('return received when the route closes (review P2-1)', () => {
    const receiveAfterClose = (stops: any[]) =>
      (service as any).receivePartialReturnsAfterClose(stops, ROUTE_ID);

    it('receives the confirmed return of each partial stop, and nothing else', async () => {
      await receiveAfterClose([
        { id: 1, result: 'partial', return_dispatch_note: { id: RETURN_ID, status: 'confirmed' } },
        { id: 2, result: 'delivered', return_dispatch_note: null },
        { id: 3, result: 'rejected', return_dispatch_note: null },
        // Already received by hand from Remisiones: skipped.
        { id: 4, result: 'partial', return_dispatch_note: { id: 902, status: 'received' } },
      ]);
      expect(dispatchNoteFlowMock.receive).toHaveBeenCalledTimes(1);
      expect(dispatchNoteFlowMock.receive).toHaveBeenCalledWith(RETURN_ID);
    });

    it('a failing receive is isolated: the others are still received and the close does not fail', async () => {
      dispatchNoteFlowMock.receive
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce({});
      await expect(
        receiveAfterClose([
          { id: 1, result: 'partial', return_dispatch_note: { id: RETURN_ID, status: 'confirmed' } },
          { id: 2, result: 'partial', return_dispatch_note: { id: 902, status: 'confirmed' } },
        ]),
        // La que falló queda por recibir: el repaso la vuelve a intentar.
      ).resolves.toBe(false);
      expect(dispatchNoteFlowMock.receive).toHaveBeenNthCalledWith(2, 902);
    });
  });
  // QUI-1127 fase 2 — the $0 replacement remisión (no order, no invoice,
  // grand_total 0) of a withholding-agent customer must settle on the route.
  describe('reposición a $0 (fase 2) con cliente agente retenedor', () => {
    const zeroLine = (id: number, qty: number) => ({
      id,
      product_id: 70 + id,
      product_variant_id: null,
      location_id: 3,
      ordered_quantity: qty,
      dispatched_quantity: qty,
      unit_price: new Prisma.Decimal(0),
      discount_amount: new Prisma.Decimal(0),
      tax_amount: new Prisma.Decimal(0),
      total_price: new Prisma.Decimal(0),
    });
    const replacementStop = () =>
      buildStop({
        dispatch_note: buildNote({
          grand_total: new Prisma.Decimal(0),
          sales_order_id: null,
          sales_order: null,
          order_id: null,
          order: null,
          invoice: null,
          needs_collection: false,
          reason: 'replacement_shipment',
          customer: { is_withholding_agent: true },
          dispatch_note_items: [zeroLine(11, 2), zeroLine(12, 1)],
        }),
      });

    it('se liquida como entregada sin recaudo ni desglose de retención', async () => {
      prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(replacementStop());

      await settle({ result: 'delivered', collected_amount: 0, payment_method: 'cash' });

      expect(prismaMock.dispatch_route_stops.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'delivered',
            collected_amount: 0,
            withholding_amount: 0,
          }),
        }),
      );
      expect(cashSettlementMock.emitPaymentReceived).not.toHaveBeenCalled();
    });

    it('una parcial de la reposición guarda recaudo «full» aunque elijan «solo lo entregado»', async () => {
      prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(replacementStop());

      await settle(
        partialDto({
          collected_amount: 0,
          partial_collection_mode: 'delivered_only',
        }),
      );

      expect(prismaMock.dispatch_route_stops.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'partial',
            collected_amount: 0,
            partial_collection_mode: 'full',
            undelivered_amount: 0,
          }),
        }),
      );
      expect(orderFlowMock.writeOffUndeliveredBalanceInTx).not.toHaveBeenCalled();
    });

    it('una parada con saldo de un cliente retenedor sigue exigiendo el desglose', async () => {
      prismaMock.dispatch_route_stops.findFirst.mockResolvedValue(
        buildStop({
          dispatch_note: buildNote({ customer: { is_withholding_agent: true } }),
        }),
      );

      await expect(
        settle({ result: 'delivered', collected_amount: 200, payment_method: 'cash' }),
      ).rejects.toThrow(/agente retenedor/);
      expect(prismaMock.dispatch_route_stops.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('reposición a $0 anexada a la orden original (fase 2, destino por defecto)', () => {
    const replacementStop = (reason = 'replacement_shipment') => ({
      dispatch_note_id: 950,
      dispatch_note: { order_id: 3000, reason, related_dispatch_id: 920 },
    });

    it('la ruta no reconcilia la orden original por la reposición anexada', async () => {
      prismaMock.dispatch_notes.count = jest.fn().mockResolvedValue(1);
      await expect((service as any).reconcilableOrderId(replacementStop())).resolves.toBeNull();
      expect(prismaMock.dispatch_notes.count).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: 950, reason: 'replacement_shipment' }),
      });
    });

    it('una remisión de reposición con líneas de la orden sí reconcilia su orden', async () => {
      prismaMock.dispatch_notes.count = jest.fn().mockResolvedValue(0);
      await expect((service as any).reconcilableOrderId(replacementStop())).resolves.toBe(3000);
    });

    it('una remisión de venta reconcilia su orden sin consultas extra', async () => {
      prismaMock.dispatch_notes.count = jest.fn();
      await expect((service as any).reconcilableOrderId(replacementStop('sale'))).resolves.toBe(3000);
      expect(prismaMock.dispatch_notes.count).not.toHaveBeenCalled();
    });

    it('la liquidación usa el cliente de la transacción para la reposición', async () => {
      const tx = { dispatch_notes: { count: jest.fn().mockResolvedValue(1) } };
      await expect(
        (service as any).isAnnexedReplacementStop(replacementStop(), tx),
      ).resolves.toBe(true);
      expect(tx.dispatch_notes.count).toHaveBeenCalledTimes(1);
    });
  });
});
