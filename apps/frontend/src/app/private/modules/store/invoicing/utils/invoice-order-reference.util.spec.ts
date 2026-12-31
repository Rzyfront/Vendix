import { invoiceOrderReference } from './invoice-order-reference.util';

describe('invoiceOrderReference (QUI-1536)', () => {
  const order = { order_number: '000123', channel: 'pos' };

  it('shows the POS order code as the cashier sees it, zeros included', () => {
    expect(invoiceOrderReference({ invoice_type: 'sales_invoice', order })).toEqual({
      label: 'Orden POS',
      code: '#000123',
    });
  });

  it('does not call an online order a POS order', () => {
    expect(
      invoiceOrderReference({ invoice_type: 'sales_invoice', order: { ...order, channel: 'ecommerce' } })?.label,
    ).toBe('Orden');
  });

  it('shows nothing on a direct invoice or a credit note', () => {
    expect(invoiceOrderReference({ invoice_type: 'sales_invoice', order: null })).toBeNull();
    expect(invoiceOrderReference({ invoice_type: 'credit_note', order })).toBeNull();
    expect(invoiceOrderReference(null)).toBeNull();
  });
});
