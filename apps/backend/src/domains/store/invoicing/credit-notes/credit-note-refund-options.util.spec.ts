import { findRefundOptions } from './credit-note-refund-options.util';

/**
 * QUI-1397 — Como dueño, al hacer la nota crédito de una factura quiero que me pregunte
 * por el dinero que quedó como descuento, para no restar la venta dos veces.
 */
describe('findRefundOptions — dinero devuelto sin producto', () => {
  const INVOICED = new Date('2026-12-10T10:00:00Z');
  const row = (id: number, extra: Record<string, unknown>) => ({
    id, state: 'completed', amount: 20000, subtotal_refund: 0, tax_refund: 0, shipping_refund: 0,
    refund_method: 'cash', gateway_response: null, created_at: new Date('2026-12-11T10:00:00Z'),
    order_effect: null, order_effect_at: null, order_discount_amount: 0, refund_items: [], ...extra,
  });
  const optionsOf = (refunds: unknown[]) =>
    findRefundOptions(
      {
        refunds: { findMany: async () => refunds },
        invoices: { findMany: async () => [] },
        order_items: { findMany: async () => [] },
      } as never,
      { id: 50, order_id: 1, invoice_type: 'sales_invoice', created_at: INVOICED, invoice_items: [] },
    );

  it('pregunta por el descuento con lo que bajó la venta, y no por lo que el cliente debe', async () => {
    const options = await optionsOf([
      row(1, { order_effect: 'discount', order_discount_amount: 15000, order_effect_at: new Date('2026-12-11T10:00:00Z') }),
      row(2, { order_effect: 'owed' }),
    ]);
    expect(options.map(({ id, amount }) => [id, amount])).toEqual([[1, '15000.00']]);
  });

  it('cuenta la fecha en que quedó como descuento: antes de la factura ya venía restado', async () => {
    const before = { created_at: new Date('2026-12-01T10:00:00Z'), order_effect: 'discount', order_discount_amount: 20000 };
    expect(await optionsOf([row(1, { ...before, order_effect_at: new Date('2026-12-02T10:00:00Z') })])).toEqual([]);
    expect(await optionsOf([row(1, { ...before, order_effect_at: new Date('2026-12-12T10:00:00Z') })])).toHaveLength(1);
  });
});
