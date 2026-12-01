import { PosSaleTicketDataProvider } from './pos-sale-ticket.provider';
import { PrintLayoutComposerService } from '../services/print-layout-composer.service';

/**
 * QUI-576 — venta POS de contado a un cliente agente retenedor: el POS cobra
 * el neto y la tirilla muestra la retención (informativa, no resta del TOTAL).
 * La fuente es `gateway_response.metadata.withholding_amount` de cada pago.
 */
describe('pos-sale-ticket — retención sufrida en la tirilla POS (QUI-576)', () => {
  const payment = (amount: number, metadata: Record<string, unknown>) => ({
    state: 'succeeded',
    amount,
    gateway_response: { change: 0, metadata },
    store_payment_method: {
      display_name: 'Efectivo',
      system_payment_method: { type: 'cash', display_name: 'Efectivo' },
    },
  });
  const orderRow = (payments: any[]) => ({
    id: 7,
    order_number: 'POS-0007',
    created_at: new Date('2026-12-01T15:00:00.000Z'),
    state: 'finished',
    subtotal_amount: 84034,
    discount_amount: 0,
    tax_amount: 15966,
    shipping_cost: 0,
    tip_amount: 0,
    grand_total: 100000,
    order_items: [],
    users: null,
    payments,
    stores: {
      name: 'Tienda Test',
      organizations: { tax_id: '900.000.000-1' },
      addresses: [],
    },
    table_sessions: [],
  });
  const makeProvider = (order: any) =>
    new PosSaleTicketDataProvider({
      orders: { findFirst: jest.fn().mockResolvedValue(order) },
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
    } as any);
  const composer = new PrintLayoutComposerService({
    escapeHtml: (v: any) => String(v ?? ''),
  } as any);
  const render = (data: any) =>
    (composer as any).renderTotalsSection({ id: 'sec_totals' }, data, 'dummy');

  it('con retención: fila «Retención» = Σ de los tramos y el TOTAL sigue siendo el de la venta', async () => {
    const data = await makeProvider(
      orderRow([
        payment(20000, { amount_received: 50000, withholding_amount: 552.67 }),
        payment(77310.91, { withholding_amount: 2136.42 }),
      ]),
    ).fetchDocumentData(10, 7);

    expect(data.totals.withholding_total).toBe(2689.09);
    expect(data.totals.grand_total).toBe(100000);
    const html = render(data);
    expect(html).toContain('f_reten');
    expect(html).toContain('Retención:');
  });

  it('sin retención: no hay fila de retención', async () => {
    const data = await makeProvider(
      orderRow([payment(100000, { amount_received: 100000 })]),
    ).fetchDocumentData(10, 7);

    expect(data.totals.withholding_total).toBeUndefined();
    expect(render(data)).not.toContain('f_reten');
  });
});
