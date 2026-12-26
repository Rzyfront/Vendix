import { OrderTicketService } from './order-ticket.service';
import type { Order, OrderItem } from '../interfaces/order.interface';

/**
 * QUI-979 — sección Crédito del tiquete cliente (`toTicketData`).
 *
 * La venta a crédito publica `credit` (total/abonado/saldo + Cuotas X de Y +
 * historial + calendario); el contado y la cancelada salen sin la llave
 * (payload byte-idéntico). Espejo de `attachCreditSection` del backend: el
 * historial acá solo trae abonos POS (el `findOne` no trae `ar_payments`).
 */
describe('OrderTicketService — sección Crédito (QUI-979)', () => {
  const service = new OrderTicketService();

  const baseOrder = (over: Partial<Order> = {}): Order =>
    ({
      id: 7,
      order_number: 'POS-0007',
      state: 'created',
      payment_form: '2',
      credit_type: 'installments',
      subtotal_amount: 100000,
      tax_amount: 0,
      discount_amount: 0,
      grand_total: 100000,
      total_paid: 20000,
      remaining_balance: 80000,
      total_with_interest: 100000,
      currency: 'COP',
      created_at: '2026-08-27T14:15:00.000Z',
      order_items: [],
      payments: [],
      order_installments: [],
      ...over,
    }) as Order;

  const installment = (over: any = {}) => ({
    id: 1,
    order_id: 7,
    installment_number: 1,
    amount: 20000,
    capital_amount: 20000,
    interest_amount: 0,
    due_date: '2026-09-15',
    state: 'pending',
    amount_paid: 0,
    remaining_balance: 20000,
    created_at: '2026-08-27T14:15:00.000Z',
    updated_at: '2026-08-27T14:15:00.000Z',
    ...over,
  });

  const payment = (over: any = {}) => ({
    id: 11,
    order_id: 7,
    amount: 20000,
    currency: 'COP',
    state: 'succeeded',
    gateway_response: { metadata: { is_initial_credit_payment: true } },
    created_at: '2026-08-27T14:15:00.000Z',
    updated_at: '2026-08-27T14:15:00.000Z',
    store_payment_method: {
      id: 3,
      display_name: null,
      system_payment_method: {
        type: 'cash',
        name: 'cash',
        display_name: 'Efectivo',
      },
    },
    ...over,
  });

  it('el envío cobrado viaja al tiquete; sin envío el payload no cambia', () => {
    expect(service.toTicketData(baseOrder({ shipping_cost: '5000' as any })).shipping).toBe(5000);
    expect('shipping' in service.toTicketData(baseOrder({ shipping_cost: 0 }))).toBe(false);
  });

  it('contado: sin llave credit (payload byte-idéntico)', () => {
    const ticket = service.toTicketData(baseOrder({ payment_form: '1' }));

    expect('credit' in ticket).toBe(false);
    expect(JSON.stringify(ticket)).not.toContain('credit');
  });

  it('orden cancelada: sin sección aunque haya sido crédito', () => {
    const ticket = service.toTicketData(
      baseOrder({ state: 'cancelled' as any }),
    );

    expect('credit' in ticket).toBe(false);
  });

  it('crédito con inicial: totales derivados, X de Y, historial y calendario', () => {
    const ticket = service.toTicketData(
      baseOrder({
        payments: [payment()] as any,
        order_installments: [
          installment({ id: 1, installment_number: 1 }),
          installment({ id: 2, installment_number: 2, due_date: '2026-10-15' }),
          installment({ id: 3, installment_number: 3, due_date: '2026-11-15' }),
          installment({ id: 4, installment_number: 4, due_date: '2026-12-15' }),
        ] as any,
      }),
    );

    const credit = ticket.credit;
    expect(credit).toBeDefined();
    expect(credit!.total).toBe(100000);
    expect(credit!.paid_total).toBe(20000);
    expect(credit!.balance).toBe(80000);
    expect(credit!.installments_paid).toBe(0);
    expect(credit!.installments_total).toBe(4);
    expect(credit!.last_payment).toEqual({
      amount: 20000,
      date_formatted: '27/08/2026',
    });
    expect(credit!.payments).toEqual([
      {
        date_formatted: '27/08/2026',
        amount: 20000,
        method: 'Efectivo',
        is_initial: true,
      },
    ]);
    expect(credit!.pending_installments).toEqual([
      {
        number: 1,
        state: 'pending',
        due_date_formatted: '15/09/2026',
        balance: 20000,
      },
      {
        number: 2,
        state: 'pending',
        due_date_formatted: '15/10/2026',
        balance: 20000,
      },
      {
        number: 3,
        state: 'pending',
        due_date_formatted: '15/11/2026',
        balance: 20000,
      },
      {
        number: 4,
        state: 'pending',
        due_date_formatted: '15/12/2026',
        balance: 20000,
      },
    ]);
    // El total de la venta queda intacto.
    expect(ticket.total).toBe(100000);
  });

  it('abono posterior: X de Y e historial en orden cronológico', () => {
    const ticket = service.toTicketData(
      baseOrder({
        total_paid: 40000,
        remaining_balance: 60000,
        payments: [
          payment(),
          payment({
            id: 12,
            amount: 20000,
            gateway_response: { metadata: { is_credit_payment: true } },
            created_at: '2026-09-10T15:00:00.000Z',
            updated_at: '2026-09-10T15:00:00.000Z',
          }),
        ] as any,
        order_installments: [
          installment({
            id: 1,
            installment_number: 1,
            state: 'paid',
            amount_paid: 20000,
            remaining_balance: 0,
          }),
          installment({ id: 2, installment_number: 2, due_date: '2026-10-15' }),
        ] as any,
      }),
    );

    const credit = ticket.credit!;
    expect(credit.paid_total).toBe(40000);
    expect(credit.balance).toBe(60000);
    expect(credit.installments_paid).toBe(1);
    expect(credit.installments_total).toBe(2);
    expect(credit.payments.map((p) => p.amount)).toEqual([20000, 20000]);
    expect(credit.last_payment).toEqual({
      amount: 20000,
      date_formatted: '10/09/2026',
    });
    expect(credit.pending_installments.map((p) => p.number)).toEqual([2]);
  });

  it('QUI-1360: el sobrante abonado a la misma venta sale una sola vez', () => {
    const surplus = (applied: number) =>
      payment({
        amount: 30000,
        gateway_response: { applied_amount: applied, reconciliation_required: true },
      });
    const abono = (amount: number, from_customer_credit: boolean) => ({
      id: 5, amount, payment_date: '2026-09-10T15:00:00.000Z', payment_method: null,
      collector: { kind: 'user', user_id: 3, name: 'Juan Paz' }, from_customer_credit,
    });
    const printed = (applied: number, collections: any[]) =>
      service
        .toTicketData(baseOrder({ payments: [surplus(applied)] as any, receivable_collections: collections }))
        .credit!.payments.map((p) => p.amount);

    expect(printed(0, [abono(30000, true)])).toEqual([30000]);
    expect(printed(10000, [abono(20000, true)])).toEqual([10000, 20000]);
    expect(printed(10000, [])).toEqual([10000]);
  });

  describe('descuento por devolución (D21)', () => {
    const back = (over: any = {}) => ({
      state: 'completed', amount: '20000', order_effect: 'discount',
      order_discount_amount: '20000', refund_items: [], ...over,
    });
    const figures = (order: any, refunds?: any[]) => {
      const { total, paid_total, balance } = service.toTicketData(baseOrder({ ...order, refunds })).credit!;
      return [total, paid_total, balance];
    };
    const discounted = { grand_total: 80000, total_paid: 20000, remaining_balance: 60000 };

    it('total 80.000, abonado 20.000, saldo 60.000', () => {
      expect(figures(discounted, [back()])).toEqual([80000, 20000, 60000]);
    });

    it('con intereses, solo baja el descuento', () => {
      expect(
        figures({ ...discounted, total_with_interest: 110000, remaining_balance: 70000 }, [back()]),
      ).toEqual([90000, 20000, 70000]);
    });

    it('no se resta dos veces: sin total financiado aparte o descontado antes del crédito', () => {
      for (const total_with_interest of [null, 80000]) {
        expect(figures({ ...discounted, total_with_interest }, [back()])).toEqual([80000, 20000, 60000]);
      }
    });

    it('con intereses, el descuento de antes del crédito ya venía restado y el de después sí baja', () => {
      const order_installments = [installment({ created_at: '2026-08-27T14:15:00.000Z' })];
      const before = back({ order_effect_at: '2026-08-27T14:00:00.000Z' });
      const after = back({ order_discount_amount: '10000', order_effect_at: '2026-08-28T09:00:00.000Z' });
      const sale = { grand_total: 80000, total_with_interest: 88000, total_paid: 0, remaining_balance: 88000, order_installments };
      expect(figures(sale, [before])).toEqual([88000, 0, 88000]);
      expect(
        figures({ ...sale, grand_total: 70000, remaining_balance: 68000 }, [before, after]),
      ).toEqual([78000, 10000, 68000]);
      // La impresión masiva no trae las cuotas, solo la fecha.
      expect(
        figures({ ...sale, order_installments: undefined, credit_since: '2026-08-27T14:15:00.000Z' }, [before]),
      ).toEqual([88000, 0, 88000]);
    });

    it('sin descuento completado sale igual que antes, también con cuota condonada', () => {
      const forgiven = { total_with_interest: 110000, remaining_balance: 60000 };
      const owed = back({ order_effect: 'owed', order_discount_amount: 0 });
      for (const refunds of [undefined, [], [owed, back({ state: 'processing' })]]) {
        expect(figures(forgiven, refunds)).toEqual([110000, 50000, 60000]);
      }
    });

    it('venta de contado con abono: sin sección Crédito', () => {
      const ticket = service.toTicketData(
        baseOrder({ ...discounted, payment_form: '1', refunds: [back()] as any }),
      );
      expect('credit' in ticket).toBe(false);
    });
  });

  it('crédito libre: totales + historial, sin calendario ni nota de cuotas', () => {
    const ticket = service.toTicketData(
      baseOrder({
        credit_type: 'free',
        total_with_interest: undefined,
        total_paid: 30000,
        remaining_balance: 70000,
        payments: [payment({ amount: 30000 })] as any,
        order_installments: [],
      }),
    );

    const credit = ticket.credit!;
    expect(credit.is_installments).toBe(false);
    expect(credit.total).toBe(100000);
    expect(credit.installments_total).toBe(0);
    expect(credit.pending_installments).toEqual([]);
    expect(credit.payments).toHaveSize(1);
  });

  it('ignora pagos no succeeded en el historial', () => {
    const ticket = service.toTicketData(
      baseOrder({
        payments: [
          payment(),
          payment({ id: 13, amount: 50000, state: 'pending' }),
        ] as any,
      }),
    );

    expect(ticket.credit!.payments).toHaveSize(1);
  });

  it('respeta la zona horaria de la tienda al formatear las fechas del crédito', () => {
    // 22:30 UTC: 27/08 en Bogotá, pero ya 28/08 en Tokio.
    const order = baseOrder({
      payments: [payment({ created_at: '2026-08-27T22:30:00.000Z' })] as any,
      order_installments: [installment({ id: 1 })] as any,
    });

    const bogota = service.toTicketData(order);
    const tokyo = service.toTicketData(order, { timeZone: 'Asia/Tokyo' });

    expect(bogota.credit!.payments[0].date_formatted).toBe('27/08/2026');
    expect(tokyo.credit!.payments[0].date_formatted).toBe('28/08/2026');
  });
});

