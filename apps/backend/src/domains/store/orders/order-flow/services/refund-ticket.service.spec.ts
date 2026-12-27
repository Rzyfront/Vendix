import { Prisma } from '@prisma/client';
import { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import { RefundTicketService } from './refund-ticket.service';

const d = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);

type DmmfField = { name: string; kind: string; type: string };
const dmmfModels = new Map<string, Map<string, DmmfField>>(
  (Prisma.dmmf.datamodel.models as unknown as Array<{ name: string; fields: DmmfField[] }>).map(
    (m) => [m.name, new Map(m.fields.map((f) => [f.name, f]))],
  ),
);

/**
 * El cliente con scope es `any`: ni tsc ni un mock manual ven un campo
 * inexistente. Esto recorre `select`/`include` contra el DMMF real, que es lo
 * que Prisma valida en tiempo de ejecución antes de consultar.
 */
function unknownPrismaFields(model: string, args: unknown, path = model): string[] {
  const fields = dmmfModels.get(model);
  if (!fields) return [`${path} (modelo desconocido)`];
  const errors: string[] = [];
  const shape = (args ?? {}) as Record<string, unknown>;
  for (const key of ['select', 'include'] as const) {
    const projection = shape[key] as Record<string, unknown> | undefined;
    if (!projection) continue;
    for (const [name, value] of Object.entries(projection)) {
      if (name === '_count') continue;
      const field = fields.get(name);
      if (!field) {
        errors.push(`${path}.${key}.${name}`);
        continue;
      }
      if (field.kind === 'object' && value && typeof value === 'object') {
        errors.push(...unknownPrismaFields(field.type, value, `${path}.${name}`));
      }
    }
  }
  return errors;
}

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
      addresses: [
        {
          address_line1: 'Calle 10 # 5-20',
          address_line2: null,
          city: 'Bogotá',
          phone_number: '3001234567',
        },
      ],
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

  it('cada select/include que el servicio envía a Prisma existe en el esquema (sin 500 en tiempo de ejecución)', async () => {
    prisma.orders.findFirst.mockResolvedValue(makeOrder({ refunds: [makeRefund()] }));

    await service.renderRefundTicket(9001, 701);

    const mocks: Array<[string, jest.Mock]> = [
      ['orders', prisma.orders.findFirst],
      ['accounts_receivable', prisma.accounts_receivable.findMany],
      ['store_print_format_configs', prisma.store_print_format_configs.findFirst],
      ['store_settings', prisma.store_settings.findFirst],
    ];
    for (const [model, mock] of mocks) {
      expect(mock).toHaveBeenCalled();
      const unknown = mock.mock.calls.flatMap(([args]) => unknownPrismaFields(model, args));
      expect(unknown).toEqual([]);
    }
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
    expect(result.data.store_phone).toBe('3001234567');
    expect(result.html).toContain('Tel: 3001234567');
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
    // Con este reembolso la propina de la orden quedó completa ($5.000 + $6.300):
    // el segundo tiquete no debe sugerir que faltan $5.000.
    expect(t2.data.partial_tip_notice).toBeNull();
    expect(t2.html).not.toContain('Propina devuelta:');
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

  it('el sobrante «Por conciliar» de un abono en línea no cuenta como pagado de la venta (QUI-1287)', async () => {
    prisma.orders.findFirst.mockResolvedValue(
      makeOrder({
        tip_amount: d(0),
        grand_total: d(100000),
        payments: [
          { id: 501, amount: d(50000), withheld_amount: d(0), store_payment_method: { display_name: 'Efectivo' } },
          {
            id: 502,
            amount: d(80000),
            withheld_amount: d(0),
            gateway_response: { reconciliation_required: true, applied_amount: 50000 },
            store_payment_method: { display_name: 'Wompi' },
          },
        ],
        refunds: [
          makeRefund({
            amount: d(100000),
            subtotal_refund: d(100000),
            refund_items: [
              {
                id: 11,
                order_item_id: 1,
                quantity: 2,
                refund_amount: d(100000),
                order_items: { product_name: 'Almuerzo Ejecutivo', variant_sku: 'ALM-1', cancelled_at: null },
              },
            ],
          }),
        ],
      }),
    );
    prisma.accounts_receivable.findMany.mockResolvedValue([
      { ar_payments: [{ payment_id: 501, amount: d(50000) }, { payment_id: 502, amount: d(50000) }] },
    ]);

    const result = await service.renderRefundTicket(9001, 701);

    const [args] = prisma.orders.findFirst.mock.calls[0];
    expect(args.include.payments.select.gateway_response).toBe(true);
    expect(result.data.paid_amount).toBe(100000);
    expect(result.data.remaining_paid).toBe(0);
    expect(result.data.title).toBe('Reembolso total');
  });

  it('dos reembolsos que aún dejan propina pendiente: el segundo sí avisa la propina devuelta', async () => {
    const first = makeRefund({ id: 701, amount: d(61500), subtotal_refund: d(56500) });
    const second = makeRefund({
      id: 702,
      amount: d(59500), // 56.500 producto + 3.000 propina → quedan 3.300 por devolver
      subtotal_refund: d(56500),
      created_at: new Date('2026-12-18T15:10:00.000Z'),
      processed_at: new Date('2026-12-18T15:10:00.000Z'),
    });
    prisma.orders.findFirst.mockResolvedValue(makeOrder({ refunds: [first, second] }));

    const t2 = await service.renderRefundTicket(9001, 702);
    expect(t2.data.tip_refund).toBe(3000);
    // m3 — con propina devuelta antes, el aviso dice también el acumulado.
    expect(t2.data.partial_tip_notice).toBe(
      'Propina devuelta: $3.000 en este reembolso; $8.000 de $11.300 en total',
    );
    expect(t2.html).toContain('$8.000 de $11.300 en total');
  });

  it('reembolso solo de propina (sin productos) imprime la propina que faltaba y deja la orden sin saldo', async () => {
    const allItems = makeRefund({
      id: 701,
      amount: d(118000), // los 2 productos + $5.000 de propina
      subtotal_refund: d(113000),
      refund_items: [
        {
          id: 11,
          order_item_id: 1,
          quantity: 2,
          refund_amount: d(113000),
          order_items: { product_name: 'Almuerzo Ejecutivo', variant_sku: 'ALM-1', cancelled_at: null },
        },
      ],
    });
    const tipOnly = makeRefund({
      id: 702,
      amount: d(6300),
      subtotal_refund: d(0),
      refund_items: [],
      created_at: new Date('2026-12-18T15:10:00.000Z'),
      processed_at: new Date('2026-12-18T15:10:00.000Z'),
    });
    prisma.orders.findFirst.mockResolvedValue(makeOrder({ refunds: [allItems, tipOnly] }));

    const t2 = await service.renderRefundTicket(9001, 702);
    expect(t2.data.items).toEqual([]);
    expect(t2.data.tip_refund).toBe(6300);
    expect(t2.data.total_refund).toBe(6300);
    expect(t2.data.prior_refunded).toBe(118000);
    expect(t2.data.remaining_paid).toBe(0);
    expect(t2.data.partial_tip_notice).toBeNull();
  });

  it('sin nombre del empleado no imprime su correo en el tiquete (m4)', async () => {
    prisma.orders.findFirst.mockResolvedValue(
      makeOrder({
        refunds: [
          makeRefund({
            users: { first_name: null, last_name: '  ', email: 'cajero@tienda.co' },
          }),
        ],
      }),
    );

    const result = await service.renderRefundTicket(9001, 701);
    expect(result.data.processed_by).toBeNull();
    expect(result.html).not.toContain('cajero@tienda.co');
    expect(result.html).not.toContain('Realizado por');
    const query = prisma.orders.findFirst.mock.calls[0][0];
    expect(query.include.refunds.include.users.select).not.toHaveProperty('email');
  });

  it.each(['failed', 'cancelled', 'requested'])(
    'un reembolso en estado %s no tiene tiquete: responde REF_VALIDATE_001',
    async (state) => {
      prisma.orders.findFirst.mockResolvedValue(
        makeOrder({ refunds: [makeRefund({ state })] }),
      );

      await expect(service.renderRefundTicket(9001, 701)).rejects.toMatchObject({
        errorCode: 'REF_VALIDATE_001',
      });
    },
  );

  it('sin formato en la URL usa el papel de 58 mm guardado en el Hub de impresión', async () => {
    prisma.orders.findFirst.mockResolvedValue(makeOrder({ refunds: [makeRefund()] }));
    prisma.store_print_format_configs.findFirst.mockResolvedValue({
      overrides: { paper: { format: 'thermal_58', copies: 2 } },
      template: { definition: { paper: { format: 'thermal_80', width_mm: 80 } } },
    });

    const result = await service.renderRefundTicket(9001, 701);

    expect(prisma.store_print_format_configs.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        select: { overrides: true, template: { select: { definition: true } } },
      }),
    );
    expect(result.paper_format).toBe('thermal_58');
    expect(result.geometry.paper_width_mm).toBe(58);
    expect(result.geometry.content_width_mm).toBeLessThanOrEqual(48);
    expect(result.copies).toBe(2);
    expect(result.html).toContain('size: 58mm auto');
  });

  it('sin override del Hub toma el papel de la plantilla asignada', async () => {
    prisma.orders.findFirst.mockResolvedValue(makeOrder({ refunds: [makeRefund()] }));
    prisma.store_print_format_configs.findFirst.mockResolvedValue({
      overrides: null,
      template: { definition: { paper: { format: 'thermal_58', width_mm: 58 } } },
    });

    const result = await service.renderRefundTicket(9001, 701);

    expect(result.paper_format).toBe('thermal_58');
    expect(result.geometry.paper_width_mm).toBe(58);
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

  it('un reembolso directo del pago en una orden sin propina no imprime «Propina»: sale como «Sin desglose» y suma exacto (MINOR-1)', async () => {
    prisma.orders.findFirst.mockResolvedValue(
      makeOrder({
        tip_amount: d(0),
        grand_total: d(113000),
        payments: [{ id: 501, amount: d(113000), withheld_amount: d(0), store_payment_method: { display_name: 'Tarjeta' } }],
        refunds: [
          makeRefund({
            amount: d(60000),
            subtotal_refund: d(0),
            tax_refund: d(0),
            shipping_refund: d(0),
            refund_method: 'original_payment',
            refund_items: [],
          }),
        ],
      }),
    );

    const result = await service.renderRefundTicket(9001, 701);

    expect(result.data.tip_refund).toBe(0);
    expect(result.data.unitemized_refund).toBe(60000);
    expect(result.data.partial_tip_notice).toBeNull();
    expect(result.html).not.toContain('Propina');
    expect(result.html).toContain('>Sin desglose<');
    const sum =
      result.data.subtotal_refund +
      result.data.tax_refund +
      result.data.shipping_refund +
      result.data.tip_refund +
      result.data.unitemized_refund;
    expect(sum).toBe(result.data.total_refund);
  });

  it('la propina de la fila nunca pasa de la que la orden cobró, contando los reembolsos anteriores (MINOR-1)', async () => {
    const first = makeRefund({
      id: 701,
      amount: d(64300),
      subtotal_refund: d(56500),
      created_at: new Date('2026-12-18T15:00:00.000Z'),
    });
    // Fila sin desglose (columnas en 0) por más de lo que queda de propina.
    const second = makeRefund({
      id: 702,
      amount: d(9000),
      subtotal_refund: d(0),
      tax_refund: d(0),
      shipping_refund: d(0),
      refund_items: [],
      created_at: new Date('2026-12-18T16:00:00.000Z'),
    });
    prisma.orders.findFirst.mockResolvedValue(makeOrder({ refunds: [first, second] }));

    const t1 = await service.renderRefundTicket(9001, 701);
    const t2 = await service.renderRefundTicket(9001, 702);

    expect(t1.data.tip_refund).toBe(7800);
    expect(t2.data.tip_refund).toBe(3500);
    expect(t2.data.unitemized_refund).toBe(5500);
    expect(t1.data.tip_refund + t2.data.tip_refund).toBe(11300);
    expect(t2.data.partial_tip_notice).toBeNull();
  });

  it('rotula el valor de los productos como «Productos (sin impuestos)» (MINOR-5)', async () => {
    prisma.orders.findFirst.mockResolvedValue(makeOrder({ refunds: [makeRefund()] }));

    const result = await service.renderRefundTicket(9001, 701);

    expect(result.html).toContain('>Productos (sin impuestos)<');
  });

  describe('montos largos: ningún valor se corta (MAJOR-1)', () => {
    // Monoespaciada: cada carácter mide ≈ 0,6 em; 1 px CSS = 25,4/96 mm.
    const PX_MM = 25.4 / 96;
    const charMm = (fontPx: number) => fontPx * 0.6 * PX_MM;
    const cssNumber = (html: string, re: RegExp) => {
      const match = html.match(re);
      if (!match) throw new Error(`regla CSS no encontrada: ${re}`);
      return Number(match[1]);
    };
    /** Caracteres que caben en una línea de la columna. */
    const budget = (contentMm: number, pct: number, fontPx: number, padPx = 0) =>
      Math.floor((contentMm * (pct / 100) - padPx * PX_MM) / charMm(fontPx));
    const longName = 'SuperProductoConNombreInquebrantableMuyLargoParaRollo58mmSinEspacios';

    it.each(['thermal_58', 'thermal_80'] as const)(
      '%s: «$24.999,99», «$1.234.567,89» y el total caben en su columna; el nombre largo parte línea',
      async (format) => {
        prisma.orders.findFirst.mockResolvedValue(
          makeOrder({
            grand_total: d(2500000),
            order_items: [
              { id: 1, quantity: 1 },
              { id: 2, quantity: 1 },
            ],
            payments: [{ id: 501, amount: d(2500000), withheld_amount: d(0), store_payment_method: { display_name: 'Efectivo' } }],
            refunds: [
              makeRefund({
                amount: d(1270867.88),
                subtotal_refund: d(1058460.41),
                tax_refund: d(201107.47),
                shipping_refund: d(0),
                refund_items: [
                  { id: 11, order_item_id: 1, quantity: 1, refund_amount: d(24999.99), order_items: { product_name: longName, cancelled_at: null } },
                  { id: 12, order_item_id: 2, quantity: 1, refund_amount: d(1234567.89), order_items: { product_name: 'Combo', cancelled_at: null } },
                ],
              }),
            ],
          }),
        );

        const { html, geometry } = await service.renderRefundTicket(9001, 701, format);
        const content = geometry.content_width_mm;
        const baseFont = cssNumber(html, /\.vx-print-root \{[^}]*?font-size: ([\d.]+)px/);
        const totalFont = cssNumber(html, /\.total-row td \{[^}]*?font-size: ([\d.]+)px/);
        const pct = (rule: string) => cssNumber(html, new RegExp(`\\.${rule} \\{ width: ([\\d.]+)%`));
        const qtyBudget = budget(content, pct('items \\.qty'), baseFont, 4);
        const prodBudget = budget(content, pct('items \\.prod'), baseFont, 4);
        const itemAmtBudget = budget(content, pct('items \\.amt'), baseFont);
        const totalsAmtBudget = budget(content, pct('totals \\.amt'), baseFont);
        const totalRowAmtBudget = budget(content, pct('totals \\.amt'), totalFont);
        const totalRowLblBudget = budget(content, pct('totals \\.lbl'), totalFont, 4);

        // Si algo no cabe, parte línea: nunca se desborda fuera del papel.
        expect(html).not.toContain('nowrap');
        expect(html).not.toContain('overflow: hidden');

        const itemsTable = html.match(/<table class="items">([\s\S]*?)<\/table>/)![1];
        const itemAmounts = [...itemsTable.matchAll(/<td class="amt">([^<]*)<\/td>/g)].map((m) => m[1]);
        expect(itemAmounts).toEqual(['$24.999,99', '$1.234.567,89']);
        for (const amount of itemAmounts) {
          expect(amount.length).toBeLessThanOrEqual(itemAmtBudget);
        }
        expect('12,5x'.length).toBeLessThanOrEqual(qtyBudget);
        const headFont = cssNumber(html, /\n  th \{ font-size: ([\d.]+)px/);
        expect('Cant.'.length).toBeLessThanOrEqual(budget(content, pct('items \\.qty'), headFont, 4));
        // El nombre largo no cabe en una línea: se reparte en varias, completo.
        expect(prodBudget).toBeGreaterThanOrEqual(10);
        expect(longName.length).toBeGreaterThan(prodBudget);
        expect(itemsTable).toContain(longName);

        const rows = [...html.matchAll(/<table class="totals">([\s\S]*?)<\/table>/g)].flatMap((t) =>
          [...t[1].matchAll(/<tr(?: class="([^"]*)")?>([\s\S]*?)<\/tr>/g)].map((r) => ({
            cls: r[1] ?? '',
            amount: r[2].match(/<td class="amt">([^<]*)<\/td>/)![1],
          })),
        );
        expect(rows.map((r) => r.amount)).toEqual(
          expect.arrayContaining(['$1.270.867,88', '$2.500.000', '$1.229.132,12']),
        );
        for (const row of rows) {
          const limit = row.cls.includes('total-row') ? totalRowAmtBudget : totalsAmtBudget;
          expect(row.amount.length).toBeLessThanOrEqual(limit);
        }
        expect('Total devuelto'.length).toBeLessThanOrEqual(totalRowLblBudget);
      },
    );
  });

  describe('aviso de orden reembolsada por completo en reembolsos sucesivos (MINOR-3)', () => {
    it('el segundo reembolso que cierra la orden conserva el título «Reembolso parcial» y agrega la nota de cierre', async () => {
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
      });
      prisma.orders.findFirst.mockResolvedValue(makeOrder({ refunds: [first, second] }));

      const t1 = await service.renderRefundTicket(9001, 701);
      expect(t1.data.completes_order).toBe(false);
      expect(t1.html).not.toContain('Con este reembolso la orden queda reembolsada por completo');

      const t2 = await service.renderRefundTicket(9001, 702);
      expect(t2.data.title).toBe('Reembolso parcial');
      expect(t2.data.remaining_paid).toBe(0);
      expect(t2.data.completes_order).toBe(true);
      expect(t2.html).toContain('Con este reembolso la orden queda reembolsada por completo.');
    });

    it('un reembolso a crédito que agota lo abonado pero deja propina sin devolver NO afirma que la orden quedó reembolsada', async () => {
      const first = makeRefund({
        id: 701,
        amount: d(56500),
        subtotal_refund: d(56500),
        created_at: new Date('2026-12-18T15:00:00.000Z'),
      });
      const second = makeRefund({
        id: 702,
        amount: d(56500),
        subtotal_refund: d(56500),
        created_at: new Date('2026-12-18T15:10:00.000Z'),
      });
      prisma.orders.findFirst.mockResolvedValue(
        makeOrder({
          payments: [{ id: 501, amount: d(113000), withheld_amount: d(0), store_payment_method: { display_name: 'Efectivo' } }],
          refunds: [first, second],
        }),
      );

      const t2 = await service.renderRefundTicket(9001, 702);
      expect(t2.data.remaining_paid).toBe(0);
      expect(t2.data.completes_order).toBe(false);
      expect(t2.html).not.toContain('Con este reembolso la orden queda reembolsada por completo');
    });
  });
});
