import { Prisma } from '@prisma/client';
import { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import { buildOrder, buildOrderItem } from 'src/testing/money-fixtures';
import {
  RefundCalculationService,
  RefundItemRequest,
} from './refund-calculation.service';

describe('RefundCalculationService — per-line quantity integrity', () => {
  const prisma = {
    orders: { findFirst: jest.fn() },
    accounts_receivable: { findMany: jest.fn() },
  };
  const service = new RefundCalculationService(
    prisma as unknown as StorePrismaService,
  );

  function sourceOrder() {
    return buildOrder({
      state: 'finished',
      subtotal_amount: new Prisma.Decimal(1010),
      grand_total: new Prisma.Decimal(1010),
      tax_amount: new Prisma.Decimal(0),
      total_paid: new Prisma.Decimal(1010),
      remaining_balance: new Prisma.Decimal(0),
      // B19: el techo de reembolso es lo cobrado (Σ pagos), no solo grand_total.
      payments: [{ id: 1, amount: new Prisma.Decimal(1010) }],
      refunds: [],
      order_items: [
        buildOrderItem({
          id: 1,
          product_name: 'A',
          quantity: 1,
          unit_price: new Prisma.Decimal(10),
          total_price: new Prisma.Decimal(10),
          tax_rate: new Prisma.Decimal(0),
          tax_amount_item: new Prisma.Decimal(0),
        }),
        buildOrderItem({
          id: 2,
          product_name: 'B',
          quantity: 1,
          unit_price: new Prisma.Decimal(1000),
          total_price: new Prisma.Decimal(1000),
          tax_rate: new Prisma.Decimal(0),
          tax_amount_item: new Prisma.Decimal(0),
        }),
      ],
    });
  }

  function item(id: number, quantity = 1): RefundItemRequest {
    return { order_item_id: id, quantity, inventory_action: 'no_return' };
  }

  beforeEach(() => {
    jest.resetAllMocks();
    prisma.orders.findFirst.mockResolvedValue(sourceOrder());
    prisma.accounts_receivable.findMany.mockResolvedValue([]);
  });

  it('calculates a partial refund without marking the other product refunded', async () => {
    const result = await service.calculate({
      order_id: 9001,
      items: [item(1)],
      include_shipping: false,
    });
    expect(result).toMatchObject({
      total_refund: 10,
      subtotal_refund: 10,
      tax_refund: 0,
      is_full_refund: false,
      max_refundable: 1010,
      already_refunded: 0,
    });
  });

  it('QUI-1287: el sobrante por conciliar de un abono en línea no sube el tope del reembolso', async () => {
    prisma.orders.findFirst.mockResolvedValue({
      ...sourceOrder(),
      payments: [
        { id: 1, amount: new Prisma.Decimal(500) },
        {
          id: 2,
          amount: new Prisma.Decimal(300),
          gateway_response: { credit_payment_leg: true, reconciliation_required: true, applied_amount: 100 },
        },
      ],
    });
    const result = await service.calculate({ order_id: 9001, items: [item(1)], include_shipping: false });
    expect(result.max_refundable).toBe(600);
  });

  it('recognizes full coverage of both lines regardless of request order', async () => {
    const result = await service.calculate({
      order_id: 9001,
      items: [item(2), item(1)],
      include_shipping: false,
    });
    expect(result.total_refund).toBe(1010);
    expect(result.is_full_refund).toBe(true);
  });

  it('combines completed refunds and the current request on the same line identities', async () => {
    prisma.orders.findFirst.mockResolvedValue({
      ...sourceOrder(),
      refunds: [{ amount: new Prisma.Decimal(10), refund_items: [item(1)] }],
    });
    const result = await service.calculate({
      order_id: 9001,
      items: [item(2)],
      include_shipping: false,
    });
    expect(result).toMatchObject({
      total_refund: 1000,
      already_refunded: 10,
      max_refundable: 1000,
      is_full_refund: true,
    });
    expect(prisma.orders.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          refunds: {
            where: { state: 'completed' },
            include: { refund_items: true },
          },
        }),
      }),
    );
  });

  it.each([
    ['identical rows', item(1)],
    [
      'different return action and location',
      {
        ...item(1),
        inventory_action: 'restock' as const,
        location_id: 99,
      },
    ],
  ])(
    'rejects duplicate order_item_id with %s even though the amount fits',
    async (_label, duplicate) => {
      await expect(
        service.calculate({
          order_id: 9001,
          items: [item(1), duplicate],
          include_shipping: false,
        }),
      ).rejects.toMatchObject({ errorCode: 'REF_VALIDATE_001', status: 400 });
    },
  );

  it('does not let excess historical units of A cover a missing unit of B', async () => {
    const order = sourceOrder();
    prisma.orders.findFirst.mockResolvedValue({
      ...order,
      subtotal_amount: new Prisma.Decimal(2010),
      grand_total: new Prisma.Decimal(2010),
      total_paid: new Prisma.Decimal(2010),
      payments: [{ id: 1, amount: new Prisma.Decimal(2010) }],
      order_items: [
        order.order_items[0],
        {
          ...order.order_items[1],
          quantity: 2,
          total_price: new Prisma.Decimal(2000),
        },
      ],
      // Historical rows may contain precisely the duplicate accepted before this fix.
      refunds: [
        { amount: new Prisma.Decimal(20), refund_items: [item(1), item(1)] },
      ],
    });
    const result = await service.calculate({
      order_id: 9001,
      items: [item(2)],
      include_shipping: false,
    });
    expect(result.total_refund).toBe(1000);
    expect(result.is_full_refund).toBe(false);
  });

  it('does not count refund history belonging to another line as full coverage', async () => {
    prisma.orders.findFirst.mockResolvedValue({
      ...sourceOrder(),
      refunds: [{ amount: new Prisma.Decimal(10), refund_items: [item(999)] }],
    });
    const result = await service.calculate({
      order_id: 9001,
      items: [item(1)],
      include_shipping: false,
    });
    expect(result.is_full_refund).toBe(false);
  });

  it('rejects quantities beyond the remaining quantity of that line', async () => {
    prisma.orders.findFirst.mockResolvedValue({
      ...sourceOrder(),
      refunds: [{ amount: new Prisma.Decimal(10), refund_items: [item(1)] }],
    });
    await expect(
      service.calculate({
        order_id: 9001,
        items: [item(1)],
        include_shipping: false,
      }),
    ).rejects.toThrow('Max refundable: 0');
  });

  it('rejects a line belonging to another order', async () => {
    await expect(
      service.calculate({
        order_id: 9001,
        items: [item(999)],
        include_shipping: false,
      }),
    ).rejects.toThrow('does not belong to order #9001');
  });

  it('preserves the current empty-items contract rather than adding an unrelated restriction', async () => {
    const result = await service.calculate({
      order_id: 9001,
      items: [],
      include_shipping: false,
    });
    expect(result).toMatchObject({
      items: [],
      total_refund: 0,
      is_full_refund: false,
    });
  });
});