describe('OrderTicketService — línea de PESO no se imprime como empaque', () => {
  const service = new OrderTicketService();
  const line = (overrides: Partial<OrderItem>): OrderItem =>
    ({
      id: 1,
      product_name: 'Queso costeño',
      quantity: 1,
      unit_price: 20000,
      total_price: 3600,
      ...overrides,
    }) as OrderItem;

  it('pesada de 0,180 kg con 180 g descontados: sin "×180" ni presentación', () => {
    const item = line({ weight: '0.180', weight_unit: 'kg', stock_units_consumed: 180 });
    expect(service.hasPackageStockConsumption(item)).toBe(false);
    expect(service.packageMultiplier(item)).toBeNull();

    const ticket = service.toTicketData({ order_items: [item] } as unknown as Order);
    expect(ticket.items[0].isPackageUnit).toBe(false);
    expect(ticket.items[0].unitsPerPackage).toBeNull();
  });

  it('presentación real (1 bulto de 50) sigue mostrando ×50', () => {
    const item = line({ stock_units_consumed: 50 });
    expect(service.hasPackageStockConsumption(item)).toBe(true);
    expect(service.packageMultiplier(item)).toBe(50);
  });
});

describe('OrderTicketService — unidad del precio en la reimpresión (QUI-1096)', () => {
  const service = new OrderTicketService();
  const line = (overrides: Partial<OrderItem>): OrderItem =>
    ({
      id: 1,
      product_name: 'Carne',
      quantity: 300,
      unit_price: 25000,
      total_price: 7500,
      ...overrides,
    }) as OrderItem;

  it('300 g a $25.000/kg: el tiquete lleva "300 g" y el precio "/kg"', () => {
    const ticket = service.toTicketData({
      order_items: [
        line({
          sale_unit_code_snapshot: 'g',
          sale_quantity_snapshot: '300.000000',
          price_unit_code_snapshot: 'kg',
        }),
      ],
    } as unknown as Order);
    expect(ticket.items[0].saleUnitCode).toBe('g');
    expect(ticket.items[0].saleQuantity).toBe(300);
    expect(ticket.items[0].priceUnitCode).toBe('kg');
    expect(ticket.items[0].totalPrice).toBe(7500);
  });

  it('orden vieja sin unidad del precio: se reimprime como antes', () => {
    const ticket = service.toTicketData({
      order_items: [
        line({ sale_unit_code_snapshot: 'g', sale_quantity_snapshot: '300' }),
      ],
    } as unknown as Order);
    expect(ticket.items[0].saleUnitCode).toBeUndefined();
    expect(ticket.items[0].saleQuantity).toBeUndefined();
    expect(ticket.items[0].priceUnitCode).toBeUndefined();
  });

  it('venta por unidad: sin campos nuevos', () => {
    const ticket = service.toTicketData({
      order_items: [line({ quantity: 2, unit_price: 3000, total_price: 6000 })],
    } as unknown as Order);
    expect('priceUnitCode' in ticket.items[0]).toBe(false);
  });
});

