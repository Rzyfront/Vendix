import { isLockingInvoice, isOrderInvoiceLocked } from './invoice-lock.util';

interface Row {
  id: number;
  order_id: number;
  invoice_type: string;
  status: string;
  financial_account_id: number | null;
}

interface Where {
  order_id: number;
  invoice_type: { in: string[] };
  status: { in: string[] };
  financial_account_id: null;
}

const row = (over: Partial<Row> = {}): Row => ({
  id: 1,
  order_id: 7,
  invoice_type: 'sales_invoice',
  status: 'accepted',
  financial_account_id: null,
  ...over,
});

/** La consulta real aplicada sobre la misma fila que juzga la regla en memoria. */
const lockedByQuery = (data: Row) =>
  isOrderInvoiceLocked(
    {
      invoices: {
        findFirst: async ({ where }: { where: Where }) =>
          data.order_id === where.order_id &&
          where.invoice_type.in.includes(data.invoice_type) &&
          where.status.in.includes(data.status) &&
          data.financial_account_id === where.financial_account_id
            ? { id: data.id, status: data.status }
            : null,
      },
    } as never,
    7,
  );

describe('isLockingInvoice frente a isOrderInvoiceLocked', () => {
  it.each([
    ['validated', true],
    ['sent', true],
    ['accepted', true],
    ['rejected', true],
    ['draft', false],
  ])('factura %s: bloquea = %s', async (status, locks) => {
    expect(isLockingInvoice(row({ status }))).toBe(locks);
    expect(await lockedByQuery(row({ status }))).toBe(locks);
  });

  it.each(['validated', 'sent', 'accepted', 'rejected', 'draft'])(
    'la factura %s de una cuenta dividida no bloquea la orden',
    async (status) => {
      const split = row({ status, financial_account_id: 3 });

      expect(isLockingInvoice(split)).toBe(false);
      expect(await lockedByQuery(split)).toBe(false);
    },
  );

  it.each([
    ['export_invoice', true],
    ['pos_equivalent_document', true],
    ['credit_note', false],
  ])('tipo %s: bloquea = %s', async (invoice_type, locks) => {
    expect(isLockingInvoice(row({ invoice_type }))).toBe(locks);
    expect(await lockedByQuery(row({ invoice_type }))).toBe(locks);
  });
});
