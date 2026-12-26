import { PaymentGatewayService } from './services/payment-gateway.service';
import { PaymentsService } from './payments.service';

jest.mock('../../../email/email.service', () => ({
  EmailService: class EmailService {},
}));

const tax = {
  tax_rate_id: 5,
  tax_name: 'INC 8%',
  tax_rate: 0.08,
  tax_amount: 8000,
  tax_type: 'inc',
};

describe('cobro de mostrador con impuesto por línea', () => {
  const createOrder = async (extra: Record<string, unknown>) => {
    const create = jest.fn(async (_args: any) => ({ id: 1 }));
    const gateway = Object.assign(Object.create(PaymentGatewayService.prototype), {
      prisma: { orders: { create } },
      generateOrderNumber: async () => 'P-1',
    });
    await gateway.createOrderFromPaymentData({
      amount: 108000,
      items: [{ productName: 'Plan', quantity: 1, unitPrice: 100000, totalPrice: 100000, ...extra }],
      ...(extra.taxAmountItem ? { lineTaxes: [{ final_unit_price: 108000, order_item_taxes: [tax] }] } : {}),
    });
    return create.mock.calls[0][0].data;
  };

  it('la orden guarda base, impuesto, total y la fila que lee la factura', async () => {
    const data = await createOrder({ taxRate: 0.08, taxAmountItem: 8000 });
    expect(data).toMatchObject({ subtotal_amount: 100000, tax_amount: 8000, grand_total: 108000 });
    expect(data.order_items.create[0]).toMatchObject({
      tax_amount_item: 8000,
      final_unit_price: 108000,
      order_item_taxes: { create: [tax] },
    });
  });

  it('sin impuesto la orden queda como siempre', async () => {
    const [line] = (await createOrder({})).order_items.create;
    expect(line).not.toHaveProperty('order_item_taxes');
    expect(line).not.toHaveProperty('final_unit_price');
  });

  const announce = async (state: string) => {
    const emit = jest.fn();
    const payment = {
      id: 50,
      state,
      amount: 108000,
      currency: 'COP',
      store_payment_method: { system_payment_method: { display_name: 'Efectivo' } },
      orders: {
        id: 60,
        store_id: 1,
        order_number: 'P-1',
        customer_id: 10,
        subtotal_amount: 100000,
        tax_amount: 8000,
        grand_total: 108000,
        stores: { organization_id: 2 },
        order_items: [{ total_price: 100000, quantity: 1, tax_amount_item: 8000, order_item_taxes: [tax] }],
      },
    };
    const service = Object.assign(Object.create(PaymentsService.prototype), {
      prisma: { withoutScope: () => ({ payments: { findUnique: async () => payment } }) },
      eventEmitter: { emit },
      logger: { error: jest.fn() },
    });
    await service.announceCounterPayment(50, 2);
    return emit;
  };

  it('avisa el pago al libro con el impuesto por su tipo, y cuadra', async () => {
    const emit = await announce('succeeded');
    const [event, payload] = emit.mock.calls[0];
    expect(event).toBe('payment.received');
    expect(payload).toMatchObject({
      payment_id: 50,
      order_id: 60,
      store_id: 1,
      organization_id: 2,
      amount: 108000,
      subtotal_amount: 100000,
      tax_amount: 8000,
      user_id: 2,
      customer: { id: 10 },
    });
    expect(payload.tax_breakdown).toEqual([
      expect.objectContaining({ tax_type: 'inc', tax_amount: 8000 }),
    ]);
    expect(payload.subtotal_amount + payload.tax_amount).toBe(payload.amount);
  });

  it('un pago sin confirmar no se avisa', async () => {
    expect(await announce('pending')).not.toHaveBeenCalled();
  });

  it('QUI-1397: un pago igual al total no repite la propina de un abono devuelto como descuento', async () => {
    const emit = jest.fn();
    // Valía 139.600 con 10.000 de propina. Abonó 21.600 y todo volvió como descuento.
    const order = {
      id: 60, store_id: 1, order_number: 'P-1', customer_id: 10,
      subtotal_amount: 100000, discount_amount: 0, tax_amount: 8000, tip_amount: 10000, grand_total: 118000,
      shipping_cost: 0, shipping_tax_amount: 0,
      stores: { organization_id: 2 },
      order_items: [{ total_price: 100000, quantity: 1, tax_amount_item: 8000, order_item_taxes: [tax] }],
      refunds: [{
        id: 1, state: 'completed', payment_id: 40, amount: 21600, refund_items: [],
        subtotal_refund: 0, tax_refund: 0, shipping_refund: 0,
        order_effect: 'discount', order_discount_amount: 21600,
        gateway_response: { returned_charge: {
          payment_id: 40, left_debt: false, amount: 21600, subtotal: 20000, tax_amount: 1600,
          tax_breakdown: [{ tax_type: 'inc', tax_amount: 1600 }], shipping: 0, tip_amount: 0,
        } },
      }],
    };
    const payment = { id: 50, state: 'succeeded', amount: 118000, withheld_amount: 0, currency: 'COP', orders: order };
    const prior = { id: 40, state: 'refunded', amount: 21600, withheld_amount: 0, gateway_response: {} };
    const service = Object.assign(Object.create(PaymentsService.prototype), {
      prisma: { withoutScope: () => ({
        payments: { findUnique: async () => payment, findMany: async () => [prior] },
        orders: { findUnique: async () => order },
      }) },
      eventEmitter: { emit },
      logger: { error: jest.fn() },
    });
    await service.announceCounterPayment(50, 2);
    const payload = emit.mock.calls[0][1];
    expect(payload.tip_amount).toBe(8452.72);
    expect(payload.subtotal_amount - payload.discount_amount + payload.tax_amount + payload.tip_amount).toBeCloseTo(118000, 2);
  });
});
