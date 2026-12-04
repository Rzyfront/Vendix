import { AutoEntryService } from './auto-entry.service';

/**
 * FT1 · RT1.6 (M4 + M5): el asiento automático nuevo guarda su documento
 * origen (tipo, id y número) y, por línea, el DV, el tipo de documento del
 * tercero y la tienda, sin tocar source_type/source_id (DT-30).
 */
describe('AutoEntryService · documento origen y tercero completo (FT1 RT1.6)', () => {
  const build = (queryRaw: jest.Mock) => {
    const tx = {
      // The created row echoes its data: F9 copies the header store_id to each line.
      accounting_entries: { create: jest.fn(async ({ data }: any) => ({ id: 501, ...data })) },
      accounting_entry_lines: { createMany: jest.fn().mockResolvedValue({ count: 2 }) },
      invoices: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      fiscal_transmissions: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    };
    const prisma = {
      $queryRaw: queryRaw,
      $transaction: jest.fn((cb: any) => cb(tx)),
      withoutScope: () => ({
        accounting_entities: {
          findFirst: jest.fn().mockResolvedValue({ id: 25, scope: 'STORE', store_id: 10, organization_id: 6 }),
        },
      }),
      fiscal_periods: {
        findFirst: jest
          .fn()
          .mockResolvedValueOnce(null) // closed period check
          .mockResolvedValueOnce({ id: 3, name: 'Mar 2026', status: 'open' }),
      },
      chart_of_accounts: {
        findMany: jest.fn().mockResolvedValue([
          { id: 1, code: '130505', accounting_entity_id: 25 },
          { id: 2, code: '413595', accounting_entity_id: 25 },
        ]),
      },
      accounting_entries: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const service = new AutoEntryService(
      prisma as any,
      {} as any,
      {} as any,
      { isAreaEnabled: jest.fn().mockResolvedValue(true), isSubflowEnabled: jest.fn().mockResolvedValue(true) } as any,
      { recordFailure: jest.fn(), recordSkip: jest.fn() } as any,
    );
    jest.spyOn(service as any, 'resolveEntryDate').mockResolvedValue(new Date('2026-03-10T05:00:00.000Z'));
    return { service, tx };
  };

  const event = {
    source_type: 'invoice.validated',
    source_id: 1045,
    organization_id: 6,
    store_id: 10,
    accounting_entity_id: 25,
    description: 'Factura FE-1045',
    lines: [
      { account_code: '130505', description: 'CxC', debit_amount: 119, credit_amount: 0, third_party: { id: 77, type: 'customer', name: 'ACME S.A.S.', tax_id: '900123456' } },
      { account_code: '413595', description: 'Venta', debit_amount: 0, credit_amount: 119 },
    ],
  };

  const routedQueryRaw = () =>
    jest.fn(async (q: any) => {
      if (q.sql.includes('FROM invoices i')) {
        return [{ id: 1045, reference: 'FE-1045', variant: 'sales_invoice', third_party_name: 'ACME S.A.S.', third_party_tax_id: '900123456', document_date: null, organization_id: 6, store_id: 10, link_id: 1045 }];
      }
      if (q.sql.includes('FROM users')) return [{ id: 77, document_type: 'nit', dv: '7' }];
      return [];
    });

  it('guarda tipo, id y número del documento; source_type/source_id iguales', async () => {
    const { service, tx } = build(routedQueryRaw());
    await service.postAutoEntry(event as any);
    expect(tx.accounting_entries.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        source_type: 'invoice.validated',
        source_id: 1045,
        source_document_type: 'invoice',
        source_document_id: 1045,
        source_reference: 'FE-1045',
      }),
    });
  });

  it('escribe DV, tipo de documento del tercero y tienda en cada línea', async () => {
    const { service, tx } = build(routedQueryRaw());
    await service.postAutoEntry(event as any);
    const lines = tx.accounting_entry_lines.createMany.mock.calls[0][0].data;
    expect(lines[0]).toEqual(expect.objectContaining({
      third_party_id: 77,
      third_party_tax_id: '900123456',
      third_party_dv: '7',
      third_party_document_type: 'NIT',
      store_id: 10,
    }));
    expect(lines[1]).toEqual(expect.objectContaining({
      third_party_dv: null,
      third_party_document_type: null,
      store_id: 10,
    }));
  });

  it('si resolver el documento falla, el asiento se crea igual con el origen vacío', async () => {
    const { service, tx } = build(jest.fn().mockRejectedValue(new Error('db down')));
    await service.postAutoEntry(event as any);
    expect(tx.accounting_entries.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        source_type: 'invoice.validated',
        source_id: 1045,
        source_document_type: null,
        source_document_id: null,
        source_reference: null,
      }),
    });
  });
});
