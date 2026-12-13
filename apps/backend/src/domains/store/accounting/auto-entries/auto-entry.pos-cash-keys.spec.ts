import { AutoEntryService } from './auto-entry.service';

/**
 * L10 (contrato §5.1) — Como contador de una tienda con plan Decreto 2650,
 * quiero que la nota crédito de una venta POS acredite la caja/banco que
 * recibió el cobro aunque el anticipo de impuestos no esté en 1355, para que
 * el libro no mueva la cuenta de la retención sufrida. La caja se identifica
 * por las llaves de cobro resueltas, no por prefijos de código.
 */
describe('AutoEntryService.findPosRecognizedSaleForCreditNote · caja por llaves (L10)', () => {
  const MAPPING: Record<string, string> = {
    'payment.received.cash': '110505',
    'payment.received.bank': '111005',
    'payment.received.wompi': '111006',
    'wallet.debit.customer_advance': '280505',
    'withholding.suffered.retefuente_receivable': '133005',
  };

  const build = (lines: any[]) => {
    const db = {
      invoices: {
        findFirst: jest.fn().mockResolvedValue({
          related_invoice: { order_id: 5, accounting_status: 'not_applicable' },
        }),
      },
      accounting_entries: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([
          {
            id: 1,
            source_type: 'payment.received',
            description: 'Venta POS #1',
            accounting_entry_lines: lines,
          },
        ]),
      },
      payments: { findMany: jest.fn().mockResolvedValue([{ id: 1 }]) },
    };
    const service = new AutoEntryService(
      { withoutScope: () => db } as any,
      {
        resolve: jest.fn(async ({ mapping_key }: { mapping_key: string }) =>
          MAPPING[mapping_key]
            ? { account_code: MAPPING[mapping_key], origin: 'system' }
            : null,
        ),
      } as any,
      {} as any,
      {} as any,
      { recordFailure: jest.fn(), recordSkip: jest.fn() } as any,
    );
    return service;
  };

  const line = (code: string, debit: number, credit: number) => ({
    debit_amount: debit,
    credit_amount: credit,
    description: '',
    account: { code },
  });

  it('con el anticipo de retención fuera de 1355 y de mayor valor, elige la caja resuelta por la llave', async () => {
    const service = build([
      line('133005', 70, 0),
      line('110505', 30, 0),
      line('413505', 0, 100),
    ]);
    const found = await (service as any).findPosRecognizedSaleForCreditNote(9, 1, 2);
    expect(found).toEqual({ order_id: 5, cash_account_code: '110505' });
  });

  it('un cobro por banco elige el banco resuelto por su llave', async () => {
    const service = build([
      line('111005', 60, 0),
      line('133005', 40, 0),
      line('413505', 0, 100),
    ]);
    const found = await (service as any).findPosRecognizedSaleForCreditNote(9, 1, 2);
    expect(found?.cash_account_code).toBe('111005');
  });
});