describe('RefundCalculationService — CxC collections count as paid (H1)', () => {
  const prisma = {
    orders: { findFirst: jest.fn() },
    accounts_receivable: { findMany: jest.fn() },
  };
  const service = new RefundCalculationService(
    prisma as unknown as StorePrismaService,
  );
  const fullLine = {
    order_item_id: 1,
    quantity: 1,
    inventory_action: 'no_return' as const,
  };

  // Venta a crédito de 1000 con cuota inicial de 200 cobrada como pago.
  function creditSale() {
    return buildOrder({
      id: 9001,
      state: 'finished',
      subtotal_amount: new Prisma.Decimal(1000),
      grand_total: new Prisma.Decimal(1000),
      tax_amount: new Prisma.Decimal(0),
      payments: [{ id: 50, amount: new Prisma.Decimal(200) }],
      refunds: [],
      order_items: [
        buildOrderItem({
          id: 1,
          quantity: 1,
          unit_price: new Prisma.Decimal(1000),
          total_price: new Prisma.Decimal(1000),
          tax_rate: new Prisma.Decimal(0),
          tax_amount_item: new Prisma.Decimal(0),
        }),
      ],
    });
  }

  function abono(amount: string, payment_id: number | null = null) {
    return { payment_id, amount: new Prisma.Decimal(amount) };
  }

  beforeEach(() => {
    jest.resetAllMocks();
    prisma.orders.findFirst.mockResolvedValue(creditSale());
    prisma.accounts_receivable.findMany.mockResolvedValue([]);
  });

  it('caps at down payment + CxC collections and lets the refund through', async () => {
    prisma.accounts_receivable.findMany.mockResolvedValue([
      { ar_payments: [abono('500.00'), abono('300.00')] },
    ]);
    const result = await service.calculate({
      order_id: 9001,
      items: [fullLine],
      include_shipping: false,
    });
    expect(result.max_refundable).toBe(1000);
    expect(result.total_refund).toBe(1000);
    expect(prisma.accounts_receivable.findMany).toHaveBeenCalledWith({
      where: {
        store_id: 100,
        source_type: { in: ['credit_sale', 'order'] },
        source_id: 9001,
      },
      select: { ar_payments: { select: { payment_id: true, amount: true } } },
    });
  });

  it('only counts what was actually collected when the CxC is still open', async () => {
    prisma.accounts_receivable.findMany.mockResolvedValue([
      { ar_payments: [abono('300.00')] },
    ]);
    const result = await service.calculate({
      order_id: 9001,
      items: [],
      include_shipping: false,
    });
    expect(result.max_refundable).toBe(500);
    await expect(
      service.calculate({ order_id: 9001, items: [fullLine], include_shipping: false }),
    ).rejects.toThrow("exceeds max refundable amount (500.00)");
  });

  it('does not double count a CxC collection whose payment is already in order.payments', async () => {
    prisma.accounts_receivable.findMany.mockResolvedValue([
      { ar_payments: [abono('200.00', 50), abono('100.00')] },
    ]);
    const result = await service.calculate({
      order_id: 9001,
      items: [],
      include_shipping: false,
    });
    expect(result.max_refundable).toBe(300);
  });

  it('ignores receivables of other orders or source types (query filter)', async () => {
    // Filas que no coinciden con el where no llegan: el techo queda en la cuota.
    const result = await service.calculate({
      order_id: 9001,
      items: [],
      include_shipping: false,
    });
    expect(result.max_refundable).toBe(200);
    const where = prisma.accounts_receivable.findMany.mock.calls[0][0].where;
    expect(where.source_id).toBe(9001);
    expect(where.source_type).toEqual({ in: ['credit_sale', 'order'] });
  });

  it('keeps the grand_total ceiling under skip_paid_cap without querying CxC', async () => {
    const result = await service.calculate({
      order_id: 9001,
      items: [],
      include_shipping: false,
      skip_paid_cap: true,
    });
    expect(result.max_refundable).toBe(1000);
    expect(prisma.accounts_receivable.findMany).not.toHaveBeenCalled();
  });

  it('never exceeds grand_total even if collections overshoot', async () => {
    prisma.accounts_receivable.findMany.mockResolvedValue([
      { ar_payments: [abono('900.00')] },
    ]);
    const result = await service.calculate({
      order_id: 9001,
      items: [],
      include_shipping: false,
    });
    expect(result.max_refundable).toBe(1000);
  });

  describe('route collection with customer withholding', () => {
    // Venta a crédito de 1000 (10 x 100): cuota inicial 200 (pago #50) y un
    // cobro de ruta de 100 = 70 en efectivo (pago #60) + 30 de retención. La
    // CxC baja por 100 con un solo abono enlazado al pago #60.
    function routeCreditSale(
      payments: { id: number; amount: Prisma.Decimal }[],
    ) {
      return buildOrder({
        id: 9001,
        state: 'finished',
        subtotal_amount: new Prisma.Decimal(1000),
        grand_total: new Prisma.Decimal(1000),
        tax_amount: new Prisma.Decimal(0),
        payments,
        refunds: [],
        order_items: [
          buildOrderItem({
            id: 1,
            quantity: 10,
            unit_price: new Prisma.Decimal(100),
            total_price: new Prisma.Decimal(1000),
            tax_rate: new Prisma.Decimal(0),
            tax_amount_item: new Prisma.Decimal(0),
          }),
        ],
      });
    }
    const line = (quantity: number) => ({
      order_item_id: 1,
      quantity,
      inventory_action: 'no_return' as const,
    });

    beforeEach(() => {
      prisma.orders.findFirst.mockResolvedValue(
        routeCreditSale([
          { id: 50, amount: new Prisma.Decimal(200) },
          { id: 60, amount: new Prisma.Decimal(70) },
        ]),
      );
      prisma.accounts_receivable.findMany.mockResolvedValue([
        { ar_payments: [abono('100.00', 60)] },
      ]);
    });

    it('counts the withheld amount as collected and lets a refund up to it through', async () => {
      const result = await service.calculate({
        order_id: 9001,
        items: [line(3)],
        include_shipping: false,
      });
      expect(result.max_refundable).toBe(300);
      expect(result.total_refund).toBe(300);
    });

    it('rejects a refund above cash + withholding with 400', async () => {
      await expect(
        service.calculate({ order_id: 9001, items: [line(4)], include_shipping: false }),
      ).rejects.toThrow('exceeds max refundable amount (300.00)');
    });

    it('counts a stop settled only by withholding (cash payment of 0)', async () => {
      prisma.orders.findFirst.mockResolvedValue(
        routeCreditSale([
          { id: 50, amount: new Prisma.Decimal(200) },
          { id: 61, amount: new Prisma.Decimal(0) },
        ]),
      );
      prisma.accounts_receivable.findMany.mockResolvedValue([
        { ar_payments: [abono('30.00', 61)] },
      ]);
      const result = await service.calculate({
        order_id: 9001,
        items: [],
        include_shipping: false,
      });
      expect(result.max_refundable).toBe(230);
    });

    it('without withholding the linked collection still counts once', async () => {
      prisma.accounts_receivable.findMany.mockResolvedValue([
        { ar_payments: [abono('70.00', 60)] },
      ]);
      const result = await service.calculate({
        order_id: 9001,
        items: [],
        include_shipping: false,
      });
      expect(result.max_refundable).toBe(270);
    });
  });
});

