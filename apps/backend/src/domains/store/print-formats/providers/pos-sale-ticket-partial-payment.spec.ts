import { PosSaleTicketDataProvider } from './pos-sale-ticket.provider';
import { PrintLayoutComposerService } from '../services/print-layout-composer.service';

/**
 * S7 (abono general) — a cash sale left OPEN with an abono prints
 * Total / ABONO / SALDO under the TOTAL, labelled ABONADA. Every other order
 * (paid in full, nothing paid, credit, cancelled) keeps its exact output.
 */
describe('ticket — sección Abono/Saldo de venta abonada (S7)', () => {
  const orderRow: any = {
    id: 7,
    order_number: 'POS-0007',
    created_at: new Date('2026-08-27T09:15:00.000Z'),
    state: 'pending_payment',
    payment_form: '1',
    credit_type: null,
    subtotal_amount: 84033.61,
    discount_amount: 0,
    tax_amount: 15966.39,
    shipping_cost: 0,
    grand_total: 100000,
    total_paid: 40000,
    remaining_balance: 60000,
    total_with_interest: null,
    order_items: [],
    users: null,
    stores: {
      name: 'Tienda Test',
      organizations: { tax_id: '900.000.000-1' },
      addresses: [],
    },
    table_sessions: [],
    payments: [],
  };

  const makePrisma = (order: any = orderRow) =>
    ({
      orders: { findFirst: jest.fn().mockResolvedValue(order) },
      invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      refunds: { findMany: jest.fn().mockResolvedValue([]) },
      order_installments: { findMany: jest.fn().mockResolvedValue([]) },
      payments: { findMany: jest.fn().mockResolvedValue([]) },
      accounts_receivable: { findMany: jest.fn().mockResolvedValue([]) },
      ar_payments: { findMany: jest.fn().mockResolvedValue([]) },
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      withoutScope: () => ({
        credit_note_refund_items: { findMany: jest.fn().mockResolvedValue([]) },
        invoices: { findFirst: jest.fn().mockResolvedValue(null) },
        order_items: { findMany: jest.fn().mockResolvedValue([]) },
      }),
    }) as any;

  const fetch = (order?: any) =>
    new PosSaleTicketDataProvider(makePrisma(order)).fetchDocumentData(10, 7);

  describe('provider pos_sale_ticket', () => {
    it('abonada: exposes is_partial, amount paid, balance due and the ABONADA label, formatted', async () => {
      const data: any = await fetch();

      expect(data.custom_variables.partial_payment).toEqual({
        is_partial: true,
        status_label: 'ABONADA',
        amount_paid: 40000,
        amount_paid_formatted: expect.stringContaining('40.000'),
        balance_due: 60000,
        balance_due_formatted: expect.stringContaining('60.000'),
      });
    });

    it('abonada: totals, items and taxes stay exactly those of the sale', async () => {
      const partial: any = await fetch();
      const paidInFull: any = await fetch({ ...orderRow, state: 'finished', total_paid: 100000, remaining_balance: 0 });

      expect(partial.totals).toEqual(paidInFull.totals);
      expect(partial.items).toEqual(paidInFull.items);
      expect(partial.taxes).toEqual(paidInFull.taxes);
    });

    it.each([
      ['paid in full (no balance)', { total_paid: 100000, remaining_balance: 0, state: 'finished' }],
      ['nothing paid yet (balance equals the total)', { total_paid: 0, remaining_balance: 100000 }],
      ['credit sale (has its own Crédito section)', { payment_form: '2' }],
      ['cancelled order', { state: 'cancelled' }],
      ['refunded order', { state: 'refunded' }],
    ])('%s: no section, model byte-identical to a plain ticket', async (_label, over) => {
      const data: any = await fetch({ ...orderRow, ...over });

      expect(data.custom_variables?.partial_payment).toBeUndefined();
      expect(JSON.stringify(data)).not.toContain('partial_payment');
    });
  });

  describe('composer', () => {
    const compiler: any = {
      escapeHtml: (v: unknown) => String(v ?? ''),
      compile: jest.fn((tpl: string) => ({ compiled: `<div>${tpl}</div>` })),
    };
    const composer = () => new PrintLayoutComposerService(compiler);
    const model = {
      totals: { grand_total: 100000 },
      custom_variables: {
        partial_payment: {
          is_partial: true,
          status_label: 'ABONADA',
          amount_paid: 40000,
          amount_paid_formatted: '$40.000',
          balance_due: 60000,
          balance_due_formatted: '$60.000',
        },
      },
    } as any;

    it('renders the ABONADA label with ABONO and SALDO lines', () => {
      const html = (composer() as any).renderPartialPaymentSection(model);

      expect(html).toContain('sec_partial_payment');
      expect(html).toContain('ABONADA');
      expect(html).toContain('ABONO:');
      expect(html).toContain('$40.000');
      expect(html).toContain('SALDO:');
      expect(html).toContain('$60.000');
    });

    it('without the section: empty string (output byte-identical)', () => {
      expect((composer() as any).renderPartialPaymentSection({ totals: {}, custom_variables: {} })).toBe('');
      expect((composer() as any).renderPartialPaymentSection({ totals: {} })).toBe('');
    });

    it('compose: the reprint includes the section once, and a plain model stays without it', () => {
      const definition = {
        sections: [{ id: 'sec_totals', type: 'totals_summary', elements: [] }],
        paper: { is_roll: true },
        styles: {},
      } as any;

      const withPartial = composer().compose(definition, model);
      const plain = composer().compose(definition, { totals: { grand_total: 100000 }, custom_variables: {} } as any);

      expect(withPartial.split('ABONO:')).toHaveLength(2);
      expect(plain).not.toContain('ABONO:');
      expect(plain).not.toContain('sec_partial_payment');
    });
  });
});
