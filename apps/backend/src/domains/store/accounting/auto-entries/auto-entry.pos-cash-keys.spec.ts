import { AutoEntryService } from './auto-entry.service';

/**
 * L10 (contrato §5.1) — Como contador de una tienda con plan Decreto 2650,
 * quiero que la nota crédito de una venta POS tome el carril POS aunque el
 * anticipo de impuestos no esté en 1355, para que el libro no mueva la cuenta
 * de la retención sufrida. El carril se decide por el origen del asiento de
 * cobro, nunca por códigos ni prefijos de cuenta (R1: tampoco por la cuenta
 * que la llave de caja resuelve hoy).
 */
describe('AutoEntryService.findPosRecognizedSaleForCreditNote · carril por origen (L10)', () => {
  const MAPPING: Record<string, string> = {
    'payment.received.cash': '110505',
    'payment.received.bank': '111005',
    'payment.received.wompi': '111006',
    'wallet.debit.customer_advance': '280505',
    'withholding.suffered.retefuente_receivable': '133005',
  };

  const build = (lines: any[], description = 'Venta POS #1') => {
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
            description,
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

  it('con el anticipo de retención fuera de 1355 y de mayor valor, reconoce la venta POS sin adivinar la caja', async () => {
    const service = build([
      line('133005', 70, 0),
      line('110505', 30, 0),
      line('413505', 0, 100),
    ]);
    const found = await (service as any).findPosRecognizedSaleForCreditNote(9, 1, 2);
    expect(found).toEqual({ order_id: 5 });
    expect((service as any).account_mapping_service.resolve).not.toHaveBeenCalled();
  });

  it('un cobro que no es de venta POS (abono a cartera) no toma el carril POS', async () => {
    const service = build(
      [line('111005', 100, 0), line('130505', 0, 100)],
      'Abono a cartera #1',
    );
    const found = await (service as any).findPosRecognizedSaleForCreditNote(9, 1, 2);
    expect(found).toBeNull();
  });
});