describe('RefundCalculationService — cash cancellation ceiling', () => {
  const prisma = { orders: { findFirst: jest.fn() } };
  const service = new RefundCalculationService(prisma as unknown as StorePrismaService);
  const tx = prisma as any;
  const totals = {
    grand_total: new Prisma.Decimal('59.50'),
    tax_amount: new Prisma.Decimal('9.50'),
    shipping_cost: new Prisma.Decimal(0),
    shipping_tax_amount: new Prisma.Decimal(0),
    shipping_tax_type: null,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.orders.findFirst.mockResolvedValue(buildOrder({ ...totals, refunds: [] }));
  });

  it('allocates paid cash without exceeding grand_total', async () => {
    const result = await service.calculateCancellationCashRefund(
      9001, new Prisma.Decimal('59.50'), tx, totals,
    );
    expect(result.amount.equals('59.50')).toBe(true);
    expect(result.subtotal.equals('50.00')).toBe(true);
    expect(result.tax.equals('9.50')).toBe(true);
  });

  it('rejects a second payout when prior completed refunds consume the ceiling', async () => {
    prisma.orders.findFirst.mockResolvedValue(buildOrder({
      ...totals, refunds: [{ amount: new Prisma.Decimal('20.00'), refund_items: [], shipping_refund: 0 }],
    }));
    await expect(service.calculateCancellationCashRefund(
      9001, new Prisma.Decimal('59.50'), tx, totals,
    )).rejects.toThrow(/exceeds the remaining refundable/);
  });
});

