import { AutoEntryService } from './auto-entry.service';

/**
 * R1 — Como cajero de una tienda con POS, quiero emitir una nota crédito de
 * una venta que cobré ANTES de que la caja pasara a otra cuenta, para que el
 * saldo a favor del cliente quede en su pasivo y la cartera no se mueva.
 *
 * Pasos: (1) se cobra una venta POS en efectivo y el asiento debita la cuenta
 * de caja de entonces; (2) el mapeo de caja cambia (migración o Mapeos);
 * (3) se emite la nota crédito. Se espera: la NC usa el carril POS (saldo a
 * favor) y respeta el control de reembolso ya posteado; nunca acredita la CxC.
 */
describe('AutoEntryService.onCreditNoteAccepted · carril POS con caja histórica (R1)', () => {
  // The ledger holds the cash account of the time (a parent account); the
  // collection keys now resolve to another one.
  const HISTORIC_CASH = '110500';
  const CURRENT_CASH = '110505';
  const MAPPING: Record<string, string> = {
    'payment.received.cash': CURRENT_CASH,
    'payment.received.bank': '111005',
    'withholding.suffered.retefuente_receivable': '133005',
  };

  const line = (code: string, debit: number, credit: number, description = '') => ({
    debit_amount: debit,
    credit_amount: credit,
    description,
    account: { code, account_type: code.startsWith('4') ? 'revenue' : 'asset' },
  });

  const build = (lines: any[]) => {
    const db = {
      invoices: {
        findFirst: jest.fn().mockResolvedValue({
          related_invoice: { id: 12, order_id: 5, accounting_status: 'not_applicable' },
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
      refunds: { findMany: jest.fn().mockResolvedValue([]) },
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
    const keys: string[] = [];
    jest
      .spyOn(service as any, 'resolveAccountLine')
      .mockImplementation(async (_org: any, key: string, description: string, debit: number, credit: number) => {
        keys.push(key);
        return { account_code: key, description, debit_amount: debit, credit_amount: credit };
      });
    jest.spyOn(service as any, 'resolveTaxLines').mockResolvedValue([]);
    jest.spyOn(service as any, 'isReissueMirrorCreditNote').mockResolvedValue(false);
    jest.spyOn(service as any, 'guardedSelfWithholdingReversal').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'markInvoiceRecognizedElsewhere').mockResolvedValue(undefined);
    const create = jest.spyOn(service, 'createAutoEntry').mockResolvedValue({ id: 1 } as any);
    return { service, keys, create };
  };

  const credit_note = {
    invoice_id: 55,
    organization_id: 1,
    store_id: 2,
    subtotal: 100,
    tax_amount: 0,
    total: 100,
  };
  const sale = [line(HISTORIC_CASH, 100, 0), line('413505', 0, 100)];

  it('reconoce la venta POS aunque su caja histórica no sea la que la llave resuelve hoy', async () => {
    const { service } = build(sale);
    const found = await (service as any).findPosRecognizedSaleForCreditNote(55, 1, 2);
    expect(found).toEqual({ order_id: 5 });
  });

  it('la NC de esa venta acredita el saldo a favor, nunca la CxC', async () => {
    const { service, keys } = build(sale);
    jest
      .spyOn(service as any, 'sumPostedRefundEntries')
      .mockResolvedValue({ cents: 0n, entry_ids: [] });
    await service.onCreditNoteAccepted(credit_note);
    expect(keys).toContain('credit_note.accepted.customer_refund_payable');
    expect(keys).not.toContain('credit_note.accepted.accounts_receivable');
  });

  it('respeta el control de reembolso ya posteado: la NC no postea un segundo reverso', async () => {
    const { service, create } = build(sale);
    jest
      .spyOn(service as any, 'sumPostedRefundEntries')
      .mockResolvedValue({ cents: 10000n, entry_ids: [77] });
    const result: any = await service.onCreditNoteAccepted(credit_note);
    expect(result.reason).toBe('sale_reversal_already_posted_by_refund');
    expect(create).not.toHaveBeenCalled();
  });

  it('sin ninguna línea de caja reconocible sigue siendo carril POS, nunca la CxC', async () => {
    // The only debit is the customer withholding: no cash line can be named.
    const { service, keys } = build([line('133005', 100, 0), line('413505', 0, 100)]);
    jest
      .spyOn(service as any, 'sumPostedRefundEntries')
      .mockResolvedValue({ cents: 0n, entry_ids: [] });
    await service.onCreditNoteAccepted(credit_note);
    expect(keys).toContain('credit_note.accepted.customer_refund_payable');
    expect(keys).not.toContain('credit_note.accepted.accounts_receivable');
  });
});
