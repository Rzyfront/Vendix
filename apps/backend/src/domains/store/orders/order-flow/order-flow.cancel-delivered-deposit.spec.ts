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
    /** Plato preparado: con o sin insumos gastados. */
    prepared?: { consumed: boolean };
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
      order_item_taxes: [], order_item_options: [], kitchen_ticket_items: [],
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
      grand_total: header.grand_total, order_promotions: [], stores: { organization_id: 1 },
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
          header.remaining = Number(data.remaining_balance);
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
      kitchen_ticket_items: { findFirst: jest.fn().mockResolvedValue(null) },
      audit_logs: { findFirst: jest.fn().mockResolvedValue(null) },
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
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
        now: { paid: payments.reduce((sum, p) => sum + p.amount, 0) },
        blocked_reason: null,
        payments: payments.map((p) => ({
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
    const service = new OrderFlowService(
      prisma, { emit: jest.fn() } as any, {} as any, {} as any, {} as any, stock as any,
      {} as any, {} as any, { logCustom: jest.fn() } as any, {} as any, undefined,
      { get: (token: any) => (token?.name === 'ReturnedMoneyService' ? money : null) } as any,
      undefined, undefined, undefined, history as any,
    );
    jest.spyOn(service, 'getOrder').mockImplementation(async () => readOrder() as any);
    const cancel = (options: any = {}, destination: 'restock' | 'waste' = 'restock') =>
      RequestContextService.runIsolated(
        { user_id: 7, store_id: 4, is_super_admin: false, is_owner: true },
        () => service.cancelDeliveredOrderItem(ORDER, ITEM, 'No le gustó', destination, options),
      ) as Promise<any>;
    return { service, cancel, line, header, payments, tx, stock, history, money };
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
      expect(view.returned_surplus).toEqual({ amount: 10000, method: 'cash' });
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

    it('1 de 3 de un plato que nunca fue a cocina: se cancela sin tocar inventario', async () => {
      const ctx = build({ line: 30000, quantity: 3, prepared: { consumed: false } });
      await ctx.cancel({ quantity: 1, expectedQuantity: 3 });
      expect(ctx.line).toMatchObject({ quantity: 2, total_price: 20000, cancelled_at: null });
      expect(ctx.header.grand_total).toBe(80000);
      expect(ctx.stock.updateStock).not.toHaveBeenCalled();
      expect(ctx.stock.releaseReservationQuantity).not.toHaveBeenCalled();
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