/**
 * QUI-576 (P0-2, regla A) — devolución de una venta POS de contado a un
 * cliente agente retenedor. Venta 100.000; el cliente retuvo 2.689,09
 * (retefuente 2.100,85 + reteica 588,24) y pagó 97.310,91. El techo es lo
 * saldado (`amount + withheld_amount`); sale el neto y la retención se
 * reversa en proporción, con el residuo en la devolución que agota el techo.
 */
describe('RefundCalculationService — retención sufrida en venta POS de contado (QUI-576 P0-2)', () => {
  const prisma = {
    orders: { findFirst: jest.fn() },
    accounts_receivable: { findMany: jest.fn() },
    withholding_calculations: { findMany: jest.fn() },
    refunds: { findMany: jest.fn() },
  };
  const service = new RefundCalculationService(
    prisma as unknown as StorePrismaService,
  );

  const line = (id: number) =>
    buildOrderItem({
      id,
      product_name: `P${id}`,
      quantity: 1,
      unit_price: new Prisma.Decimal(50000),
      total_price: new Prisma.Decimal(50000),
      tax_rate: new Prisma.Decimal(0),
      tax_amount_item: new Prisma.Decimal(0),
      order_item_taxes: [],
    });

  const order = (overrides: Record<string, unknown> = {}) =>
    buildOrder({
      state: 'finished',
      subtotal_amount: new Prisma.Decimal(100000),
      grand_total: new Prisma.Decimal(100000),
      tax_amount: new Prisma.Decimal(0),
      payments: [
        {
          id: 1,
          amount: new Prisma.Decimal('97310.91'),
          withheld_amount: new Prisma.Decimal('2689.09'),
        },
      ],
      refunds: [],
      order_items: [line(1), line(2)],
      ...overrides,
    });

  const item = (id: number): RefundItemRequest => ({
    order_item_id: id,
    quantity: 1,
    inventory_action: 'no_return',
  });

  beforeEach(() => {
    jest.resetAllMocks();
    prisma.orders.findFirst.mockResolvedValue(order());
    prisma.accounts_receivable.findMany.mockResolvedValue([]);
    prisma.withholding_calculations.findMany.mockResolvedValue([
      {
        concept_id: 11,
        withholding_type: 'retefuente',
        base_amount: new Prisma.Decimal(84034),
        withholding_rate: new Prisma.Decimal('0.025'),
        withholding_amount: new Prisma.Decimal('2100.85'),
        concept: { code: 'RETCOMP-025' },
      },
      {
        concept_id: 12,
        withholding_type: 'reteica',
        base_amount: new Prisma.Decimal(84034),
        withholding_rate: new Prisma.Decimal('0.007'),
        withholding_amount: new Prisma.Decimal('588.24'),
        concept: { code: 'RETEICABOG-966' },
      },
    ]);
  });

  it('devolución total: el techo es lo saldado, sale el neto y se reversa toda la retención', async () => {
    const result = await service.calculate({
      order_id: 9001,
      items: [item(1), item(2)],
      include_shipping: false,
    });

    expect(result).toMatchObject({
      total_refund: 100000,
      max_refundable: 100000,
      is_full_refund: true,
      withholding_reversal: 2689.09,
      cash_refund: 97310.91,
    });
    expect(result.withholding_reversal_lines).toEqual([
      expect.objectContaining({
        withholding_type: 'retefuente',
        concept_code: 'RETCOMP-025',
        amount: 2100.85,
        role: 'suffered',
        account_role: 'withholding.suffered.retefuente_receivable',
      }),
      expect.objectContaining({
        withholding_type: 'reteica',
        concept_code: 'RETEICABOG-966',
        amount: 588.24,
        role: 'suffered',
        account_role: 'withholding.suffered.reteica_receivable',
      }),
    ]);
    expect(prisma.orders.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          payments: expect.objectContaining({
            select: { id: true, state: true, amount: true, withheld_amount: true, gateway_response: true },
          }),
        }),
      }),
    );
  });

  it('devolución parcial: reversa proporcional redondeada al centavo (half-up)', async () => {
    const result = await service.calculate({
      order_id: 9001,
      items: [item(1)],
      include_shipping: false,
    });

    // 50.000 × 2.689,09 / 100.000 = 1.344,545 → 1.344,55.
    expect(result).toMatchObject({
      total_refund: 50000,
      max_refundable: 100000,
      is_full_refund: false,
      withholding_reversal: 1344.55,
      cash_refund: 48655.45,
    });
    expect(result.withholding_reversal_lines.map((l) => l.amount)).toEqual([
      1050.43, 294.12,
    ]);
  });

  it('dos parciales que suman el total: la segunda toma el residuo y no pasa la retención', async () => {
    prisma.orders.findFirst.mockResolvedValue(
      order({
        refunds: [
          {
            state: 'completed',
            amount: new Prisma.Decimal(50000),
            subtotal_refund: new Prisma.Decimal(50000),
            tax_refund: new Prisma.Decimal(0),
            shipping_refund: new Prisma.Decimal(0),
            refund_items: [{ order_item_id: 1, quantity: 1 }],
          },
        ],
      }),
    );

    const result = await service.calculate({
      order_id: 9001,
      items: [item(2)],
      include_shipping: false,
    });

    expect(result).toMatchObject({
      total_refund: 50000,
      already_refunded: 50000,
      max_refundable: 50000,
      is_full_refund: true,
      withholding_reversal: 1344.54,
      cash_refund: 48655.46,
    });
    // Σ reversas = 1.344,55 + 1.344,54 = 2.689,09 y cada concepto cierra:
    // retefuente 1.050,43 + 1.050,42 = 2.100,85; reteica 294,12 + 294,12 = 588,24.
    expect(result.withholding_reversal_lines.map((l) => l.amount)).toEqual([
      1050.42, 294.12,
    ]);
    expect(1344.55 + result.withholding_reversal).toBeCloseTo(2689.09, 2);
    expect(48655.45 + result.cash_refund).toBeCloseTo(97310.91, 2);
  });

  it('sin retención: igual que antes (cash_refund = total_refund, sin reversa ni consulta)', async () => {
    prisma.orders.findFirst.mockResolvedValue(
      order({
        payments: [
          {
            id: 1,
            amount: new Prisma.Decimal(100000),
            withheld_amount: new Prisma.Decimal(0),
          },
        ],
      }),
    );

    const result = await service.calculate({
      order_id: 9001,
      items: [item(1), item(2)],
      include_shipping: false,
    });

    expect(result).toMatchObject({
      total_refund: 100000,
      max_refundable: 100000,
      withholding_reversal: 0,
      cash_refund: 100000,
      withholding_reversal_lines: [],
    });
    expect(prisma.withholding_calculations.findMany).not.toHaveBeenCalled();
  });

  it('venta con retención: el neto solo ya no es el techo (antes daba 400)', async () => {
    // Regresión P0-2: con el techo en `payments.amount` (97.310,91) la
    // devolución de 100.000 lanzaba "exceeds max refundable amount".
    await expect(
      service.calculate({
        order_id: 9001,
        items: [item(1), item(2)],
        include_shipping: false,
      }),
    ).resolves.toMatchObject({ total_refund: 100000 });
  });

  it('P3-4: lo ya reversado persistido (`withholding_reversed`) manda sobre la fórmula', async () => {
    // Un reembolso previo de 50.000 que reversó 1.000 (persistido): la fórmula
    // daría 1.344,55, pero la columna manda. La devolución que agota el techo
    // se lleva el residuo exacto: 2.689,09 − 1.000 = 1.689,09.
    prisma.orders.findFirst.mockResolvedValue(
      order({
        refunds: [
          {
            state: 'completed',
            amount: new Prisma.Decimal(50000),
            withholding_reversed: new Prisma.Decimal(1000),
            subtotal_refund: new Prisma.Decimal(50000),
            tax_refund: new Prisma.Decimal(0),
            shipping_refund: new Prisma.Decimal(0),
            refund_items: [{ order_item_id: 1, quantity: 1 }],
          },
        ],
      }),
    );

    const result = await service.calculate({
      order_id: 9001,
      items: [item(2)],
      include_shipping: false,
    });

    expect(result).toMatchObject({
      total_refund: 50000,
      withholding_reversal: 1689.09,
      cash_refund: 48310.91,
    });
  });

  it('P3-4: fila vieja sin columna (0) cae a la fórmula proporcional', async () => {
    prisma.orders.findFirst.mockResolvedValue(
      order({
        refunds: [
          {
            state: 'completed',
            amount: new Prisma.Decimal(50000),
            withholding_reversed: new Prisma.Decimal(0),
            subtotal_refund: new Prisma.Decimal(50000),
            tax_refund: new Prisma.Decimal(0),
            shipping_refund: new Prisma.Decimal(0),
            refund_items: [{ order_item_id: 1, quantity: 1 }],
          },
        ],
      }),
    );

    const result = await service.calculate({
      order_id: 9001,
      items: [item(2)],
      include_shipping: false,
    });

    expect(result).toMatchObject({ withholding_reversal: 1344.54, cash_refund: 48655.46 });
  });

  describe('cancelación de una orden pagada (P1-1, regla A)', () => {
    const totals = {
      grand_total: new Prisma.Decimal(100000),
      tax_amount: new Prisma.Decimal(0),
      shipping_cost: new Prisma.Decimal(0),
      shipping_tax_amount: new Prisma.Decimal(0),
      shipping_tax_type: null,
    };

    it('total: documental = lo saldado, de caja sale el neto y se reversa toda la retención', async () => {
      prisma.refunds.findMany.mockResolvedValue([]);
      const result = await service.calculateCancellationCashRefund(
        9001, new Prisma.Decimal('97310.91'), prisma as any, totals,
        new Prisma.Decimal('2689.09'),
      );

      expect(result.amount.toFixed(2)).toBe('100000.00');
      expect(result.cash.toFixed(2)).toBe('97310.91');
      expect(result.withholdingReversal.toFixed(2)).toBe('2689.09');
      expect(result.subtotal.toFixed(2)).toBe('100000.00');
      expect(result.withholdingReversalLines.map((l) => [l.account_role, l.amount])).toEqual([
        ['withholding.suffered.retefuente_receivable', 2100.85],
        ['withholding.suffered.reteica_receivable', 588.24],
      ]);
      // Lo ya reversado sale de los reembolsos vivos (incluidas las piernas
      // `processing` de la misma cancelación).
      expect(prisma.refunds.findMany).toHaveBeenCalledWith({
        where: { order_id: 9001, state: { in: ['completed', 'processing'] } },
        select: { withholding_reversed: true },
      });
    });

    it('parcial por tramos: cada pierna reversa su retención y la segunda cierra cada concepto', async () => {
      prisma.refunds.findMany.mockResolvedValueOnce([]);
      const first = await service.calculateCancellationRefund(
        9001, new Prisma.Decimal('48655.45'), prisma as any, totals, undefined,
        new Prisma.Decimal('1344.55'),
      );
      expect(first.amount.toFixed(2)).toBe('50000.00');
      expect(first.cash.toFixed(2)).toBe('48655.45');
      expect(first.withholdingReversalLines.map((l) => l.amount)).toEqual([1050.43, 294.12]);

      prisma.refunds.findMany.mockResolvedValueOnce([
        { withholding_reversed: new Prisma.Decimal('1344.55') },
      ]);
      const second = await service.calculateCancellationRefund(
        9001, new Prisma.Decimal('48655.46'), prisma as any, totals, undefined,
        new Prisma.Decimal('1344.54'),
      );
      expect(second.amount.toFixed(2)).toBe('50000.00');
      expect(second.withholdingReversalLines.map((l) => l.amount)).toEqual([1050.42, 294.12]);
    });

    it('sin retención: idéntico al histórico (cash = amount, sin líneas ni consulta)', async () => {
      const result = await service.calculateCancellationCashRefund(
        9001, new Prisma.Decimal(100000), prisma as any, totals,
      );
      expect(result.amount.toFixed(2)).toBe('100000.00');
      expect(result.cash.toFixed(2)).toBe('100000.00');
      expect(result.withholdingReversal.toFixed(2)).toBe('0.00');
      expect(result.withholdingReversalLines).toEqual([]);
      expect(prisma.refunds.findMany).not.toHaveBeenCalled();
    });
  });
});

