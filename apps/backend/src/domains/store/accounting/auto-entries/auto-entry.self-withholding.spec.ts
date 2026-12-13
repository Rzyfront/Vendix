import { AutoEntryService, suspenseNoticeType } from './auto-entry.service';
import { DEFAULT_ACCOUNT_MAPPINGS } from '../../../../common/services/data/default-account-mappings.data';
import { SYSTEM_ACCOUNT_MEANINGS } from '../../../../common/services/data/system-account-meanings.data';
import { splitWithholdingByRole } from '../../../../common/interfaces/withholding-breakdown.interface';

/**
 * r14 H1 — Autorretención.
 *
 * Como contador de una tienda autorretenedora, quiero que al aceptar una
 * factura la autorretención quede como su propio asiento (DR anticipo de
 * impuesto / CR pasivo 2365xx) y que la cuenta por cobrar del cliente NO se
 * rebaje, para que el pasivo con la DIAN (formulario 350 y exógena) tenga el
 * signo correcto. Pasos: facturar con una autorretención de 25 → el asiento de
 * la factura deja la CxC completa y aparece un asiento aparte de 25.
 * Sin cuenta definida para la llave, la línea va a la transitoria con aviso.
 */
describe('AutoEntryService · autorretención (r14 H1)', () => {
  const build = (opts: { missing_keys?: string[] } = {}) => {
    const findFirst = jest.fn(async ({ where }: any) => ({
      id: 1,
      code: where.code,
      name: where.code,
      is_active: true,
      accepts_entries: true,
    }));
    const chart_of_accounts = { findFirst };
    const scoped = {
      chart_of_accounts,
      invoice_items: { findMany: jest.fn().mockResolvedValue([]) },
      withholding_concepts: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const recordSkip = jest.fn();
    const service = new AutoEntryService(
      { ...scoped, withoutScope: () => scoped } as any,
      {
        resolveForPosting: jest.fn(async (_o: number, key: string) => {
          if (opts.missing_keys?.includes(key)) return null;
          const code = DEFAULT_ACCOUNT_MAPPINGS[key]?.code;
          return code
            ? { account_code: code, source: 'default', origin: 'system' }
            : null;
        }),
      } as any,
      { resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 10 }) } as any,
      {
        isAreaEnabled: jest.fn().mockResolvedValue(true),
        isSubflowEnabled: jest.fn().mockResolvedValue(true),
      } as any,
      { recordFailure: jest.fn(), recordSkip } as any,
    );
    const create = jest
      .spyOn(service, 'createAutoEntry')
      .mockResolvedValue({ id: 1 } as any);
    jest.spyOn(service as any, 'findPriorSaleRecognition').mockResolvedValue(null);
    jest
      .spyOn(service as any, 'resolveInvoiceRevenueLines')
      .mockResolvedValue([
        { account_code: '413505', description: 'Revenue', debit_amount: 0, credit_amount: 1000 },
      ]);
    return { service, create, recordSkip };
  };

  const self_line = (over: Record<string, unknown> = {}) =>
    ({
      withholding_type: 'retefuente',
      concept_code: 'AUTO_RTE',
      rate: 0.025,
      base: 1000,
      amount: 25,
      role: 'self',
      account_role: 'withholding.self.retefuente_payable',
      account_code: null,
      ...over,
    }) as any;
  const suffered_line = {
    withholding_type: 'reteiva',
    concept_code: 'RIVA',
    rate: 0.15,
    base: 100,
    amount: 15,
    role: 'suffered',
    account_role: 'withholding.suffered.reteiva_receivable',
    account_code: null,
  } as any;

  const invoice = (breakdown: any[]) => ({
    invoice_id: 12,
    organization_id: 1,
    store_id: 2,
    subtotal: 1000,
    tax_amount: 0,
    total: 1000,
    withholding_breakdown: breakdown,
  });

  const byCode = (entry: any) =>
    Object.fromEntries(
      (entry.lines as any[]).map((l) => [
        l.account_code + (l.debit_amount ? ':D' : ':C'),
        Number(l.debit_amount || l.credit_amount),
      ]),
    );

  it('la factura autorretenedora deja la CxC intacta y crea un asiento propio', async () => {
    const { service, create } = build();
    await service.onInvoiceValidated(invoice([self_line()]));

    const calls = create.mock.calls.map((c) => c[0] as any);
    const sale = calls.find((c) => c.source_type === 'invoice.validated');
    const own = calls.find((c) => c.source_type === 'invoice.self_withholding');
    expect(sale).toBeDefined();
    expect(own).toBeDefined();

    // CxC full (1000), no 2365 / 1355 in the sale entry.
    expect(byCode(sale)).toEqual({ '130505:D': 1000, '413505:C': 1000 });
    expect(sale.lines.some((l: any) => l.mapping?.key?.startsWith('withholding.'))).toBe(false);

    // Own entry: DR advance of tax / CR 2365xx liability, balanced.
    expect(own.source_id).toBe(12);
    expect(own.lines).toHaveLength(2);
    const debit = own.lines.find((l: any) => l.debit_amount > 0);
    const credit = own.lines.find((l: any) => l.credit_amount > 0);
    expect(debit).toMatchObject({ account_code: '135510', debit_amount: 25 });
    expect(credit).toMatchObject({ account_code: '236570', credit_amount: 25 });
  });

  it('con cuenta de concepto, el crédito va a la auxiliar del concepto y el débito al anticipo', async () => {
    const { service, create } = build();
    await service.onInvoiceValidated(
      invoice([self_line({ account_code: '236515' })]),
    );
    const own = create.mock.calls
      .map((c) => c[0] as any)
      .find((c) => c.source_type === 'invoice.self_withholding');
    expect(byCode(own)).toEqual({ '135510:D': 25, '236515:C': 25 });
  });

  it('retención sufrida + autorretención: la CxC baja solo por la sufrida', async () => {
    const { service, create } = build();
    await service.onInvoiceValidated(invoice([suffered_line, self_line()]));
    const calls = create.mock.calls.map((c) => c[0] as any);
    const sale = calls.find((c) => c.source_type === 'invoice.validated');
    expect(byCode(sale)).toMatchObject({
      '130505:D': 985,
      '135515:D': 15,
      '413505:C': 1000,
    });
    const own = calls.find((c) => c.source_type === 'invoice.self_withholding');
    expect(own.lines).toHaveLength(2);
  });

  it('sin cuenta para la llave, la línea va a la transitoria con aviso y nunca es null', async () => {
    const { service, create } = build({
      missing_keys: ['withholding.self.retefuente_payable'],
    });
    await service.onInvoiceValidated(invoice([self_line()]));
    const own = create.mock.calls
      .map((c) => c[0] as any)
      .find((c) => c.source_type === 'invoice.self_withholding');
    expect(own.lines.every((l: any) => l !== null)).toBe(true);
    const credit = own.lines.find((l: any) => l.credit_amount > 0);
    expect(credit.unresolved?.key).toBe('withholding.self.retefuente_payable');
  });

  it('factura de cuenta abierta (financial_account_id): también crea el asiento de autorretención', async () => {
    const { service, create } = build();
    await service.onInvoiceValidated({
      ...invoice([self_line()]),
      financial_account_id: 7,
    } as any);
    const calls = create.mock.calls.map((c) => c[0] as any);
    const own = calls.find((c) => c.source_type === 'invoice.self_withholding');
    expect(own).toBeDefined();
    expect(byCode(own)).toEqual({ '135510:D': 25, '236570:C': 25 });
    const sale = calls.find((c) => c.source_type === 'invoice.validated');
    expect(sale.financial_account_id).toBe(7);
  });

  it('sin autorretención no se crea el asiento propio', async () => {
    const { service, create } = build();
    await service.onInvoiceValidated(invoice([suffered_line]));
    expect(
      create.mock.calls.some((c) => (c[0] as any).source_type === 'invoice.self_withholding'),
    ).toBe(false);
  });

  it('una línea self que llega a otros handlers no rebaja CxC/CxP ni se contabiliza', async () => {
    const { service, create } = build();
    jest
      .spyOn(service as any, 'resolveSaleRevenueLines')
      .mockResolvedValue([
        { account_code: '413505', description: 'Revenue', debit_amount: 0, credit_amount: 1000 },
      ]);
    await service.onCreditSaleCreated({
      order_id: 5,
      organization_id: 1,
      store_id: 2,
      subtotal_amount: 1000,
      tax_amount: 0,
      total_amount: 1000,
      withholding_breakdown: [self_line()],
    } as any);
    const credit_sale = create.mock.calls[0][0] as any;
    const receivable = credit_sale.lines.find((l: any) => l && l.debit_amount > 0);
    expect(receivable.debit_amount).toBe(1000);
    expect(
      credit_sale.lines.some((l: any) => l && /^(2365|1355)/.test(l.account_code)),
    ).toBe(false);

    create.mockClear();
    await service.onSupportDocumentAccepted({
      invoice_id: 6,
      organization_id: 1,
      store_id: 2,
      subtotal: 1000,
      tax_amount: 0,
      total: 1000,
      withholding_breakdown: [self_line()],
    } as any);
    const support = create.mock.calls[0][0] as any;
    const payable = support.lines.find((l: any) => l && l.credit_amount > 0);
    expect(payable.credit_amount).toBe(1000);
    expect(support.lines.some((l: any) => l && /^2365/.test(l.account_code))).toBe(false);
  });

  it('las llaves de autorretención tienen cuenta por defecto y significado del sistema', () => {
    for (const type of ['retefuente', 'reteiva', 'reteica']) {
      for (const key of [
        `withholding.self.${type}_payable`,
        `withholding.self.${type}_advance`,
      ]) {
        const def = DEFAULT_ACCOUNT_MAPPINGS[key];
        expect(def).toBeDefined();
        const meaning = SYSTEM_ACCOUNT_MEANINGS[def.code];
        expect(meaning).toBeDefined();
        expect(meaning.account_type).toBe(key.endsWith('_payable') ? 'liability' : 'asset');
      }
    }
  });

  it('splitWithholdingByRole separa self de practiced/suffered', () => {
    const { self, others } = splitWithholdingByRole([self_line(), suffered_line]);
    expect(self).toHaveLength(1);
    expect(others).toEqual([suffered_line]);
    expect(splitWithholdingByRole(undefined)).toEqual({ self: [], others: [] });
  });

  describe('r14 H14 · avisos del motor', () => {
    it('el aviso de la transitoria incluye el tipo de documento (factura 12 ≠ pago 12)', () => {
      const key = 'withholding.suffered.retefuente_receivable';
      const a = suspenseNoticeType('invoice.validated', key);
      const b = suspenseNoticeType('payment.received', key);
      expect(a).not.toBe(b);
      expect(a.length).toBeLessThanOrEqual(50);
      expect(b.length).toBeLessThanOrEqual(50);
      // Own keys keep the historic name.
      expect(
        suspenseNoticeType('invoice.validated', 'invoice.validated.icui_payable'),
      ).toBe('invoice.validated.icui_payable.suspense');
    });

    it('un medio de pago desconocido va a Bancos pero deja aviso', async () => {
      const { service, recordSkip } = build();
      const key = (service as any).resolveCashBankKey('trueque raro', {
        organization_id: 1,
        store_id: 2,
        source_type: 'payment.received',
        source_id: 33,
      });
      expect(key).toBe('payment.received.bank');
      await Promise.resolve();
      expect(recordSkip).toHaveBeenCalledWith(
        expect.objectContaining({
          cause: 'DETECTED_ENTITY_ACCOUNT_FALLBACK',
          source_id: 33,
          detail: expect.stringContaining('trueque raro'),
        }),
      );
    });

    it('un medio de pago conocido no deja aviso', () => {
      const { service, recordSkip } = build();
      expect(
        (service as any).resolveCashBankKey('cash', {
          organization_id: 1,
          source_type: 'payment.received',
          source_id: 1,
        }),
      ).toBe('payment.received.cash');
      expect(recordSkip).not.toHaveBeenCalled();
    });
  });
});
