import { RequestContextService } from '@common/context/request-context.service';
import { ordinaryCharge } from './order-action-policy.util';
import { OrderFlowService } from './order-flow.service';
import { readDeliveredCancelGate } from './utils/delivered-cancel-gate.util';

/**
 * QUI-1440 — cancelar un producto ya entregado con la cuenta abierta y dinero
 * abonado. Arnés en memoria: guarda la línea y la cabecera, y corre el recálculo
 * real de totales, así se comprueba lo que ve quien cobra.
 */
describe('OrderFlowService — cancelar lo entregado con abonos (QUI-1440)', () => {
  const ORDER = 100;
  const ITEM = 200;

  type Payment = {
    id: number; state: string; amount: number; transaction_id?: string;
    store_payment_method?: { system_payment_method: { processing_mode: string } };
    gateway_response?: Record<string, unknown>;
  };
  interface Opts {
    /** Producto que se cancela: 3 unidades. El otro producto completa el total. */
    line?: number;
    other?: number;
    quantity?: number;
    payments?: Payment[];
    /** Anticipos ya aplicados a la cuenta. */
    applied?: number[];
    /** Una ruta quitó del saldo lo que no entregó. */
    writtenOff?: boolean;
    /** Descuento guardado en cada producto y el de la orden (por defecto, su suma). */
    discounts?: { line?: number; other?: number; header?: number };
    /** Mesa abierta: `TableSessionsService` de la cuenta. */
    tables?: any;
    /** Filas de la comanda, de la más nueva a la más vieja. */
    kitchen?: Array<{ id: number; status: string; quantity: number; kitchen_ticket_id: number }>;
    /** Plato preparado: con o sin insumos gastados. */
    prepared?: { consumed: boolean };
    /** QUI-1507 — restaurante de cocina física cuya comanda ya listó las 3 unidades. */
    paper?: { autoDelivery: boolean };
  }

  const build = (o: Opts = {}) => {
    const payments = (o.payments ?? []).map((p) => ({ withheld_amount: 0, gateway_response: null, ...p }));
    const refunds: any[] = [];
    const quantity = o.quantity ?? 1;
    const line: any = {
      id: ITEM, product_id: 11, product_variant_id: null, product_name: 'Hamburguesa',
      quantity, unit_price: (o.line ?? 20000) / quantity, total_price: o.line ?? 20000,
      price_unit_quantity: null, discount_amount: o.discounts?.line ?? null, tax_rate: null, tax_amount_item: null,
      stock_units_consumed: null, weight: null, refunded_qty: null,
      inventory_consumed_at_fire: o.prepared?.consumed ?? false, inventory_committed: !o.prepared,
      delivered_at: new Date(), cancelled_at: null, fulfillment_destination: null,
      addons_consumed_at: null, products: { product_type: o.prepared ? 'prepared' : 'physical', is_combo: false },
      order_item_taxes: [], order_item_options: [], kitchen_ticket_items: (o.kitchen ?? []).slice(0, 1),
    };
    const other: any = {
      total_price: o.other ?? 60000, tax_amount_item: null, quantity: 1, weight: null,
      price_unit_quantity: null, order_item_taxes: [], cancelled_at: null, discount_amount: o.discounts?.other ?? null,
    };
    const discount =
      o.discounts?.header ?? (o.discounts?.line ?? 0) + (o.discounts?.other ?? 0);
    const header: any = {
      grand_total: line.total_price + other.total_price - discount,
      discount_amount: discount,
    };
    const readOrder = () => ({
      id: ORDER, store_id: 4, state: 'processing', payment_form: '1', payments: [...payments],
      refunds: [...refunds], tip_amount: 0, shipping_cost: 0, discount_amount: header.discount_amount,
      remaining_balance: header.remaining ?? null,
      order_items: [line, other].filter((row) => !row.cancelled_at),
      grand_total: header.grand_total, order_promotions: [],
      stores: { organization_id: 1, ...(o.paper && { industries: ['restaurant'] }) },
      active_financial_split_id: null, _count: { order_events: o.writtenOff ? 1 : 0 },
    });
    const tx: any = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: ORDER, state: 'processing' }]),
      orders: {
        findFirst: jest.fn(async () => readOrder()),
        findUnique: jest.fn(async () => readOrder()),
        update: jest.fn(async ({ data }: any) => {
          if (data.grand_total != null) header.grand_total = Number(data.grand_total);
          if (data.discount_amount != null) header.discount_amount = Number(data.discount_amount);
          if (data.remaining_balance !== undefined) header.remaining = Number(data.remaining_balance);
        }),
      },
      payments: {
        findFirst: jest.fn(async () => (payments.length ? { id: payments[0].id } : null)),
        findMany: jest.fn(async ({ where }: any = {}) =>
          payments.filter((p) => typeof where?.state !== 'string' || p.state === where.state)),
        update: jest.fn(async ({ where, data }: any) => {
          Object.assign(payments.find((p) => p.id === where.id)!, { amount: Number(data.amount) });
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          for (const p of payments.filter((row) => where.id.in.includes(row.id))) {
            if (data.state) p.state = data.state;
            if (data.amount != null) p.amount = Number(data.amount);
          }
        }),
      },
      refunds: { findMany: jest.fn(async () => refunds) },
      service_deposits: {
        findMany: jest.fn(async () => (o.applied ?? []).map((payment_id) => ({ payment_id }))),
      },
      order_items: {
        findFirst: jest.fn(async () => ({ ...line })),
        findMany: jest.fn(async ({ where }: any = {}) => [line, other].filter((row) =>
          where?.id?.in ? where.id.in.includes(row.id) : !row.cancelled_at)),
        update: jest.fn(async ({ data }: any) => {
          for (const [key, value] of Object.entries(data)) {
            line[key] =
              value != null && typeof value === 'object' && !(value instanceof Date) ? Number(value) : value;
          }
        }),
      },
      kitchen_ticket_items: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn(async () => (o.kitchen ?? []).map((row) => ({ ...row }))),
        update: jest.fn(async ({ where, data }: any) => {
          Object.assign((o.kitchen ?? []).find((row) => row.id === where.id)!, { quantity: data.quantity });
        }),
      },
      // Con qué costo salió la línea.
      dispatch_notes: { findMany: jest.fn().mockResolvedValue([]) },
      inventory_transactions: { findMany: jest.fn().mockResolvedValue([]) },
      inventory_cost_layers: { create: jest.fn().mockResolvedValue({}) },
      $executeRaw: jest.fn().mockResolvedValue(1),
      table_sessions: { findFirst: jest.fn(async () => (o.tables ? { id: 5 } : null)) },
      service_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
      audit_logs: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 5501 }),
      },
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      ...(o.paper && {
        store_settings: {
          findFirst: jest.fn().mockResolvedValue({
            settings: {
              restaurant: {
                kitchen_mode: 'physical', paper_delivery_mode: 'all', auto_delivery: o.paper.autoDelivery,
              },
            },
          }),
        },
        stores: { findFirst: jest.fn().mockResolvedValue({ industries: ['restaurant'] }) },
        order_events: {
          findMany: jest.fn(async ({ where }: any = {}) =>
            where?.event_type?.in?.includes('kitchen_fired')
              ? [{
                  event_type: 'kitchen_fired', order_item_id: null,
                  payload: {
                    ticket_ids: [90],
                    paper_items: [{ order_item_id: ITEM, product_id: 11, product_variant_id: null, quantity: 3 }],
                  },
                }]
              : []),
        },
        kitchen_print_tasks: {
          findMany: jest.fn().mockResolvedValue([]),
          findFirst: jest.fn().mockResolvedValue(null),
        },
      }),
    };
    const prisma: any = {
      ...tx,
      // Una transacción que falla no deja nada escrito.
      $transaction: jest.fn(async (run: any) => {
        const before = [{ ...line }, { ...header }];
        const paid = payments.map((p) => ({ ...p }));
        try {
          return await run(tx);
        } catch (error) {
          Object.assign(line, before[0]);
          Object.assign(header, before[1]);
          payments.forEach((p, index) => Object.assign(p, paid[index]));
          throw error;
        }
      }),
    };
    const stock = {
      getDefaultLocationForProduct: jest.fn().mockResolvedValue(1),
      updateStock: jest.fn().mockResolvedValue({}),
      releaseReservationQuantity: jest.fn().mockResolvedValue(0),
    };
    const history = { record: jest.fn().mockResolvedValue({ id: 1 }) };
    const money = {
      getOptions: jest.fn(async () => ({
        now: { paid: payments.filter((p) => p.state === 'succeeded').reduce((sum, p) => sum + p.amount, 0) },
        blocked_reason: null,
        payments: payments.filter((p) => p.state === 'succeeded').map((p) => ({
          id: p.id,
          available: p.amount,
          methods: [
            { value: 'original_payment', available: true },
            { value: 'cash', available: true },
            { value: 'store_credit', available: true },
          ],
        })),
      })),
      refund: jest.fn(async (_order: number, dto: any) => {
        refunds.push({
          state: 'completed', amount: dto.amount, payment_id: dto.payment_id,
          order_effect: dto.order_effect, refund_items: [],
        });
      }),
    };
    const events = { emit: jest.fn() };
    const service = new OrderFlowService(
      prisma, events as any, {} as any, {} as any, {} as any, stock as any,
      {} as any, {} as any, { logCustom: jest.fn() } as any, {} as any, undefined,
      { get: (token: any) => (token?.name === 'ReturnedMoneyService' ? money : (o.tables ?? null)) } as any,
      undefined, undefined, undefined, history as any,
    );
    const kds = { emitTicketUpdatedEvent: jest.fn(), emitTicketCancelledEvent: jest.fn() };
    (service as any).kitchenFireService = kds;
    jest.spyOn(service, 'getOrder').mockImplementation(async () => readOrder() as any);
    const cancel = (options: any = {}, destination: 'restock' | 'waste' = 'restock') =>
      RequestContextService.runIsolated(
        { user_id: 7, store_id: 4, is_super_admin: false, is_owner: true },
        () => service.cancelDeliveredOrderItem(ORDER, ITEM, 'No le gustó', destination, options),
      ) as Promise<any>;
    /** La línea salió con la venta a 3.000 la unidad: lo que se avisa a Contabilidad al volver. */
    const soldAtCost = () => {
      tx.inventory_transactions.findMany.mockResolvedValue([
        { id: 1, notes: 'Order delivered', quantity_change: -quantity, total_cost: 3000 * quantity },
      ]);
      stock.updateStock.mockResolvedValue({ cost_snapshot: { unit_cost: 5000, total_cost: 5000 } });
      return () =>
        events.emit.mock.calls
          .filter(([name]) => name === 'order_item.accounting.restocked')
          .map(([, event]) => event);
    };
    return { service, cancel, line, other, header, payments, tx, stock, history, money, kds, soldAtCost };
  };

  const advance = { id: 1, state: 'succeeded', amount: 50000, transaction_id: 'SVC-9-ADVANCE-1' };

  it('consumo de 80.000 con abono de 50.000: cancelar 20.000 deja 10.000 por pagar, sin reembolso', async () => {
    const ctx = build({ payments: [{ id: 1, state: 'succeeded', amount: 50000 }] });
    await ctx.cancel();
    expect(ctx.line.cancelled_at).toBeInstanceOf(Date);
    expect(ctx.header).toMatchObject({ grand_total: 60000, remaining: 10000 });
    expect(ctx.stock.updateStock).toHaveBeenCalledTimes(1);
    expect(ctx.money.refund).not.toHaveBeenCalled();
  });

  it('domicilio: cancelar lo único que faltaba por salir pone la orden al día con su remisión', async () => {
    const ctx = build({ payments: [{ id: 1, state: 'succeeded', amount: 50000 }] });
    Object.assign(ctx.other, { id: 201, product_id: 12, product_variant_id: null, delivered_at: new Date() });
    const read = ctx.tx.orders.findFirst.getMockImplementation()!;
    ctx.tx.orders.findFirst.mockImplementation(async () => ({
      ...(await read()), delivery_type: 'home_delivery', order_items: [ctx.line, ctx.other],
    }) as any);
    // Solo salió el otro producto; el plato quedó «entregado» en cocina.
    Object.assign(ctx.service['prisma'], {
      dispatch_notes: {
        findMany: jest.fn().mockResolvedValue([{
          id: 1, status: 'delivered', direction: 'outbound',
          dispatch_note_items: [
            { sales_order_item_id: 201, product_id: 12, product_variant_id: null, dispatched_quantity: 1 },
          ],
        }]),
      },
      refund_items: { findMany: jest.fn().mockResolvedValue([]) },
      dispatch_route_stops: { findFirst: jest.fn().mockResolvedValue(null) },
    });
    const move = jest.spyOn(ctx.service as any, 'updateOrderState').mockResolvedValue(undefined);
    jest.spyOn(ctx.service as any, 'emitDeliveredOrderInvoiceIfReady').mockResolvedValue(undefined);

    await ctx.service.reconcileIfNothingLeftToDispatch(ORDER);
    expect(move).not.toHaveBeenCalled();

    await ctx.cancel();
    expect(ctx.line.cancelled_at).toBeInstanceOf(Date);
    // Quedan 10.000 por cobrar: llega a entregada, no a finalizada.
    expect(move.mock.calls.map((call) => call[1])).toEqual(['shipped', 'delivered']);
  });

  it('la cuenta abierta de un huésped de hotel no se cancela desde aquí: ni reembolso ni cambio de total', async () => {
    const ctx = build({ payments: [{ id: 1, state: 'succeeded', amount: 70000 }] });
    const order = { ...(await ctx.service.getOrder(ORDER)), state: 'draft', lodging_folio: { id: 40 } };
    jest.spyOn(ctx.service, 'getOrder').mockResolvedValue(order as any);
    const blocked = { errorCode: 'ORD_STATUS_001' };
    await expect(ctx.cancel()).rejects.toMatchObject(blocked);
    await expect(ctx.cancel({ surplus: { method: 'cash', amount: 10000 } })).rejects.toMatchObject(blocked);
    await expect(ctx.service.previewDeliveredCancel(ORDER, ITEM)).rejects.toMatchObject(blocked);
    expect(ctx.money.refund).not.toHaveBeenCalled();
    expect(ctx.stock.updateStock).not.toHaveBeenCalled();
    expect(ctx.line.cancelled_at).toBeNull();
    expect(ctx.header.grand_total).toBe(80000);
  });

  it('un anticipo sin consumir no cobra los productos, aunque supere el total', async () => {
    const ctx = build({ payments: [advance], other: 10000 });
    await ctx.cancel({}, 'waste');
    expect(ctx.line.cancelled_at).toBeInstanceOf(Date);
    expect(ctx.header.grand_total).toBe(10000);
    expect(ctx.stock.updateStock).not.toHaveBeenCalled();
    expect(ctx.money.refund).not.toHaveBeenCalled();
  });

  it.each([
    ['pagada por completo', { payments: [{ id: 1, state: 'succeeded', amount: 80000 }] }],
    ['con el anticipo ya aplicado', { payments: [{ ...advance, amount: 80000 }], applied: [1] }],
  ])('la cuenta %s sigue pidiendo reembolso', async (_label, opts) => {
    const ctx = build(opts);
    await expect(ctx.cancel()).rejects.toMatchObject({ errorCode: 'ORD_ITEM_CANCEL_PAID_001' });
    expect(ctx.line.cancelled_at).toBeNull();
  });

  it('una ruta quitó del saldo lo no entregado: se reembolsa y la deuda no revive', async () => {
    // Pedido de 80.000: recibió y pagó 50.000; los otros 30.000 volvieron en la ruta.
    const ctx = build({ payments: [{ id: 1, state: 'succeeded', amount: 50000 }], writtenOff: true });
    await expect(ctx.cancel()).rejects.toMatchObject({ errorCode: 'ORD_ITEM_CANCEL_PAID_001' });
    expect(ctx.line.cancelled_at).toBeNull();
    expect(ctx.tx.orders.update).not.toHaveBeenCalled();
    expect(ctx.stock.updateStock).not.toHaveBeenCalled();
  });

  it('la ruta condonó entre la lectura y el bloqueo: tampoco cancela', async () => {
    const ctx = build({ payments: [{ id: 1, state: 'succeeded', amount: 50000 }], writtenOff: true });
    ctx.tx.orders.findFirst.mockResolvedValueOnce({
      grand_total: 80000, tip_amount: 0, refunds: [], _count: { order_events: 0 },
      payments: [{ id: 1, state: 'succeeded', amount: 50000, withheld_amount: 0, gateway_response: null }],
    } as any);
    await expect(ctx.cancel()).rejects.toMatchObject({ errorCode: 'ORD_ITEM_CANCEL_PAID_001' });
    expect(ctx.service['prisma'].$transaction).toHaveBeenCalledTimes(1);
    expect(ctx.line.cancelled_at).toBeNull();
  });

  describe('lo pagado supera el nuevo total', () => {
    const over = () => build({ payments: [{ id: 1, state: 'succeeded', amount: 70000 }] });

    it('sin decisión: no cambia nada y dice cuánto sobra y cómo devolverlo', async () => {
      const ctx = over();
      const error: any = await ctx.cancel().catch((caught) => caught);
      expect(error.errorCode).toBe('ORD_ITEM_CANCEL_SURPLUS_001');
      expect(error.getResponse().details).toMatchObject({
        surplus: 10000,
        new_total: 60000,
        methods: [{ value: 'cash' }, { value: 'store_credit' }],
      });
      expect(ctx.line.cancelled_at).toBeNull();
      expect(ctx.header.grand_total).toBe(80000);
      expect(ctx.money.refund).not.toHaveBeenCalled();
    });

    it('con decisión: devuelve solo el sobrante, una vez, y la cuenta queda saldada', async () => {
      const ctx = over();
      const view = await ctx.cancel({ surplus: { method: 'cash', amount: 10000 } });
      expect(ctx.money.refund).toHaveBeenCalledTimes(1);
      expect(ctx.money.refund).toHaveBeenCalledWith(
        ORDER,
        expect.objectContaining({
          amount: 10000, payment_id: 1, refund_method: 'cash', order_effect: 'owed', expected_paid: 70000,
        }),
        { id: 7 },
        undefined,
        { openAccount: true },
      );
      expect(ctx.line.cancelled_at).toBeInstanceOf(Date);
      expect(ctx.header).toMatchObject({ grand_total: 60000, remaining: 0 });
      expect(view.returned_surplus).toEqual({ amount: 10000, method: 'cash', refunds: [{ amount: 10000 }] });
    });

    it('la cancelación corre otra vez al devolver el sobrante, pero su costo se avisa una sola vez', async () => {
      const ctx = over();
      const announced = ctx.soldAtCost();
      await ctx.cancel({ surplus: { method: 'cash', amount: 10000 } });
      expect(announced()).toMatchObject([
        { order_item_id: ITEM, total_cost: 3000, cost_exits: [{ order_item_id: ITEM, cost: 3000 }] },
      ]);
      expect(announced()[0]).not.toHaveProperty('cancel_event_id');
    });

    it('QUI-1488: con una transferencia de la mesa en espera no devuelve dinero ni cancela', async () => {
      const waiting = (metadata: Record<string, unknown> = {}) => build({
        payments: [
          { id: 1, state: 'succeeded', amount: 70000 },
          {
            id: 2, state: 'pending', amount: 10000,
            gateway_response: { table_session_id: 5, metadata: { awaiting_bank: true, ...metadata } },
          },
        ],
      });
      const surplus = { method: 'cash' as const, amount: 10000 };
      const ctx = waiting();
      for (const decision of [{}, { surplus }]) {
        await expect(ctx.cancel(decision)).rejects.toMatchObject({ errorCode: 'POS_TABLE_AWAITING_TRANSFER_001' });
      }
      expect(ctx.money.refund).not.toHaveBeenCalled();
      expect(ctx.line.cancelled_at).toBeNull();
      expect(ctx.header.grand_total).toBe(80000);

      // Rechazada en Pagos ya no se espera: devuelve el sobrante y cancela.
      const rejected = waiting({ bank_rejected_at: '2026-12-29T10:00:00.000Z' });
      await rejected.cancel({ surplus });
      expect(rejected.money.refund).toHaveBeenCalledTimes(1);
      expect(rejected.line.cancelled_at).toBeInstanceOf(Date);
    });

    it('si el sobrante cambió, no mueve dinero y vuelve a preguntar', async () => {
      const ctx = over();
      await expect(ctx.cancel({ surplus: { method: 'cash', amount: 5000 } })).rejects.toMatchObject({
        errorCode: 'ORD_ITEM_CANCEL_SURPLUS_001',
      });
      expect(ctx.money.refund).not.toHaveBeenCalled();
    });

    it('si el dinero no pudo salir, el producto no se cancela', async () => {
      const ctx = over();
      ctx.money.refund.mockRejectedValueOnce(new Error('caja cerrada'));
      await expect(ctx.cancel({ surplus: { method: 'cash', amount: 10000 } })).rejects.toThrow('caja cerrada');
      expect(ctx.line.cancelled_at).toBeNull();
      expect(ctx.header.grand_total).toBe(80000);
    });
  });

  describe('con descuento', () => {
    const paid = [{ id: 1, state: 'succeeded', amount: 70000 }];

    it.each([
      ['promoción propia de 5.000', { line: 5000 }, 60000, 10000],
      ['10 % repartido en los productos', { line: 2000, other: 6000 }, 54000, 16000],
    ])('%s: el descuento de lo cancelado sale con ello', async (_label, discounts, total, surplus) => {
      const ctx = build({ payments: [...paid], discounts });
      const error: any = await ctx.cancel().catch((caught) => caught);
      expect(error.getResponse().details).toMatchObject({ surplus, new_total: total });

      await ctx.cancel({ surplus: { method: 'cash', amount: surplus } });
      expect(ctx.money.refund).toHaveBeenCalledTimes(1);
      expect(ctx.money.refund.mock.calls[0][1]).toMatchObject({ amount: surplus });
      expect(ctx.header).toMatchObject({ grand_total: total, remaining: 0 });
    });

    it('con un abono menor, el cliente queda debiendo lo justo', async () => {
      const ctx = build({
        payments: [{ id: 1, state: 'succeeded', amount: 50000 }], discounts: { line: 5000 },
      });
      await ctx.cancel();
      expect(ctx.header).toMatchObject({ grand_total: 60000, discount_amount: 0, remaining: 10000 });
    });

    it('descuento general sin repartir: no devuelve dinero ni cancela, y dice qué hacer', async () => {
      const ctx = build({ payments: [...paid], discounts: { header: 8000 } });
      const error: any = await ctx
        .cancel({ surplus: { method: 'cash', amount: 18000 } })
        .catch((caught) => caught);
      expect(error.errorCode).toBe('ORD_ITEM_CANCEL_SURPLUS_001');
      expect(error.getResponse().details).toMatchObject({ methods: [] });
      expect(ctx.money.refund).not.toHaveBeenCalled();
      expect(ctx.line.cancelled_at).toBeNull();
      expect(ctx.header.grand_total).toBe(72000);
    });
  });

  describe('QUI-1507 — bebida que ya salió en la comanda física', () => {
    const cancelOne = async (autoDelivery: boolean) => {
      const ctx = build({ line: 30000, quantity: 3, paper: { autoDelivery } });
      return (await ctx.cancel({ quantity: 1, expectedQuantity: 3 })) as any;
    };

    it('con «Entregas automáticas», cancelar 1 de 3 pide la hoja de corrección', async () => {
      expect((await cancelOne(true)).kitchen_correction_document_ids).toEqual([`90:correction:-${ITEM}:1:3`]);
    });

    it('entregada a mano ya la tiene el cliente: no sale otra hoja', async () => {
      expect((await cancelOne(false)).kitchen_correction_document_ids).toBeUndefined();
    });
  });

  describe('con un cobro contra entrega pendiente', () => {
    const cod = (amount: number): Payment => ({
      id: 2, state: 'pending', amount,
      store_payment_method: { system_payment_method: { processing_mode: 'ON_DELIVERY' } },
    });

    it.each([
      ['no queda saldo: se anula', 60000, { state: 'cancelled' }],
      ['queda saldo: pide lo que falta', 50000, { state: 'pending', amount: 10000 }],
    ])('%s', async (_label, amount, expected) => {
      const ctx = build({ payments: [{ id: 1, state: 'succeeded', amount }, cod(80000 - amount)] });
      await ctx.cancel();
      expect(ctx.line.cancelled_at).toBeInstanceOf(Date);
      expect(ctx.payments[1]).toMatchObject(expected);
    });
  });

  describe('una parte de las unidades', () => {
    it('1 de 3: quedan 2 entregadas, vuelve 1 al inventario y queda en el historial', async () => {
      const ctx = build({ line: 30000, quantity: 3 });
      await ctx.cancel({ quantity: 1, expectedQuantity: 3 });
      expect(ctx.line).toMatchObject({ quantity: 2, total_price: 20000, cancelled_at: null });
      expect(ctx.header.grand_total).toBe(80000);
      expect(ctx.stock.updateStock).toHaveBeenCalledWith(
        expect.objectContaining({ quantity_change: 1, movement_type: 'return' }), expect.anything(),
      );
      expect(ctx.history.record).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          type: 'item_cancelled',
          actorUserId: 7,
          payload: expect.objectContaining({
            partial: true, delivered: true, destination: 'restock', reason: 'No le gustó',
            quantity_cancelled: 1, quantity_after: 2, total_price_cancelled: 10000,
          }),
        }),
      );
    });

    it('con la remisión anulada (sin marca), las canceladas quedan como nunca salidas', async () => {
      const ctx = build({ line: 30000, quantity: 3 });
      ctx.line.inventory_committed = false;
      await ctx.cancel({ quantity: 2, expectedQuantity: 3 });
      expect(ctx.stock.updateStock).not.toHaveBeenCalled();
      expect(ctx.history.record).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ payload: expect.objectContaining({ units_never_out: 2 }) }),
      );
    });

    it('de 3 salió 1 en una remisión: cancelar 2 suelta su apartado y no suma existencias', async () => {
      const ctx = build({ line: 30000, quantity: 3 });
      const delivered = {
        id: 31, status: 'delivered', delivered_at: new Date(),
        dispatch_note_items: [{ sales_order_item_id: ITEM, dispatched_quantity: 1 }],
      };
      ctx.tx.dispatch_notes.findMany.mockImplementation(async ({ where }: any) =>
        !where.status?.in || where.status.in.includes(delivered.status) ? [delivered] : [],
      );
      ctx.tx.inventory_transactions.findMany.mockResolvedValue([
        { id: 1, order_item_id: ITEM, product_id: 11, quantity_change: -1, notes: 'Despacho remisión #31', transaction_date: new Date() },
      ]);
      ctx.tx.refund_items = { findMany: jest.fn().mockResolvedValue([]) };
      await ctx.cancel({ quantity: 2, expectedQuantity: 3 });
      expect(ctx.stock.updateStock).not.toHaveBeenCalled();
      expect(ctx.stock.releaseReservationQuantity).toHaveBeenCalledWith(
        'order', ORDER, 11, undefined, 2, 'cancelled', expect.anything(),
      );
      // El inventario lo lee después: esas 2 no volvieron, nunca salieron.
      expect(ctx.history.record).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          payload: expect.objectContaining({ quantity_cancelled: 2, units_never_out: 2 }),
        }),
      );
    });

    it('cada cancelación avisa el costo de sus unidades con su propia llave', async () => {
      const ctx = build({ line: 30000, quantity: 3 });
      const announced = ctx.soldAtCost();
      ctx.history.record.mockResolvedValueOnce({ id: 701 }).mockResolvedValueOnce({ id: 702 });
      await ctx.cancel({ quantity: 1, expectedQuantity: 3 });
      await ctx.cancel({ quantity: 1, expectedQuantity: 2 });
      const unit = { order_item_id: ITEM, total_cost: 3000, cost_exits: [{ order_item_id: ITEM, cost: 3000 }] };
      expect(announced()).toMatchObject([
        { ...unit, cancel_event_id: 701 }, { ...unit, cancel_event_id: 702 },
      ]);
      expect(ctx.stock.updateStock).toHaveBeenLastCalledWith(
        expect.objectContaining({ quantity_change: 1, movement_unit_cost: 3000, restores_cost: true }),
        expect.anything(),
      );
    });

    it('1 de 3 de un plato enviado a cocina: regresa el costo de esa unidad, hasta lo que cargó la cocina', async () => {
      const ctx = build({
        line: 30000, quantity: 3, prepared: { consumed: true },
        kitchen: [{ id: 31, status: 'delivered', quantity: 3, kitchen_ticket_id: 9 }],
      });
      (ctx.kds as any).findTicketConsumedLeaves = jest.fn().mockResolvedValue([
        { product_id: 50, product_variant_id: null, quantity_change: -3, unit_cost: 1000, total_cost: 3000 },
      ]);
      const onPreparedDishDisposition = jest.fn().mockResolvedValue(null);
      (ctx.service as any).autoEntryService = { onPreparedDishDisposition };
      await ctx.cancel({ quantity: 1, expectedQuantity: 3 });
      expect(onPreparedDishDisposition).toHaveBeenCalledTimes(1);
      expect(onPreparedDishDisposition).toHaveBeenCalledWith(
        expect.objectContaining({
          disposition: 'reuse', total_cost: 1000, partial_disposition_id: 5501,
          cost_exits: [{ order_item_id: ITEM, cost: 1000 }],
        }),
      );
    });

    it('1 de 3 de un plato que nunca fue a cocina: se cancela sin tocar inventario', async () => {
      const ctx = build({ line: 30000, quantity: 3, prepared: { consumed: false } });
      await ctx.cancel({ quantity: 1, expectedQuantity: 3 });
      expect(ctx.line).toMatchObject({ quantity: 2, total_price: 20000, cancelled_at: null });
      expect(ctx.header.grand_total).toBe(80000);
      expect(ctx.stock.updateStock).not.toHaveBeenCalled();
      expect(ctx.stock.releaseReservationQuantity).not.toHaveBeenCalled();
    });

    it('la comanda baja a lo que queda, sin cambiar su estado ni volver a cocina', async () => {
      const kitchen = [
        { id: 31, status: 'delivered', quantity: 3, kitchen_ticket_id: 9 },
        { id: 30, status: 'ready', quantity: 3, kitchen_ticket_id: 8 },
        { id: 29, status: 'cancelled', quantity: 3, kitchen_ticket_id: 7 },
      ];
      const ctx = build({ line: 30000, quantity: 3, kitchen });
      await ctx.cancel({ quantity: 1, expectedQuantity: 3 });
      expect(kitchen.map((row) => [row.id, row.status, row.quantity])).toEqual([
        [31, 'delivered', 2], [30, 'ready', 2], [29, 'cancelled', 3],
      ]);
      expect(ctx.tx.kitchen_ticket_items.update.mock.calls[0][0].data).toEqual({
        quantity: 2, cancelled_quantity: { increment: 1 }, updated_at: expect.any(Date),
      });
      expect(ctx.kds.emitTicketUpdatedEvent.mock.calls).toEqual([[9], [8]]);
      expect(ctx.kds.emitTicketCancelledEvent).not.toHaveBeenCalled();
      expect(ctx.stock.updateStock).toHaveBeenCalledTimes(1);
    });

    it('un plato con insumos gastados y sin comanda solo se cancela completo', async () => {
      const ctx = build({ line: 30000, quantity: 3, prepared: { consumed: true } });
      await expect(ctx.cancel({ quantity: 1, expectedQuantity: 3 })).rejects.toMatchObject({
        errorCode: 'ORD_ITEM_PARTIAL_CANCEL_001',
      });
      expect(ctx.line.quantity).toBe(3);
    });

    it('si otra persona ya canceló unidades, no cancela dos veces', async () => {
      const ctx = build({ line: 30000, quantity: 3 });
      ctx.tx.order_items.findFirst
        .mockResolvedValueOnce({ ...ctx.line })
        .mockResolvedValueOnce({ ...ctx.line, quantity: 2 });
      const view = await ctx.cancel({ quantity: 1, expectedQuantity: 3 });
      expect(view.item_cancel_stale).toBe(true);
      expect(ctx.tx.order_items.update).not.toHaveBeenCalled();
      expect(ctx.stock.updateStock).not.toHaveBeenCalled();
    });
  });

  it('una línea con unidades ya reembolsadas no vuelve entera al inventario', async () => {
    const ctx = build({ line: 30000, quantity: 3 });
    ctx.line.refunded_qty = 1;
    await expect(ctx.cancel()).rejects.toMatchObject({ errorCode: 'ORD_ITEM_PARTIAL_CANCEL_001' });
    expect(ctx.line.cancelled_at).toBeNull();
    expect(ctx.stock.updateStock).not.toHaveBeenCalled();
  });

  it('la línea entera devuelve las unidades que tiene con la orden bloqueada', async () => {
    const ctx = build({ line: 30000, quantity: 3 });
    ctx.tx.order_items.findFirst
      .mockResolvedValueOnce({ ...ctx.line })
      .mockResolvedValueOnce({ ...ctx.line, quantity: 1 });
    await ctx.cancel();
    expect(ctx.line.cancelled_at).toBeInstanceOf(Date);
    expect(ctx.stock.updateStock).toHaveBeenCalledWith(
      expect.objectContaining({ quantity_change: 1 }), expect.anything(),
    );
  });

  describe('mesa abierta con cupón', () => {
    /** El recálculo real del cupón se prueba en `open-order-promotion.service.spec.ts`. */
    const table = (total: number, lost: { error_code: string; message: string } | null = null) => {
      const kept = { id: 3, code: 'DIEZ', state: 'draft' };
      return {
        readAppliedCouponInTx: jest.fn(async () => kept),
        repriceAccountInTx: jest.fn(async (tx: any, orderId: number, _opts: any) => {
          await tx.orders.update({ where: { id: orderId }, data: { grand_total: total, discount_amount: 60000 - total } });
          return { code: 'DIEZ', discount: 60000 - total, lost };
        }),
        announceAccountItemsChanged: jest.fn(),
      };
    };
    const discounts = { line: 2000, other: 6000 };
    const paid = (amount: number) => [{ id: 1, state: 'succeeded', amount }];

    it('abono sin sobrante: el cupón sigue y el saldo sale del total con cupón', async () => {
      const tables = table(54000);
      const ctx = build({ tables, discounts, payments: paid(50000) });
      await ctx.cancel();
      expect(tables.repriceAccountInTx).toHaveBeenCalledWith(
        expect.anything(), ORDER, { keepCoupon: expect.objectContaining({ code: 'DIEZ' }) },
      );
      // Se leyó con el producto todavía en la cuenta.
      expect(tables.readAppliedCouponInTx.mock.invocationCallOrder[0]).toBeLessThan(
        ctx.tx.order_items.update.mock.invocationCallOrder[0],
      );
      expect(ctx.header).toMatchObject({ grand_total: 54000, remaining: 4000 });
      expect(ctx.money.refund).not.toHaveBeenCalled();
    });

    it('con sobrante: propone y devuelve lo que sobra del total con cupón', async () => {
      const ctx = build({ tables: table(54000), discounts, payments: paid(60000) });
      const asked: any = await ctx.cancel().catch((caught) => caught);
      expect(asked.getResponse().details).toMatchObject({ surplus: 6000, new_total: 54000 });
      await ctx.cancel({ surplus: { method: 'cash', amount: 6000 } });
      expect(ctx.money.refund.mock.calls[0][1]).toMatchObject({ amount: 6000 });
      expect(ctx.header).toMatchObject({ grand_total: 54000, remaining: 0 });
    });

    it('si deja de aplicar no cancela hasta que la persona lo acepte', async () => {
      const lost = { error_code: 'CPN_MIN_001', message: 'mínimo' };
      const ctx = build({ tables: table(60000, lost), discounts, payments: paid(50000) });
      const asked: any = await ctx.cancel().catch((caught) => caught);
      expect(asked.errorCode).toBe('ORD_ITEM_CANCEL_COUPON_001');
      expect(asked.getResponse().details).toMatchObject({ coupon: { code: 'DIEZ', lost }, new_total: 60000 });
      expect(ctx.line.cancelled_at).toBeNull();
      expect(ctx.header.grand_total).toBe(72000);

      await ctx.cancel({ acceptCouponLoss: true });
      expect(ctx.line.cancelled_at).toBeInstanceOf(Date);
      expect(ctx.header).toMatchObject({ grand_total: 60000, remaining: 10000 });
    });

    it('la vista previa da ese mismo total y no guarda nada', async () => {
      const ctx = build({ tables: table(54000), discounts, payments: paid(50000) });
      const view = await RequestContextService.runIsolated(
        { user_id: 7, store_id: 4, is_super_admin: false, is_owner: true },
        () => ctx.service.previewDeliveredCancel(ORDER, ITEM),
      );
      expect(view).toMatchObject({ new_total: 54000, coupon: { code: 'DIEZ', discount: 6000, lost: null } });
      expect(ctx.line.cancelled_at).toBeNull();
      expect(ctx.header.grand_total).toBe(72000);
      expect(ctx.stock.updateStock).not.toHaveBeenCalled();
    });
  });

  it('una cuenta dividida no ofrece cancelar lo entregado y no hace consultas', async () => {
    await expect(
      readDeliveredCancelGate({} as any, {
        id: ORDER, state: 'draft', grand_total: 100, payments: [], active_financial_split_id: 4,
        order_items: [{ delivered_at: new Date() }],
      }),
    ).resolves.toBe('locked');
  });

  it('dos personas a la vez: la segunda no devuelve inventario otra vez', async () => {
    const ctx = build();
    ctx.tx.order_items.findFirst
      .mockResolvedValueOnce({ ...ctx.line })
      .mockResolvedValueOnce({ ...ctx.line, cancelled_at: new Date() });
    await ctx.cancel();
    expect(ctx.stock.updateStock).not.toHaveBeenCalled();
    expect(ctx.tx.order_items.update).not.toHaveBeenCalled();
  });

  describe('un producto entregado cuyo ticket volvió a cocina', () => {
    const check = (permissions: string[]) => {
      const ctx = build();
      ctx.tx.audit_logs.findFirst.mockResolvedValue({ id: 1 });
      return RequestContextService.runIsolated(
        { user_id: 9, store_id: 4, is_super_admin: false, is_owner: false, permissions },
        () => ctx.service.assertMayCancelReopenedDelivery(ctx.tx, ORDER, [ITEM]),
      );
    };

    it('no lo cancela quien no tiene el permiso', () =>
      expect(check(['store:orders:order_flow:create'])).rejects.toMatchObject({
        errorCode: 'ORD_ITEM_CANCEL_DELIVERED_PERM_001',
      }));

    it('lo cancela quien sí lo tiene', () =>
      expect(check(['store:orders:order_flow:cancel_delivered'])).resolves.toBeUndefined());
  });

  it.each([[null, 'available'], [{ id: 5, status: 'accepted' }, 'invoiced']])(
    'mesa y estación: con factura %j lo entregado queda «%s»',
    async (invoice, gate) => {
      const prisma: any = { invoices: { findFirst: jest.fn(async () => invoice) } };
      await expect(
        readDeliveredCancelGate(prisma, {
          id: ORDER, state: 'draft', grand_total: 100, payments: [], order_items: [{ delivered_at: new Date() }],
        }),
      ).resolves.toBe(gate);
    },
  );

  it.each([[0, 'available'], [1, 'invoiced']])(
    'mesa: con %i facturas contadas en la lectura de la orden queda «%s», sin otra consulta',
    async (invoices, gate) => {
      const prisma: any = { invoices: { findFirst: jest.fn() } };
      await expect(
        readDeliveredCancelGate(prisma, {
          id: ORDER, state: 'draft', grand_total: 100, payments: [], _count: { invoices, order_events: 0 },
          order_items: [{ delivered_at: new Date() }],
        }),
      ).resolves.toBe(gate);
      expect(prisma.invoices.findFirst).not.toHaveBeenCalled();
    },
  );

  it.each([[0, 'available'], [1, 'charged']])(
    'mesa y estación: con %i ajustes de ruta y un abono queda «%s»',
    async (order_events, gate) => {
      await expect(
        readDeliveredCancelGate({} as any, {
          id: ORDER, state: 'shipped', grand_total: 80000, _count: { invoices: 0, order_events },
          payments: [{ id: 1, state: 'succeeded', amount: 50000 }] as any,
          order_items: [{ delivered_at: new Date() }],
        }),
      ).resolves.toBe(gate);
    },
  );

  it('ordinaryCharge: sin total cargado se trata como cobrada', () => {
    expect(ordinaryCharge({ payments: [] }).charged_in_full).toBe(true);
    expect(ordinaryCharge({ grand_total: 100, payments: [] }).charged_in_full).toBe(false);
  });
});