describe('OrderTicketService — neto con reembolsos', () => {
  const service = new OrderTicketService();
  const netOf = (grand_total: number, items: Partial<OrderItem>[]) =>
    refundsOf(grand_total, items)?.net_total;
  const refundsOf = (grand_total: number, items: Partial<OrderItem>[], refunds?: Order['refunds']) =>
    service.toTicketData({
      id: 7,
      order_number: 'POS-0007',
      state: 'finished',
      grand_total,
      created_at: '2026-08-27T14:15:00.000Z',
      order_items: items,
      payments: [],
      refunds,
    } as unknown as Order).refunds;
  const line = (id: number, refunded_amount: number, cancelled_at: string | null) =>
    ({ id, product_name: 'Café', quantity: 1, unit_price: refunded_amount, refunded_qty: 1, refunded_amount, cancelled_at }) as any;

  it('no resta otra vez lo reembolsado antes de entregar', () => {
    expect(netOf(70, [line(1, 30, '2026-08-27T15:00:00.000Z')])).toBe(70);
  });

  it('resta lo reembolsado tras la entrega', () => {
    expect(netOf(100, [line(1, 30, null)])).toBe(70);
  });

  it('suma la propina y el envío devueltos: reembolso total queda en neto 0', () => {
    const section = refundsOf(124300, [line(1, 113000, null)], [
      { state: 'completed', amount: '124300', refund_items: [{ refund_amount: '113000' }] },
    ]);
    expect(section).toEqual(jasmine.objectContaining({ refunded_total: 124300, net_total: 0 }));
  });

  it('propina devuelta de una línea cancelada antes de entregar: se resta solo la propina', () => {
    // El total bajó de 110 a 80 al cancelar la línea de 30; la propina de 3 no baja el total.
    const section = refundsOf(80, [line(1, 30, '2026-08-27T15:00:00.000Z')], [
      { state: 'completed', amount: 33, refund_items: [{ refund_amount: 30 }] },
    ]);
    expect(section).toEqual(jasmine.objectContaining({ refunded_total: 33, net_total: 77 }));
  });

  it('no cuenta reembolsos fallidos, sin líneas o sin desglose (backend anterior)', () => {
    const section = refundsOf(100, [line(1, 30, null)], [
      { state: 'failed', amount: 50, refund_items: [{ refund_amount: 30 }] },
      { state: 'completed', amount: 20, refund_items: [] },
      { state: 'completed', amount: 40 },
    ]);
    expect(section).toEqual(jasmine.objectContaining({ refunded_total: 30, net_total: 70 }));
  });

  it('QUI-1397: imprime el dinero devuelto como descuento y no lo resta dos veces', () => {
    const section = refundsOf(80, [], [
      { state: 'completed', amount: 20, order_effect: 'discount', order_discount_amount: 20, refund_items: [] },
    ]);
    expect(section).toEqual(jasmine.objectContaining({ refunded_total: 20, net_total: 80 }));
  });

  it('MINOR-2: cuenta el reembolso solo de propina en el total reembolsado y el neto, sin contar reembolsos directos del pago', () => {
    const tipOrder = (items: Partial<OrderItem>[], refunds: Order['refunds']) =>
      service.toTicketData({
        id: 8,
        order_number: 'POS-0008',
        state: 'finished',
        grand_total: 124300,
        tip_amount: 11300,
        created_at: '2026-08-27T14:15:00.000Z',
        order_items: items,
        payments: [],
        refunds,
      } as unknown as Order).refunds;

    // Reembolso 1: productos ($113.000) + $5.000 propina; Reembolso 2: solo propina ($6.300).
    const twoSteps = tipOrder([line(1, 113000, null)], [
      { state: 'completed', amount: 118000, subtotal_refund: 113000, tax_refund: 0, shipping_refund: 0, refund_items: [{ refund_amount: 113000 }] },
      { state: 'completed', amount: 6300, subtotal_refund: 0, tax_refund: 0, shipping_refund: 0, refund_items: [] },
    ]);
    expect(twoSteps).toEqual(jasmine.objectContaining({ refunded_total: 124300, net_total: 0 }));

    // Reembolso solo de propina sin productos reembolsados aún; el reembolso directo ($50.000) no se cuenta.
    const tipOnlyWithDirect = tipOrder([], [
      { state: 'completed', amount: 5000, subtotal_refund: 0, tax_refund: 0, shipping_refund: 0, refund_items: [] },
      { state: 'completed', amount: 50000, subtotal_refund: 0, tax_refund: 0, shipping_refund: 0, refund_items: [] },
    ]);
    expect(tipOnlyWithDirect).toEqual(jasmine.objectContaining({ refunded_total: 5000, net_total: 119300 }));
  });
});
