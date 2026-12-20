import { Prisma } from '@prisma/client';
import { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import { buildOrder, buildOrderItem } from 'src/testing/money-fixtures';
import { RefundCalculationService } from './refund-calculation.service';
import type { RefundTipMode } from '../dto/create-refund.dto';

/**
 * QUI-1300 (actualiza QUI-1293) — propina en el reembolso: completa, valor
 * escrito en pesos enteros o ninguna. Nunca proporcional a los productos.
 *
 * Caso base del ticket: orden cobrada por $124.300 ($113.000 productos en dos
 * unidades de $56.500 + $11.300 propina).
 */
const d = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);

describe('RefundCalculationService — propina en el reembolso (QUI-1300)', () => {
  const prisma = {
    orders: { findFirst: jest.fn() },
    accounts_receivable: { findMany: jest.fn() },
    withholding_calculations: { findMany: jest.fn() },
  };
  const service = new RefundCalculationService(prisma as unknown as StorePrismaService);

  beforeEach(() => {
    jest.resetAllMocks();
    prisma.accounts_receivable.findMany.mockResolvedValue([]);
    prisma.withholding_calculations.findMany.mockResolvedValue([]);
  });

  const line = buildOrderItem({
    id: 1,
    quantity: 2,
    unit_price: d(56500),
    total_price: d(113000),
    tax_rate: d(0),
    tax_amount_item: d(0),
    order_item_taxes: [],
  });

  const tippedOrder = (over: Record<string, unknown> = {}) =>
    buildOrder({
      state: 'finished',
      subtotal_amount: d(113000),
      tax_amount: d(0),
      tip_amount: d(11300),
      grand_total: d(124300),
      order_items: [line],
      payments: [{ id: 1, amount: d(124300) }],
      refunds: [],
      ...over,
    });

  const priorRefund = (
    amount: number,
    subtotal: number,
    extra: Record<string, unknown> = {},
  ) => ({
    state: 'completed',
    amount: d(amount),
    subtotal_refund: d(subtotal),
    tax_refund: d(0),
    shipping_refund: d(0),
    withholding_reversed: d(0),
    refund_items: [{ order_item_id: 1, quantity: 1, refund_amount: d(subtotal) }],
    ...extra,
  });

  const run = (
    order: unknown,
    quantity: number,
    opts: {
      include_tip?: boolean;
      tip_mode?: RefundTipMode;
      tip_amount?: number;
    } = {},
  ) => {
    prisma.orders.findFirst.mockResolvedValue(order);
    return service.calculate({
      order_id: 9001,
      items: [{ order_item_id: 1, quantity, inventory_action: 'restock' }],
      include_shipping: false,
      include_pending_states: true,
      ...opts,
    });
  };

  it('reembolso total con «Completa» devuelve $124.300 y la orden queda reembolsada', async () => {
    const result = await run(tippedOrder(), 2, { tip_mode: 'full' });
    expect(result.subtotal_refund).toBe(113000);
    expect(result.tip_total).toBe(11300);
    expect(result.tip_already_refunded).toBe(0);
    expect(result.tip_pending).toBe(11300);
    expect(result.tip_refundable).toBe(11300);
    expect(result.tip_refund).toBe(11300);
    expect(result.total_refund).toBe(124300);
    expect(result.cash_refund).toBe(124300);
    expect(result.is_full_refund).toBe(true);
  });

  it('parcial de un producto con «Completa» devuelve los $11.300 completos (nunca proporcional)', async () => {
    const result = await run(tippedOrder(), 1, { tip_mode: 'full' });
    expect(result.subtotal_refund).toBe(56500);
    expect(result.tip_refund).toBe(11300);
    expect(result.tip_refundable).toBe(11300);
    expect(result.total_refund).toBe(67800);
    expect(result.is_full_refund).toBe(false);
  });

  it('parcial con «Otro valor» de $5.000 devuelve $5.000 y deja $6.300 pendientes', async () => {
    const result = await run(tippedOrder(), 1, { tip_mode: 'amount', tip_amount: 5000 });
    expect(result.subtotal_refund).toBe(56500);
    expect(result.tip_total).toBe(11300);
    expect(result.tip_already_refunded).toBe(0);
    expect(result.tip_pending).toBe(11300);
    expect(result.tip_refund).toBe(5000);
    expect(result.total_refund).toBe(61500);
    expect(result.is_full_refund).toBe(false);
  });

  it('segundo reembolso ofrece como máximo $6.300 y completa los $124.300', async () => {
    const second = await run(
      tippedOrder({ refunds: [priorRefund(61500, 56500)] }),
      1,
      { tip_mode: 'full' },
    );
    expect(second.tip_total).toBe(11300);
    expect(second.tip_already_refunded).toBe(5000);
    expect(second.tip_pending).toBe(6300);
    expect(second.tip_refundable).toBe(6300);
    expect(second.tip_refund).toBe(6300);
    expect(second.total_refund).toBe(62800);
    expect(61500 + second.total_refund).toBe(124300);
    expect(second.is_full_refund).toBe(true);
  });

  it('segundo reembolso rechaza pedir más de los $6.300 pendientes', async () => {
    await expect(
      run(tippedOrder({ refunds: [priorRefund(61500, 56500)] }), 1, {
        tip_mode: 'amount',
        tip_amount: 6301,
      }),
    ).rejects.toMatchObject({
      response: expect.objectContaining({
        error_code: 'REF_VALIDATE_001',
        message: expect.stringContaining('supera la propina pendiente'),
      }),
    });
  });

  it('con «No devolver propina» devuelve $0 de propina y todos los productos sin propina NO marcan la orden reembolsada', async () => {
    const partial = await run(tippedOrder(), 1, { tip_mode: 'none' });
    expect(partial.tip_refund).toBe(0);
    expect(partial.tip_refundable).toBe(11300);
    expect(partial.total_refund).toBe(56500);
    expect(partial.is_full_refund).toBe(false);

    const allItemsNoTip = await run(tippedOrder(), 2, { tip_mode: 'none' });
    expect(allItemsNoTip.tip_refund).toBe(0);
    expect(allItemsNoTip.total_refund).toBe(113000);
    expect(allItemsNoTip.is_full_refund).toBe(false);
  });

  it('todos los productos con solo $5.000 de propina NO marcan la orden reembolsada por completo', async () => {
    const result = await run(tippedOrder(), 2, { tip_mode: 'amount', tip_amount: 5000 });
    expect(result.tip_refund).toBe(5000);
    expect(result.total_refund).toBe(118000);
    expect(result.is_full_refund).toBe(false);
  });

  it('cliente viejo con solo include_tip: true recibe la propina pendiente completa (nunca proporcional)', async () => {
    const result = await run(tippedOrder(), 1, { include_tip: true });
    expect(result.subtotal_refund).toBe(56500);
    expect(result.tip_refund).toBe(11300);
    expect(result.total_refund).toBe(67800);
    expect(result.is_full_refund).toBe(false);
  });

  it('sin campos de propina el servidor no devuelve propina', async () => {
    const result = await run(tippedOrder(), 2);
    expect(result.total_refund).toBe(113000);
    expect(result.tip_refund).toBe(0);
    expect(result.is_full_refund).toBe(false);
  });

  it('si el primer parcial ya devolvió toda la propina, el segundo parcial cierra la orden con $0 de propina', async () => {
    const second = await run(
      tippedOrder({ refunds: [priorRefund(67800, 56500)] }),
      1,
      { tip_mode: 'full' },
    );
    expect(second.tip_already_refunded).toBe(11300);
    expect(second.tip_pending).toBe(0);
    expect(second.tip_refundable).toBe(0);
    expect(second.tip_refund).toBe(0);
    expect(second.total_refund).toBe(56500);
    expect(second.is_full_refund).toBe(true);
  });

  describe('reembolso solo de propina después de devolver todos los productos (M1)', () => {
    // Primer reembolso: los dos productos ($113.000) con «Otro valor» de $5.000.
    const allItemsWithPartialTip = priorRefund(118000, 113000, {
      refund_items: [{ order_item_id: 1, quantity: 2, refund_amount: d(113000) }],
    });
    const tipOnly = (opts: { tip_mode?: RefundTipMode; tip_amount?: number }) => {
      prisma.orders.findFirst.mockResolvedValue(
        tippedOrder({ refunds: [allItemsWithPartialTip] }),
      );
      return service.calculate({
        order_id: 9001,
        items: [],
        include_shipping: false,
        include_pending_states: true,
        ...opts,
      });
    };

    it('sin productos y con «Completa» devuelve los $6.300 que faltan y la orden queda reembolsada', async () => {
      const result = await tipOnly({ tip_mode: 'full' });
      expect(result.items).toEqual([]);
      expect(result.subtotal_refund).toBe(0);
      expect(result.tax_refund).toBe(0);
      expect(result.tip_already_refunded).toBe(5000);
      expect(result.tip_pending).toBe(6300);
      expect(result.tip_refund).toBe(6300);
      expect(result.total_refund).toBe(6300);
      expect(result.cash_refund).toBe(6300);
      expect(result.is_full_refund).toBe(true);
    });

    it('sin productos y con «Otro valor» de $3.000 devuelve $3.000 y la orden todavía no queda reembolsada', async () => {
      const result = await tipOnly({ tip_mode: 'amount', tip_amount: 3000 });
      expect(result.tip_refund).toBe(3000);
      expect(result.total_refund).toBe(3000);
      expect(result.is_full_refund).toBe(false);
    });

    it('sin productos rechaza pedir más de los $6.300 pendientes', async () => {
      await expect(tipOnly({ tip_mode: 'amount', tip_amount: 6301 })).rejects.toThrow(
        /supera la propina pendiente/,
      );
    });
  });

  it('«Completa» cierra al centavo un remanente legado con centavos sin dejar residuo', async () => {
    // Reembolso anterior hecho antes de QUI-1300 con propina proporcional de $5.650,50
    const second = await run(
      tippedOrder({ refunds: [priorRefund(62150.5, 56500)] }),
      1,
      { tip_mode: 'full' },
    );
    expect(second.tip_already_refunded).toBe(5650.5);
    expect(second.tip_pending).toBe(5649.5);
    expect(second.tip_refund).toBe(5649.5);
    expect(second.total_refund).toBe(62149.5);
    expect(62150.5 + second.total_refund).toBe(124300);
    expect(second.is_full_refund).toBe(true);
  });

  describe('validaciones de «Otro valor» (entero, > 0, <= pendiente)', () => {
    it.each([
      ['cero', 0, 'mayor que cero'],
      ['negativo', -1000, 'mayor que cero'],
      ['con centavos', 5000.5, 'pesos enteros'],
      ['mayor que la propina pendiente', 12000, 'supera la propina pendiente'],
    ])('rechaza valor %s (%s)', async (_label, tip_amount, expectedMsg) => {
      await expect(
        run(tippedOrder(), 1, { tip_mode: 'amount', tip_amount }),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          error_code: 'REF_VALIDATE_001',
          message: expect.stringContaining(expectedMsg),
        }),
      });
    });

    it('rechaza tip_mode=amount sin tip_amount', async () => {
      await expect(
        run(tippedOrder(), 1, { tip_mode: 'amount' }),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'REF_VALIDATE_001' }),
      });
    });

    it('rechaza tip_mode=amount cuando ya no queda propina pendiente', async () => {
      await expect(
        run(tippedOrder({ refunds: [priorRefund(67800, 56500)] }), 1, {
          tip_mode: 'amount',
          tip_amount: 1000,
        }),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          error_code: 'REF_VALIDATE_001',
          message: expect.stringContaining('no tiene propina pendiente'),
        }),
      });
    });
  });

  describe('crédito, pago dividido y orden facturada', () => {
    it('crédito con abono parcial ($113.000 cobrados): «Completa» recorta propina a $0 y «Otro valor» se rechaza', async () => {
      const creditOrder = tippedOrder({ payments: [{ id: 1, amount: d(113000) }] });
      const fullMode = await run(creditOrder, 2, { tip_mode: 'full' });
      expect(fullMode.max_refundable).toBe(113000);
      expect(fullMode.tip_pending).toBe(11300);
      expect(fullMode.tip_refundable).toBe(0);
      expect(fullMode.tip_refund).toBe(0);
      expect(fullMode.total_refund).toBe(113000);
      expect(fullMode.is_full_refund).toBe(false);

      await expect(
        run(creditOrder, 2, { tip_mode: 'amount', tip_amount: 1000 }),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          error_code: 'REF_VALIDATE_001',
          message: expect.stringContaining('saldo pagado disponible'),
        }),
      });
    });

    it('crédito con abono parcial ($118.000 cobrados): «Completa» devuelve $5.000 y rechaza pedir $6.000', async () => {
      const creditOrder = tippedOrder({ payments: [{ id: 1, amount: d(118000) }] });
      const fullMode = await run(creditOrder, 2, { tip_mode: 'full' });
      expect(fullMode.tip_pending).toBe(11300);
      expect(fullMode.tip_refundable).toBe(5000);
      expect(fullMode.tip_refund).toBe(5000);
      expect(fullMode.total_refund).toBe(118000);
      expect(fullMode.is_full_refund).toBe(false);

      const okCustom = await run(creditOrder, 2, { tip_mode: 'amount', tip_amount: 5000 });
      expect(okCustom.total_refund).toBe(118000);

      await expect(
        run(creditOrder, 2, { tip_mode: 'amount', tip_amount: 6000 }),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ error_code: 'REF_VALIDATE_001' }),
      });
    });

    it('pago dividido ($60.000 + $64.300): reembolso total con «Completa» devuelve $124.300', async () => {
      const splitOrder = tippedOrder({
        payments: [
          { id: 1, amount: d(60000) },
          { id: 2, amount: d(64300) },
        ],
      });
      const result = await run(splitOrder, 2, { tip_mode: 'full' });
      expect(result.total_refund).toBe(124300);
      expect(result.tip_refund).toBe(11300);
      expect(result.is_full_refund).toBe(true);
    });

    it('orden facturada con IVA: subtotal + impuesto = $113.000 y propina $5.000 va aparte sin alterar impuestos', async () => {
      // Base 94.957,98 + IVA 19% 18.042,02 = 113.000; propina 11.300; cobrado 124.300.
      const taxedLine = buildOrderItem({
        id: 1,
        quantity: 2,
        unit_price: d(47478.99),
        total_price: d(94957.98),
        tax_rate: d(0.19),
        tax_amount_item: d(18042.02),
        order_item_taxes: [
          {
            tax_rate_id: 1,
            tax_name: 'IVA 19%',
            tax_rate: d(0.19),
            tax_amount: d(18042.02),
            tax_type: 'iva',
          },
        ],
      });
      const invoicedOrder = tippedOrder({
        subtotal_amount: d(94957.98),
        tax_amount: d(18042.02),
        tip_amount: d(11300),
        grand_total: d(124300),
        order_items: [taxedLine],
        payments: [{ id: 1, amount: d(124300) }],
      });

      const partial = await run(invoicedOrder, 1, { tip_mode: 'amount', tip_amount: 5000 });
      expect(partial.subtotal_refund).toBe(47478.99);
      expect(partial.tax_refund).toBe(9021.0);
      expect(partial.tip_refund).toBe(5000);
      expect(partial.total_refund).toBe(61499.99);
      expect(partial.is_full_refund).toBe(false);
    });
  });

  describe('reembolso antes de la entrega en dos pasos (la línea se cancela)', () => {
    const lineB = (quantity: number) =>
      buildOrderItem({
        id: 2,
        quantity,
        unit_price: d(56500 / quantity),
        total_price: d(56500),
        tax_rate: d(0),
        tax_amount_item: d(0),
        order_item_taxes: [],
      });
    const afterStepOne = (quantity: number, tip_type: 'percentage' | 'fixed') =>
      buildOrder({
        state: 'processing',
        tip_type,
        tip_value: d(tip_type === 'percentage' ? 10 : 11300),
        subtotal_amount: d(56500),
        tax_amount: d(0),
        tip_amount: d(11300),
        grand_total: d(67800),
        order_items: [lineB(quantity)],
        payments: [{ id: 1, amount: d(124300) }],
        refunds: [
          {
            state: 'completed',
            amount: d(61500), // 56.500 línea A + 5.000 propina
            subtotal_refund: d(56500),
            tax_refund: d(0),
            shipping_refund: d(0),
            withholding_reversed: d(0),
            refund_items: [
              { order_item_id: 1, quantity: 2, refund_amount: d(56500), tax_amount: d(0), discount_amount: d(0) },
            ],
          },
        ],
      });

    it('propina porcentual: el paso 2 con «Completa» devuelve los $6.300 restantes y suma $124.300', async () => {
      prisma.orders.findFirst.mockResolvedValue(afterStepOne(1, 'percentage'));
      const result = await service.calculate({
        order_id: 9001,
        items: [{ order_item_id: 2, quantity: 1, inventory_action: 'restock' }],
        include_shipping: false,
        include_pending_states: true,
        tip_mode: 'full',
      });
      expect(result.tip_refund).toBe(6300);
      expect(result.total_refund).toBe(62800);
      expect(61500 + result.total_refund).toBe(124300);
      expect(result.is_full_refund).toBe(true);
    });

    it('media línea B con «Completa» devuelve toda la propina restante ($6.300), no proporcional', async () => {
      prisma.orders.findFirst.mockResolvedValue(afterStepOne(2, 'fixed'));
      const result = await service.calculate({
        order_id: 9001,
        items: [{ order_item_id: 2, quantity: 1, inventory_action: 'restock' }],
        include_shipping: false,
        include_pending_states: true,
        tip_mode: 'full',
      });
      expect(result.tip_refund).toBe(6300);
      expect(result.total_refund).toBe(28250 + 6300);
      expect(result.is_full_refund).toBe(false);
    });

    it('MAJOR-1: todas las líneas canceladas en el reembolso 1 + reembolso 2 solo de propina «Completa» deja la orden reembolsada', async () => {
      // Orden en `processing` ($113.000 productos + $11.300 propina = $124.300).
      // Reembolso 1 devolvió los 2 productos y $5.000 de propina; canceló todas
      // las líneas activas (`order_items: []`), dejando `grand_total: 11300`.
      const preDeliveryTipOnly = buildOrder({
        state: 'processing',
        subtotal_amount: d(0),
        tax_amount: d(0),
        tip_amount: d(11300),
        grand_total: d(11300),
        order_items: [],
        payments: [{ id: 1, amount: d(124300) }],
        refunds: [
          {
            state: 'completed',
            amount: d(118000),
            subtotal_refund: d(113000),
            tax_refund: d(0),
            shipping_refund: d(0),
            withholding_reversed: d(0),
            refund_items: [
              { order_item_id: 1, quantity: 1, refund_amount: d(56500), tax_amount: d(0), discount_amount: d(0) },
              { order_item_id: 2, quantity: 1, refund_amount: d(56500), tax_amount: d(0), discount_amount: d(0) },
            ],
          },
        ],
      });

      prisma.orders.findFirst.mockResolvedValue(preDeliveryTipOnly);
      const fullTip = await service.calculate({
        order_id: 9001,
        items: [],
        include_shipping: false,
        include_pending_states: true,
        tip_mode: 'full',
      });
      expect(fullTip.tip_already_refunded).toBe(5000);
      expect(fullTip.tip_pending).toBe(6300);
      expect(fullTip.tip_refund).toBe(6300);
      expect(fullTip.total_refund).toBe(6300);
      expect(fullTip.is_full_refund).toBe(true);

      prisma.orders.findFirst.mockResolvedValue(preDeliveryTipOnly);
      const partialTip = await service.calculate({
        order_id: 9001,
        items: [],
        include_shipping: false,
        include_pending_states: true,
        tip_mode: 'amount',
        tip_amount: 3000,
      });
      expect(partialTip.tip_refund).toBe(3000);
      expect(partialTip.is_full_refund).toBe(false);
    });

    it('MAJOR-1 guarda anti-vacío: order_items vacío sin líneas completadas NO marca la orden reembolsada', async () => {
      const noCompletedLines = buildOrder({
        state: 'processing',
        subtotal_amount: d(0),
        tax_amount: d(0),
        tip_amount: d(11300),
        grand_total: d(11300),
        order_items: [],
        payments: [{ id: 1, amount: d(124300) }],
        refunds: [
          {
            state: 'pending_approval',
            amount: d(113000),
            subtotal_refund: d(113000),
            tax_refund: d(0),
            shipping_refund: d(0),
            withholding_reversed: d(0),
            refund_items: [
              { order_item_id: 1, quantity: 2, refund_amount: d(113000), tax_amount: d(0), discount_amount: d(0) },
            ],
          },
        ],
      });

      prisma.orders.findFirst.mockResolvedValue(noCompletedLines);
      const result = await service.calculate({
        order_id: 9001,
        items: [],
        include_shipping: false,
        include_pending_states: true,
        tip_mode: 'full',
      });
      expect(result.tip_refund).toBe(11300);
      expect(result.is_full_refund).toBe(false);
    });
  });

  describe('atribución consistente de propina ya devuelta (MINOR-1)', () => {
    it('un reembolso directo del pago (sin productos ni desglose por encima de la propina) no consume la propina pendiente', async () => {
      const directPaymentRefund = {
        state: 'completed',
        amount: d(50000),
        subtotal_refund: d(0),
        tax_refund: d(0),
        shipping_refund: d(0),
        withholding_reversed: d(0),
        refund_items: [],
      };
      const result = await run(
        tippedOrder({ refunds: [directPaymentRefund] }),
        1,
        { tip_mode: 'full' },
      );
      expect(result.tip_already_refunded).toBe(0);
      expect(result.tip_pending).toBe(11300);
      expect(result.tip_refund).toBe(11300);
      expect(result.total_refund).toBe(56500 + 11300);
    });

    it('un reembolso previo solo de propina (sin productos, desglose en 0 y monto <= propina) sí descuenta la propina pendiente', async () => {
      const tipOnlyPrior = {
        state: 'completed',
        amount: d(5000),
        subtotal_refund: d(0),
        tax_refund: d(0),
        shipping_refund: d(0),
        withholding_reversed: d(0),
        refund_items: [],
      };
      const result = await run(
        tippedOrder({ refunds: [tipOnlyPrior] }),
        1,
        { tip_mode: 'full' },
      );
      expect(result.tip_already_refunded).toBe(5000);
      expect(result.tip_pending).toBe(6300);
      expect(result.tip_refund).toBe(6300);
    });
  });

  it('orden sin propina: mismos montos que antes', async () => {
    const order = tippedOrder({
      tip_amount: d(0),
      grand_total: d(113000),
      payments: [{ id: 1, amount: d(113000) }],
    });
    const withFull = await run(order, 2, { tip_mode: 'full' });
    const withoutFields = await run(order, 2);
    expect(withFull).toEqual(withoutFields);
    expect(withFull.total_refund).toBe(113000);
    expect(withFull.tip_total).toBe(0);
    expect(withFull.tip_already_refunded).toBe(0);
    expect(withFull.tip_pending).toBe(0);
    expect(withFull.tip_refund).toBe(0);
    expect(withFull.tip_refundable).toBe(0);
    expect(withFull.is_full_refund).toBe(true);
  });
});
