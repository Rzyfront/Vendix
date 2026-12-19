import { Prisma } from '@prisma/client';
import { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import { RefundTicketService } from './refund-ticket.service';

const d = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);

describe('RefundTicketService — tiquete de reembolso (QUI-1300)', () => {
  const prisma = {
    orders: { findFirst: jest.fn() },
    accounts_receivable: { findMany: jest.fn() },
    store_settings: { findFirst: jest.fn() },
    store_print_format_configs: { findFirst: jest.fn() },
  };
  const service = new RefundTicketService(prisma as unknown as StorePrismaService);

  beforeEach(() => {
    jest.resetAllMocks();
    prisma.accounts_receivable.findMany.mockResolvedValue([]);
    prisma.store_settings.findFirst.mockResolvedValue(null);
    prisma.store_print_format_configs.findFirst.mockResolvedValue(null);
  });

  const makeOrder = (over: Record<string, unknown> = {}) => ({
    id: 9001,
    store_id: 10,
    order_number: 'ORD-2026-0100',
    state: 'finished',
    subtotal_amount: d(113000),
    tax_amount: d(0),
    shipping_cost: d(0),
    tip_amount: d(11300),
    grand_total: d(124300),
    currency: 'COP',
    created_at: new Date('2026-12-18T14:00:00.000Z'),
    stores: {
      id: 10,
      name: 'Café del Parque',
      legal_name: 'Café del Parque S.A.S.',
      phone: '3001234567',
      addresses: [{ address_line1: 'Calle 10 # 5-20', address_line2: null, city: 'Bogotá' }],
      organizations: { tax_id: '900111222-3', legal_name: 'Café del Parque S.A.S.' },
    },
    order_items: [{ id: 1, quantity: 2 }],
    payments: [
      {
        id: 501,
        amount: d(124300),
        withheld_amount: d(0),
        store_payment_method: {
          display_name: 'Efectivo',
          system_payment_method: { display_name: 'Efectivo', type: 'cash' },
        },
      },
    ],
    refunds: [],
    ...over,
  });

  const makeRefund = (over: Record<string, unknown> = {}) => ({
    id: 701,
    order_id: 9001,
    payment_id: 501,
    state: 'completed',
    amount: d(61500),
    subtotal_refund: d(56500),
    tax_refund: d(0),
    shipping_refund: d(0),
    withholding_reversed: d(0),
    refund_method: 'cash',
    reason: 'Producto equivocado',
    created_at: new Date('2026-12-18T15:00:00.000Z'),
    requested_at: new Date('2026-12-18T15:00:00.000Z'),
    processed_at: new Date('2026-12-18T15:00:00.000Z'),
    users: { first_name: 'Laura', last_name: 'Méndez', email: 'laura@test.co' },
    resolvedByUser: null,
    refund_items: [
      {
        id: 11,
        order_item_id: 1,
        quantity: 1,
        refund_amount: d(56500),
        order_items: { product_name: 'Almuerzo Ejecutivo', variant_sku: 'ALM-1', cancelled_at: null },
      },
    ],
    ...over,
  });

  it('reembolso parcial con $5.000 de propina muestra desglose, aviso parcial de propina y lo que queda pagado', async () => {
    prisma.orders.findFirst.mockResolvedValue(makeOrder({ refunds: [makeRefund()] }));

    const result = await service.renderRefundTicket(9001, 701);

    expect(result.data.is_full_refund).toBe(false);
    expect(result.data.title).toBe('Reembolso parcial');
    expect(result.data.subtotal_refund).toBe(56500);
    expect(result.data.tip_refund).toBe(5000);
    expect(result.data.total_refund).toBe(61500);
    expect(result.data.paid_amount).toBe(124300);
    expect(result.data.prior_refunded).toBe(0);
    expect(result.data.remaining_paid).toBe(62800);
    expect(result.data.partial_tip_notice).toBe('Propina devuelta: $5.000 de $11.300');

    expect(result.html).toContain('Reembolso parcial');
    expect(result.html).toContain('#ORD-2026-0100');
    expect(result.html).toContain('Laura Méndez');
    expect(result.html).toContain('Almuerzo Ejecutivo');
    expect(result.html).toContain('Productos');
    expect(result.html).toContain('Propina');
    expect(result.html).not.toContain('>Impuestos<');
    expect(result.html).not.toContain('>Envío<');
    expect(result.html).toContain('Total devuelto');
    expect(result.html).toContain('$61.500');
    expect(result.html).toContain('Medio de entrega: Efectivo');
    expect(result.html).toContain('Propina devuelta: $5.000 de $11.300');
    expect(result.html).toContain('Lo pagado');
    expect(result.html).toContain('$124.300');
    expect(result.html).toContain('Ya devuelto antes');
    expect(result.html).toContain('Devuelto ahora');
    expect(result.html).toContain('Queda pagado');
    expect(result.html).toContain('$62.800');
  });

  it('reembolso total con propina completa: total devuelto = lo pagado y sin aviso de propina parcial', async () => {
    prisma.orders.findFirst.mockResolvedValue(
      makeOrder({
        state: 'refunded',
        refunds: [
          makeRefund({
            id: 702,
            amount: d(124300),
            subtotal_refund: d(113000),
            refund_items: [
              {
                id: 12,
                order_item_id: 1,
                quantity: 2,
                refund_amount: d(113000),
                order_items: { product_name: 'Almuerzo Ejecutivo', variant_sku: 'ALM-1', cancelled_at: null },
              },
            ],
          }),
        ],
      }),
    );

    const result = await service.renderRefundTicket(9001, 702);

    expect(result.data.is_full_refund).toBe(true);
    expect(result.data.title).toBe('Reembolso total');
    expect(result.data.total_refund).toBe(result.data.paid_amount);
    expect(result.data.total_refund).toBe(124300);
    expect(result.data.tip_refund).toBe(11300);
    expect(result.data.partial_tip_notice).toBeNull();

    expect(result.html).toContain('Reembolso total');
    expect(result.html).toContain('$124.300');
    expect(result.html).not.toContain('Propina devuelta:');
    expect(result.html).not.toContain('RESUMEN DE LA ORDEN');
  });

  it('dos reembolsos de la misma orden: cada tiquete muestra su propio snapshot cronológico sin mezclarse', async () => {
    const first = makeRefund({
      id: 701,
      amount: d(61500),
      subtotal_refund: d(56500),
      created_at: new Date('2026-12-18T15:00:00.000Z'),
      processed_at: new Date('2026-12-18T15:00:00.000Z'),
    });
    const second = makeRefund({
      id: 702,
      amount: d(62800),
      subtotal_refund: d(56500),
      created_at: new Date('2026-12-18T15:10:00.000Z'),
      processed_at: new Date('2026-12-18T15:10:00.000Z'),
      refund_method: 'bank_transfer',
    });
    prisma.orders.findFirst.mockResolvedValue(makeOrder({ refunds: [first, second] }));

    const t1 = await service.renderRefundTicket(9001, 701);
    expect(t1.data.prior_refunded).toBe(0);
    expect(t1.data.total_refund).toBe(61500);
    expect(t1.data.tip_refund).toBe(5000);
    expect(t1.data.remaining_paid).toBe(62800);
    expect(t1.data.partial_tip_notice).toBe('Propina devuelta: $5.000 de $11.300');

    const t2 = await service.renderRefundTicket(9001, 702);
    expect(t2.data.prior_refunded).toBe(61500);
    expect(t2.data.total_refund).toBe(62800);
    expect(t2.data.tip_refund).toBe(6300);
    expect(t2.data.remaining_paid).toBe(0);
    expect(t2.data.refund_method_label).toBe('Transferencia bancaria');
    expect(t2.data.partial_tip_notice).toBe('Propina devuelta: $6.300 de $11.300');
    expect(t2.data.total_refund + t1.data.total_refund).toBe(124300);
  });

  it('si el primer reembolso ya devolvió toda la propina, el segundo no muestra aviso engañoso de "$0 de $11.300"', async () => {
    const first = makeRefund({
      id: 701,
      amount: d(67800), // 56.500 producto + 11.300 propina completa
      subtotal_refund: d(56500),
      created_at: new Date('2026-12-18T15:00:00.000Z'),
      processed_at: new Date('2026-12-18T15:00:00.000Z'),
    });
    const second = makeRefund({
      id: 702,
      amount: d(56500), // 56.500 producto + 0 propina
      subtotal_refund: d(56500),
      created_at: new Date('2026-12-18T15:10:00.000Z'),
      processed_at: new Date('2026-12-18T15:10:00.000Z'),
    });
    prisma.orders.findFirst.mockResolvedValue(makeOrder({ refunds: [first, second] }));

    const t1 = await service.renderRefundTicket(9001, 701);
    expect(t1.data.tip_refund).toBe(11300);
    expect(t1.data.partial_tip_notice).toBeNull();

    const t2 = await service.renderRefundTicket(9001, 702);
    expect(t2.data.prior_refunded).toBe(67800);
    expect(t2.data.total_refund).toBe(56500);
    expect(t2.data.tip_refund).toBe(0);
    expect(t2.data.remaining_paid).toBe(0);
    expect(t2.data.partial_tip_notice).toBeNull();
    expect(t2.html).not.toContain('Propina devuelta:');
  });

  it('orden sin propina: no pinta fila de propina ni aviso de propina parcial', async () => {
    prisma.orders.findFirst.mockResolvedValue(
      makeOrder({
        tip_amount: d(0),
        grand_total: d(113000),
        payments: [{ id: 501, amount: d(113000), withheld_amount: d(0), store_payment_method: { display_name: 'Efectivo' } }],
        refunds: [makeRefund({ amount: d(56500), subtotal_refund: d(56500) })],
      }),
    );

    const result = await service.renderRefundTicket(9001, 701);
    expect(result.data.tip_refund).toBe(0);
    expect(result.data.partial_tip_notice).toBeNull();
    expect(result.html).not.toContain('Propina');
  });

  it('muestra productos, impuestos, envío y propina separados y suman exacto', async () => {
    prisma.orders.findFirst.mockResolvedValue(
      makeOrder({
        subtotal_amount: d(100000),
        tax_amount: d(19000),
        shipping_cost: d(8000),
        tip_amount: d(10000),
        grand_total: d(137000),
        payments: [{ id: 501, amount: d(137000), withheld_amount: d(0), store_payment_method: { display_name: 'Tarjeta' } }],
        refunds: [
          makeRefund({
            amount: d(137000),
            subtotal_refund: d(100000),
            tax_refund: d(19000),
            shipping_refund: d(8000),
            refund_method: 'original_payment',
            refund_items: [
              {
                id: 1,
                order_item_id: 1,
                quantity: 2,
                refund_amount: d(119000),
                order_items: { product_name: 'Combo Familiar', cancelled_at: null },
              },
            ],
          }),
        ],
      }),
    );

    const result = await service.renderRefundTicket(9001, 701);
    const sum =
      result.data.subtotal_refund +
      result.data.tax_refund +
      result.data.shipping_refund +
      result.data.tip_refund;
    expect(sum).toBe(result.data.total_refund);
    expect(result.data.refund_method_label).toBe('Tarjeta');
    expect(result.html).toContain('Productos');
    expect(result.html).toContain('Impuestos');
    expect(result.html).toContain('Envío');
    expect(result.html).toContain('Propina');
  });

  it('crédito con abono CxC y pago dividido: respeta lo realmente pagado', async () => {
    prisma.orders.findFirst.mockResolvedValue(
      makeOrder({
        payments: [
          { id: 501, amount: d(60000), withheld_amount: d(0), store_payment_method: { display_name: 'Efectivo' } },
          { id: 502, amount: d(20000), withheld_amount: d(0), store_payment_method: { display_name: 'Tarjeta' } },
        ],
        refunds: [makeRefund({ amount: d(61500), subtotal_refund: d(56500), refund_method: 'original_payment' })],
      }),
    );
    prisma.accounts_receivable.findMany.mockResolvedValue([
      { ar_payments: [{ payment_id: null, amount: d(20000) }] },
    ]);

    const result = await service.renderRefundTicket(9001, 701);
    // 60.000 + 20.000 + 20.000 (abono CxC) = 100.000 pagado; devuelto 61.500 -> queda 38.500
    expect(result.data.paid_amount).toBe(100000);
    expect(result.data.remaining_paid).toBe(38500);
    expect(result.data.refund_method_label).toBe('Pago dividido (medio original)');
  });

  it.each([
    ['thermal_58', 58, 48],
    ['thermal_80', 80, 72],
  ] as const)(
    'geometría %s: respeta ancho imprimible (%smm → contenido <= %smm) sin cortes ni overflow:hidden',
    async (format, paperMm, maxPrintableMm) => {
      prisma.orders.findFirst.mockResolvedValue(
        makeOrder({
          refunds: [
            makeRefund({
              refund_items: [
                {
                  id: 11,
                  order_item_id: 1,
                  quantity: 1,
                  refund_amount: d(56500),
                  order_items: {
                    product_name: 'SuperProductoConNombreInquebrantableMuyLargoParaRollo58mmSinEspacios',
                    cancelled_at: null,
                  },
                },
              ],
            }),
          ],
        }),
      );

      const result = await service.renderRefundTicket(9001, 701, format);

      expect(result.paper_format).toBe(format);
      expect(result.geometry.paper_width_mm).toBe(paperMm);
      expect(result.geometry.content_width_mm).toBeLessThanOrEqual(maxPrintableMm);
      expect(result.html).toContain(`size: ${paperMm}mm auto`);
      expect(result.html).toContain(`width: ${result.geometry.content_width_mm}mm`);
      expect(result.html).toContain('overflow-wrap: anywhere');
      expect(result.html).toContain('table-layout: fixed');
      expect(result.html).not.toContain('overflow: hidden');
      expect(result.html).toContain('SuperProductoConNombreInquebrantableMuyLargoParaRollo58mmSinEspacios');
    },
  );
});
