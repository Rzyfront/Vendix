import { Prisma } from '@prisma/client';
import { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import { buildOrder, buildOrderItem } from 'src/testing/money-fixtures';
import { RefundCalculationService } from './refund-calculation.service';

/**
 * QUI-1293 — el reembolso devuelve la propina si se pide (`include_tip`).
 * Caso del ticket: orden de $124.300 con $11.300 de propina (productos
 * $113.000, dos unidades de $56.500).
 */
const d = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);

describe('RefundCalculationService — propina en el reembolso (QUI-1293)', () => {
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

  const priorRefund = (amount: number, subtotal: number) => ({
    state: 'completed',
    amount: d(amount),
    subtotal_refund: d(subtotal),
    tax_refund: d(0),
    shipping_refund: d(0),
    withholding_reversed: d(0),
    refund_items: [{ order_item_id: 1, quantity: 1, refund_amount: d(subtotal) }],
  });

  const run = (order: unknown, quantity: number, include_tip?: boolean) => {
    prisma.orders.findFirst.mockResolvedValue(order);
    return service.calculate({
      order_id: 9001,
      items: [{ order_item_id: 1, quantity, inventory_action: 'restock' }],
      include_shipping: false,
      include_pending_states: true,
      ...(include_tip === undefined ? {} : { include_tip }),
    });
  };

  it('reembolso total con la casilla marcada devuelve $124.300 y queda reembolsada por completo', async () => {
    const result = await run(tippedOrder(), 2, true);
    expect(result.subtotal_refund).toBe(113000);
    expect(result.tip_refund).toBe(11300);
    expect(result.total_refund).toBe(124300);
    expect(result.cash_refund).toBe(124300);
    expect(result.is_full_refund).toBe(true);
  });

  it('desmarcada devuelve $113.000 y la orden NO queda reembolsada por completo', async () => {
    const result = await run(tippedOrder(), 2, false);
    expect(result.tip_refund).toBe(0);
    expect(result.tip_refundable).toBe(11300);
    expect(result.total_refund).toBe(113000);
    expect(result.is_full_refund).toBe(false);
  });

  it('sin el campo (cliente viejo) el servidor no devuelve propina', async () => {
    const result = await run(tippedOrder(), 2);
    expect(result.total_refund).toBe(113000);
    expect(result.tip_refund).toBe(0);
  });

  it('parcial del 50 % con la casilla marcada devuelve el 50 % de la propina', async () => {
    const result = await run(tippedOrder(), 1, true);
    expect(result.subtotal_refund).toBe(56500);
    expect(result.tip_refund).toBe(5650);
    expect(result.total_refund).toBe(62150);
    expect(result.is_full_refund).toBe(false);
  });

  it('dos parciales devuelven exactamente la propina cobrada, nunca más', async () => {
    const second = await run(
      tippedOrder({ refunds: [priorRefund(62150, 56500)] }),
      1,
      true,
    );
    expect(second.tip_refund).toBe(5650);
    expect(5650 + second.tip_refund).toBe(11300);
    expect(second.total_refund).toBe(62150);
    expect(second.is_full_refund).toBe(true);
  });

  it('si el primer parcial no devolvió propina, el que cierra devuelve la pendiente completa', async () => {
    const second = await run(
      tippedOrder({ refunds: [priorRefund(56500, 56500)] }),
      1,
      true,
    );
    expect(second.tip_refund).toBe(11300);
    expect(second.total_refund).toBe(67800);
    expect(second.is_full_refund).toBe(true);
  });

  it('sin propina pendiente no devuelve más aunque se pida', async () => {
    // Primer parcial ya devolvió TODA la propina (residuo 11.300).
    const second = await run(
      tippedOrder({ refunds: [priorRefund(67800, 56500)] }),
      1,
      true,
    );
    expect(second.tip_refund).toBe(0);
    expect(second.total_refund).toBe(56500);
    expect(second.is_full_refund).toBe(true);
  });

  it('venta a crédito con abono parcial: la propina se recorta a lo cobrado en vez de fallar', async () => {
    const result = await run(
      tippedOrder({ payments: [{ id: 1, amount: d(113000) }] }),
      2,
      true,
    );
    expect(result.max_refundable).toBe(113000);
    expect(result.tip_refund).toBe(0);
    expect(result.total_refund).toBe(113000);
    expect(result.is_full_refund).toBe(false);
  });

  it('pago dividido: el total con propina cabe en la suma de los pagos', async () => {
    const result = await run(
      tippedOrder({ payments: [{ id: 1, amount: d(60000) }, { id: 2, amount: d(64300) }] }),
      2,
      true,
    );
    expect(result.total_refund).toBe(124300);
    expect(result.is_full_refund).toBe(true);
  });

  describe('reembolso antes de la entrega en dos pasos (la línea se cancela)', () => {
    // Dos líneas de $56.500 y propina del 10 % ($11.300). El paso 1 devolvió
    // la línea A con su propina ($62.150) y la canceló; la propina cobrada se
    // conserva en la orden (keepTip) y queda la línea B.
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
            amount: d(62150),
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
    const runB = (order: unknown, quantity: number) => {
      prisma.orders.findFirst.mockResolvedValue(order);
      return service.calculate({
        order_id: 9001,
        items: [{ order_item_id: 2, quantity, inventory_action: 'restock' }],
        include_shipping: false,
        include_pending_states: true,
        include_tip: true,
      });
    };

    it('propina porcentual: el paso 2 devuelve el resto de la propina y suma $124.300', async () => {
      const result = await runB(afterStepOne(1, 'percentage'), 1);
      expect(result.tip_refund).toBe(5650);
      expect(result.total_refund).toBe(62150);
      expect(62150 + result.total_refund).toBe(124300);
      expect(result.is_full_refund).toBe(true);
    });

    it('la proporción usa la base original: media línea B = 25 % de la propina', async () => {
      const result = await runB(afterStepOne(2, 'fixed'), 1);
      expect(result.tip_refund).toBe(2825);
      expect(result.total_refund).toBe(28250 + 2825);
      expect(result.is_full_refund).toBe(false);
    });
  });

  it('orden sin propina: mismos montos que antes', async () => {
    const order = tippedOrder({
      tip_amount: d(0),
      grand_total: d(113000),
      payments: [{ id: 1, amount: d(113000) }],
    });
    const withFlag = await run(order, 2, true);
    const withoutFlag = await run(order, 2);
    expect(withFlag).toEqual(withoutFlag);
    expect(withFlag.total_refund).toBe(113000);
    expect(withFlag.tip_refund).toBe(0);
    expect(withFlag.tip_refundable).toBe(0);
    expect(withFlag.is_full_refund).toBe(true);
  });
});
