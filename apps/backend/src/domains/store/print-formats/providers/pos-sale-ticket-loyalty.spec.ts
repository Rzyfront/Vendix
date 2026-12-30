import { PrintLayoutComposerService } from '../services/print-layout-composer.service';
import { PosSaleTicketDataProvider } from './pos-sale-ticket.provider';

/**
 * QUI-1492 — como cliente, quiero ver en el tiquete cómo va mi tarjeta. Sin tarjeta, el papel
 * es el de siempre.
 */
describe('Tiquete con tarjeta de fidelidad', () => {
  const ORDER = {
    id: 7, store_id: 10, customer_id: 5, order_number: 'POS-7', created_at: new Date('2026-12-29T15:00:00Z'),
    state: 'finished', payment_form: '1', subtotal_amount: 30_000, discount_amount: 0, tax_amount: 0,
    shipping_cost: 0, grand_total: 30_000, total_paid: 30_000, remaining_balance: 0, order_items: [], users: null,
    stores: { name: 'Tienda', organizations: { tax_id: '900.000.000-1' }, addresses: [] },
    table_sessions: [], payments: [],
  };
  const account = {
    id: 1, customer_id: 5, program_id: 3, status: 'active', stamps_balance: 6, cycle_version: { stamps_required: 8 },
  };

  const ticket = async ({ on = true, sale = { reason_code: null, version: 1, account } as any, order = ORDER as any } = {}) => {
    const evaluations = jest.fn().mockResolvedValue(sale);
    const loyalty = {
      loyalty_evaluations: { findUnique: evaluations },
      platform_settings: { findUnique: async () => ({ value: { enabled: on, all_stores: true, stores: [] } }) },
      store_loyalty_settings: { findUnique: async () => ({ enabled: true, blocked: false }) },
      loyalty_program_versions: { findUnique: async () => ({ stamps_required: 8 }) },
      loyalty_rewards: { findMany: async () => [] },
      loyalty_ledger: { findFirst: async () => ({ id: 9n }), aggregate: async () => ({ _sum: { stamps: 5 } }) },
    };
    const prisma: any = {
      orders: { findFirst: async () => order },
      invoices: { findFirst: async () => null },
      refunds: { findMany: async () => [] },
      payments: { findMany: async () => [] },
      store_settings: { findFirst: async () => null },
      withoutScope: () => loyalty,
    };
    const model = await new PosSaleTicketDataProvider(prisma).fetchDocumentData(10, 7);
    return { text: model.document.loyalty_text, model, evaluations };
  };

  it('dice el avance de esa venta', async () => {
    expect((await ticket()).text).toBe('Tarjeta de fidelidad: 5 de 8');
  });

  it('sin tarjeta, sin cliente o apagada, el documento no lleva ni el campo', async () => {
    const [no_card, off] = [await ticket({ sale: null }), await ticket({ on: false })];
    expect(no_card.model.document).not.toHaveProperty('loyalty_text');
    expect(off.model).toEqual(no_card.model);
    const nobody = await ticket({ order: { ...ORDER, customer_id: null } });
    expect(nobody.model.document).not.toHaveProperty('loyalty_text');
    expect(nobody.evaluations).not.toHaveBeenCalled();
  });

  it('el pie lo pinta escapado, y sin dato queda igual', () => {
    const escapeHtml = (value: unknown) => String(value ?? '').replace(/</g, '&lt;');
    const footer = (document: object) =>
      (new PrintLayoutComposerService({ escapeHtml } as any) as any).renderFooterSection(
        { id: 'sec_footer', fields: [] }, { document, receipts: {} }, 'dummy',
      );
    expect(footer({ loyalty_text: 'Ganaste: <b>Café</b>' })).toContain('Ganaste: &lt;b>Café');
    expect(footer({ loyalty_text: undefined })).toBe(footer({}));
    expect(footer({})).not.toContain('f_loyalty');
  });
});