describe('RefundCalculationService — QUI-1210 second refund before delivery', () => {
  const prisma = {
    orders: { findFirst: jest.fn() },
    accounts_receivable: { findMany: jest.fn() },
  };
  const service = new RefundCalculationService(
    prisma as unknown as StorePrismaService,
  );

  // Two lines of 500, paid 1000. Line 1 was refunded before delivery, which
  // cancelled it and lowered grand_total to 500: only line 2 stays active.
  function afterFirstRefund() {
    return buildOrder({
      id: 9101,
      state: 'processing',
      subtotal_amount: new Prisma.Decimal(500),
      grand_total: new Prisma.Decimal(500),
      tax_amount: new Prisma.Decimal(0),
      payments: [{ id: 60, amount: new Prisma.Decimal(1000) }],
      refunds: [
        {
          state: 'completed',
          amount: new Prisma.Decimal(500),
          refund_items: [
            { order_item_id: 1, quantity: 1, refund_amount: new Prisma.Decimal(500) },
          ],
        },
      ],
      order_items: [
        buildOrderItem({
          id: 2,
          quantity: 1,
          unit_price: new Prisma.Decimal(500),
          total_price: new Prisma.Decimal(500),
          tax_rate: new Prisma.Decimal(0),
          tax_amount_item: new Prisma.Decimal(0),
        }),
      ],
    });
  }

  beforeEach(() => {
    jest.resetAllMocks();
    prisma.orders.findFirst.mockResolvedValue(afterFirstRefund());
    prisma.accounts_receivable.findMany.mockResolvedValue([]);
  });

  it('does not count the first refund twice: the remaining line is refundable', async () => {
    const result = await service.calculate({
      order_id: 9101,
      items: [{ order_item_id: 2, quantity: 1, inventory_action: 'restock' }],
      include_shipping: false,
    });
    expect(result.max_refundable).toBe(500);
    expect(result.total_refund).toBe(500);
  });

  it('keeps the same ceiling for a cancellation (skip_paid_cap)', async () => {
    const result = await service.calculate({
      order_id: 9101,
      items: [],
      include_shipping: false,
      skip_paid_cap: true,
    });
    expect(result.max_refundable).toBe(500);
  });
});
