import { AutoEntryService } from './auto-entry.service';

/**
 * r2 H5 — Como contador de una organización con varias tiendas, quiero que la
 * cuenta por cobrar intercompañía que queda registrada en la transferencia sea
 * exactamente la que usó el asiento de envío, para que el saldo pendiente y el
 * mayor coincidan aunque Mapeos o el plan cambien después.
 * Pasos: completar una transferencia entre tiendas de distinta contabilidad →
 * el asiento de envío debita la CxC (o su equivalente, o la transitoria) → la
 * transacción intercompañía apunta a esa misma cuenta.
 */
describe('AutoEntryService · CxC intercompañía leída del asiento (r2 H5)', () => {
  const build = (posted_line: { account_id: number } | null) => {
    const db = {
      accounting_entry_lines: { findFirst: jest.fn().mockResolvedValue(posted_line) },
      intercompany_transactions: { create: jest.fn(async ({ data }: any) => ({ id: 1, ...data })) },
      chart_of_accounts: { findFirst: jest.fn() },
    };
    const prisma = { withoutScope: () => db };
    const mapping = {
      resolve: jest.fn(),
      ensureSuspenseAccount: jest.fn(),
    };
    const service = new AutoEntryService(
      prisma as any,
      mapping as any,
      {} as any,
      { isAreaEnabled: jest.fn().mockResolvedValue(true) } as any,
      { recordFailure: jest.fn(), recordSkip: jest.fn() } as any,
    );
    jest
      .spyOn(service as any, 'resolveAccountLine')
      .mockImplementation(async (...args: any[]) => ({
        account_code: '9',
        description: args[2],
        debit_amount: args[3],
        credit_amount: args[4],
      }));
    jest
      .spyOn(service, 'createAutoEntry')
      .mockImplementation(async (e: any) =>
        ({ id: e.source_type.endsWith('shipped') ? 10 : 11, accounting_entity_id: 3 }) as any,
      );
    return { service, db, mapping };
  };
  const complete = (service: AutoEntryService) =>
    (service as any).onIntercompanyStockTransferCompleted({
      transfer_id: 7,
      transfer_number: 'TR-7',
      organization_id: 1,
      from_store_id: 2,
      to_store_id: 4,
      total_cost: 500,
    });

  it('usa la cuenta de la línea débito del asiento de envío, sin volver a resolver el mapeo', async () => {
    const { service, db, mapping } = build({ account_id: 55 });
    const result = await complete(service);
    expect(db.accounting_entry_lines.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { entry_id: 10, debit_amount: { gt: 0 } } }),
    );
    expect(db.intercompany_transactions.create.mock.calls[0][0].data).toMatchObject({
      entry_id: 10,
      counterpart_entry_id: 11,
      account_id: 55,
      from_store_id: 2,
      to_store_id: 4,
    });
    expect(result.intercompany_transaction.account_id).toBe(55);
    expect(mapping.resolve).not.toHaveBeenCalled();
    expect(mapping.ensureSuspenseAccount).not.toHaveBeenCalled();
    expect(db.chart_of_accounts.findFirst).not.toHaveBeenCalled();
  });

  it('si el asiento no tiene línea débito, falla en vez de registrar otra cuenta', async () => {
    const { service, db } = build(null);
    await expect(complete(service)).rejects.toThrow('Intercompany receivable line not found in entry #10');
    expect(db.intercompany_transactions.create).not.toHaveBeenCalled();
  });
});
