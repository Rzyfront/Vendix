import { resolvePaymentInvoiceBranch } from './payment-invoice-branch.util';

/**
 * QUI-1451 — el cobro de una factura anterior al cambio de modo salda la cartera
 * donde quedó: en la entidad de su tienda, no en la de la organización.
 */
const branch = (
  invoice: object | null,
  credit_sale: object | null,
  collected: object | null = null,
) =>
  resolvePaymentInvoiceBranch(
    {
      invoices: { findFirst: async () => invoice },
      withoutScope: () =>
        ({
          payments: { findMany: async () => [{ id: 3 }] },
          lodging_folios: { findFirst: async () => null },
          accounting_entries: {
            findFirst: async ({ where }: any) => (where.OR ? collected : credit_sale),
          },
        }) as any,
    },
    { order_id: 9, organization_id: 1 },
  );

describe('resolvePaymentInvoiceBranch — entidad de la cartera', () => {
  it('la de la factura emitida', async () => {
    expect(
      await branch({ id: 1, status: 'accepted', accounting_entity_id: 10 }, null),
    ).toMatchObject({ has_invoice: true, receivable_entity_id: 10 });
  });

  it('la de la venta a crédito, que es la que registró la deuda', async () => {
    expect(
      await branch(
        { id: 1, status: 'accepted', accounting_entity_id: 20 },
        { id: 5, accounting_entity_id: 10 },
      ),
    ).toMatchObject({ receivable_entity_id: 10 });
  });

  it('un borrador ya cobrado: la de ese cobro, que acreditó la cartera', async () => {
    expect(
      await branch({ id: 1, status: 'draft', accounting_entity_id: 20 }, null, {
        accounting_entity_id: 10,
      }),
    ).toMatchObject({ has_invoice: true, receivable_entity_id: 10 });
  });

  it('un borrador sin cobros no ha registrado nada: se usa la vigente', async () => {
    const result = await branch({ id: 1, status: 'draft', accounting_entity_id: 10 }, null);
    expect(result.has_invoice).toBe(true);
    expect(result.receivable_entity_id).toBeUndefined();
  });
});
