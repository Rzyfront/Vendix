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
  const build = (
    opts: {
      missing_keys?: string[];
      mapped?: Record<string, { code: string; origin: 'user' | 'system' }>;
      concept?: Record<string, unknown> | null;
    } = {},
  ) => {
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
      invoices: {
        findFirst: jest.fn().mockResolvedValue({
          related_invoice: { id: 12, total_amount: 1000 },
        }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      payments: { findMany: jest.fn().mockResolvedValue([]) },
      accounting_entries: { findFirst: jest.fn().mockResolvedValue(null) },
      withholding_concepts: {
        findFirst: jest.fn().mockResolvedValue(opts.concept ?? null),
      },
      accounting_entry_failures: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const recordSkip = jest.fn();
    const service = new AutoEntryService(
      { ...scoped, withoutScope: () => scoped } as any,
      {
        resolveForPosting: jest.fn(async (_o: number, key: string) => {
          if (opts.missing_keys?.includes(key)) return null;
          const chosen = opts.mapped?.[key];
          if (chosen) {
            return {
              account_code: chosen.code,
              source: chosen.origin === 'user' ? 'store' : 'default',
              origin: chosen.origin,
            };
          }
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
    return { service, create, recordSkip, scoped };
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

  it('L1: con cuenta de concepto origin=system, el crédito va a 236570 y nunca a la auxiliar del concepto', async () => {
    const { service, create } = build({
      concept: { account_origin: 'system', system_code: '236515' },
    });
    await service.onInvoiceValidated(
      invoice([self_line({ account_code: '236515' })]),
    );
    const own = create.mock.calls
      .map((c) => c[0] as any)
      .find((c) => c.source_type === 'invoice.self_withholding');
    expect(byCode(own)).toEqual({ '135510:D': 25, '236570:C': 25 });
  });

  it('L1: con cuenta de concepto origin=user, el crédito va a la cuenta que el comercio eligió en Mapeos', async () => {
    const { service, create } = build({
      concept: { account_origin: 'user', system_code: null },
      mapped: {
        'withholding.self.retefuente_payable': { code: '236571', origin: 'user' },
      },
    });
    await service.onInvoiceValidated(
      invoice([self_line({ account_code: '236515' })]),
    );
    const own = create.mock.calls
      .map((c) => c[0] as any)
      .find((c) => c.source_type === 'invoice.self_withholding');
    expect(byCode(own)).toEqual({ '135510:D': 25, '236571:C': 25 });
    expect(own.lines.some((l: any) => l.account_code === '236515')).toBe(false);
  });

  describe('L2 · reverso en nota crédito', () => {
    const credit_note = (total: number) => ({
      invoice_id: 55,
      organization_id: 1,
      store_id: 2,
      subtotal: total,
      tax_amount: 0,
      total,
    });
    const prepare = (
      ledger: { advance: number; payable: number } | null,
      reversed: { advance: number; payable: number } = { advance: 0, payable: 0 },
    ) => {
      const ctx = build();
      jest
        .spyOn(ctx.service as any, 'findPosRecognizedSaleForCreditNote')
        .mockResolvedValue(null);
      jest
        .spyOn(ctx.service as any, 'isReissueMirrorCreditNote')
        .mockResolvedValue(false);
      // The document being posted is the only return of the invoice; returns
      // with several documents live in auto-entry.return-lanes.spec.ts.
      jest
        .spyOn(ctx.service as any, 'returnedOnInvoice')
        .mockResolvedValue({ cents: 0n, documents: 1 });
      jest.spyOn(ctx.service as any, 'orderReturns').mockResolvedValue({
        invoices: [{ id: 12, total_amount: 1000, accounting_status: 'posted' }],
        notes: [],
        refunds: [],
      });
      jest.spyOn(ctx.service as any, 'ownSaleReversal').mockResolvedValue(null);
      jest
        .spyOn(ctx.service as any, 'postedLedger')
        .mockImplementation(async (_org: any, where: any, side: any) => {
          const original = where.source_type === 'invoice.self_withholding';
          const src = original ? ledger : reversed;
          if (!src) return new Map();
          const amount = side === 'debit'
            ? (original ? src.advance : src.payable)
            : (original ? src.payable : src.advance);
          const code = side === 'debit'
            ? (original ? '135510' : '236570')
            : (original ? '236570' : '135510');
          return amount > 0 ? new Map([[code, amount]]) : new Map();
        });
      return ctx;
    };

    it('una nota crédito del 40 % reversa el 40 % de la autorretención: DR pasivo / CR anticipo', async () => {
      const { service, create } = prepare({ advance: 25, payable: 25 });
      await service.onCreditNoteAccepted(credit_note(400));
      const own = create.mock.calls
        .map((c) => c[0] as any)
        .find((c) => c.source_type === 'credit_note.self_withholding_reversal');
      expect(own).toBeDefined();
      expect(own.source_id).toBe(55);
      expect(byCode(own)).toEqual({ '236570:D': 10, '135510:C': 10 });
    });

    it('tope acumulado: dos notas que juntas superan el original no reversan más que el original', async () => {
      // Original 25. A first note already reversed 20; a second one of 100 %
      // would reverse 25 but only 5 remain.
      const { service, create } = prepare(
        { advance: 25, payable: 25 },
        { advance: 20, payable: 20 },
      );
      await service.onCreditNoteAccepted(credit_note(1000));
      const own = create.mock.calls
        .map((c) => c[0] as any)
        .find((c) => c.source_type === 'credit_note.self_withholding_reversal');
      expect(byCode(own)).toEqual({ '236570:D': 5, '135510:C': 5 });
      expect(own.description).toContain('(factura #12)');
    });

    it('con el original ya revertido por completo no se postea otro reverso', async () => {
      const { service, create } = prepare(
        { advance: 25, payable: 25 },
        { advance: 25, payable: 25 },
      );
      await service.onCreditNoteAccepted(credit_note(1000));
      expect(
        create.mock.calls.some(
          (c) => (c[0] as any).source_type === 'credit_note.self_withholding_reversal',
        ),
      ).toBe(false);
    });

    describe('reembolso / devolución (onRefundCompleted)', () => {
      const refund = (over: Record<string, unknown> = {}) => ({
        refund_id: 90,
        organization_id: 1,
        store_id: 2,
        amount: 500,
        order_id: 7,
        effective_channel: 'cash',
        ...over,
      });
      const run = async (
        ctx: ReturnType<typeof prepare>,
        lane: unknown,
        data: any,
      ) => {
        jest
          .spyOn(ctx.service as any, 'findPostedPosCreditNoteReversal')
          .mockResolvedValue(lane);
        await ctx.service.onRefundCompleted(data).catch(() => undefined);
        return ctx.create.mock.calls.map((c) => c[0] as any);
      };

      it('sin carril de nota crédito POS: reversa en proporción al reembolso (50 %)', async () => {
        const ctx = prepare({ advance: 25, payable: 25 });
        const calls = await run(ctx, null, refund());
        const own = calls.find(
          (c) => c.source_type === 'refund.self_withholding_reversal',
        );
        expect(own).toBeDefined();
        expect(own.source_id).toBe(90);
        expect(byCode(own)).toEqual({ '236570:D': 12.5, '135510:C': 12.5 });
      });

      it('una devolución (return_order) usa su propio source_type', async () => {
        const ctx = prepare({ advance: 25, payable: 25 });
        const calls = await run(ctx, null, refund({ source: 'return_order' }));
        expect(
          calls.some((c) => c.source_type === 'return_order.self_withholding_reversal'),
        ).toBe(true);
      });

      it('con la autorretención ya reversada por la nota crédito POS no se revierte dos veces', async () => {
        const ctx = prepare(
          { advance: 25, payable: 25 },
          { advance: 25, payable: 25 },
        );
        const calls = await run(
          ctx,
          { cents: 50000n, cash_account_code: '110505', entry_ids: [900] },
          refund(),
        );
        expect(
          calls.some((c) => String(c.source_type).includes('self_withholding_reversal')),
        ).toBe(false);
      });
    });

    describe('R6 · el reverso que falla deja fila en la bandeja de fallos', () => {
      it('si la preparación del reverso lanza, queda una omisión visible con el origen de la NC', async () => {
        const ctx = prepare({ advance: 25, payable: 25 });
        jest
          .spyOn(ctx.service as any, 'postedLedger')
          .mockRejectedValue(new Error('boom'));
        await ctx.service.onCreditNoteAccepted(credit_note(400));
        expect(ctx.recordSkip).toHaveBeenCalledWith(
          expect.objectContaining({
            organization_id: 1,
            store_id: 2,
            source_type: 'credit_note.self_withholding_reversal',
            source_id: 55,
            cause: 'SKIPPED_SELF_WITHHOLDING_REVERSAL_FAILED',
            detail: expect.stringContaining('boom'),
          }),
        );
      });
    });

    describe('R7 · el reverso del reembolso usa la transacción del reembolso', () => {
      it('createAutoEntry del reverso recibe el cliente transaccional', async () => {
        const ctx = prepare({ advance: 25, payable: 25 });
        const tx = {
          tx: true,
          invoices: { findFirst: async () => null, findMany: async () => [] },
          payments: { findMany: async () => [] },
          accounting_entries: { findFirst: async () => null },
        } as any;
        jest
          .spyOn(ctx.service as any, 'findPostedPosCreditNoteReversal')
          .mockResolvedValue(null);
        await ctx.service
          .onRefundCompleted(
            {
              refund_id: 90, organization_id: 1, store_id: 2, amount: 500, order_id: 7,
              effective_channel: 'cash',
            } as any,
            tx,
          )
          .catch(() => undefined);
        const call = ctx.create.mock.calls.find(
          (c) => (c[0] as any).source_type === 'refund.self_withholding_reversal',
        );
        expect(call).toBeDefined();
        expect(call![1]).toBe(tx);
      });
    });

    it('sin autorretención en la factura de origen no hay asiento de reverso', async () => {
      const { service, create } = prepare(null);
      await service.onCreditNoteAccepted(credit_note(400));
      expect(
        create.mock.calls.some(
          (c) =>
            (c[0] as any).source_type === 'credit_note.self_withholding_reversal',
        ),
      ).toBe(false);
    });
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

  it('la nota de ajuste revierte el documento soporte y ambos asientos cuadran (QUI-1382)', async () => {
    const { service, create } = build();
    const totals = (is_adjustment_note: boolean) => {
      create.mockClear();
      return service
        .onSupportDocumentAccepted({
          invoice_id: 7,
          organization_id: 1,
          store_id: 2,
          // Subtotal ya neto del descuento: antes se restaba dos veces.
          subtotal: 900,
          discount_amount: 100,
          tax_amount: 171,
          total: 1071,
          withholding_amount: 36,
          is_adjustment_note,
        } as any)
        .then(() => {
          const { lines } = create.mock.calls[0][0] as any;
          const sum = (key: string) =>
            lines.reduce((acc: number, l: any) => acc + (l ? Number(l[key]) : 0), 0);
          return { debit: sum('debit_amount'), credit: sum('credit_amount'), lines };
        });
    };
    const document = await totals(false);
    expect(document.debit).toBe(1071);
    expect(document.credit).toBe(1071);
    const note = await totals(true);
    expect(note.debit).toBe(1071);
    expect(note.credit).toBe(1071);
    expect(
      note.lines.map((l: any) => l && [l.account_code, l.credit_amount, l.debit_amount]),
    ).toEqual(
      document.lines.map((l: any) => l && [l.account_code, l.debit_amount, l.credit_amount]),
    );
  });

  describe('documento soporte: impuesto al consumo y cuenta castigada (QUI-1382)', () => {
    const post = async (over: Record<string, unknown>) => {
      const { service, create } = build();
      await service.onSupportDocumentAccepted({
        invoice_id: 8,
        organization_id: 1,
        store_id: 2,
        subtotal: 1000,
        tax_amount: 0,
        total: 1000,
        ...over,
      } as any);
      const lines = ((create.mock.calls[0][0] as any).lines as any[]).filter(Boolean);
      const net = (key: string) => {
        const code = DEFAULT_ACCOUNT_MAPPINGS[key].code;
        return lines
          .filter((l) => l.account_code === code)
          .reduce((sum, l) => sum + l.debit_amount - l.credit_amount, 0);
      };
      expect(lines.reduce((sum, l) => sum + l.debit_amount - l.credit_amount, 0)).toBe(0);
      return net;
    };
    const taxes = {
      tax_amount: 270,
      total: 1270,
      tax_breakdown: [
        { tax_type: 'iva', tax_amount: 190 },
        { tax_type: 'inc', tax_amount: 80 },
      ],
    };

    it.each([
      ['el documento', false, 1],
      ['la nota', true, -1],
    ])('%s lleva solo el IVA a descontable y el INC al gasto', async (_n, is_adjustment_note, sign) => {
      const net = await post({ ...taxes, is_adjustment_note });
      expect(net('support_document.accepted.vat_deductible')).toBe(190 * sign);
      expect(net('support_document.accepted.expense')).toBe(1080 * sign);
    });

    it('QUI-1421: de una compra solo asienta la retención, no repite compra ni IVA', async () => {
      const purchase = { ...taxes, purchase_order_id: 3, withholding_amount: 40 };
      const net = await post(purchase);
      expect(net('support_document.accepted.accounts_payable')).toBe(40);
      expect(net('support_document.accepted.withholding_payable')).toBe(-40);
      expect(net('support_document.accepted.expense')).toBe(0);
      expect(net('support_document.accepted.vat_deductible')).toBe(0);
      // Con la cuenta castigada, esa parte sale del ingreso del castigo.
      const forgiven = await post({ ...purchase, written_off_amount: 40 });
      expect(forgiven('support_document.accepted.accounts_payable')).toBe(0);
      expect(forgiven('ap.write_off.other_income')).toBe(40);
    });

    it('QUI-1421: de una compra y sin retención no crea asiento ni queda pendiente', async () => {
      const { service, create, scoped } = build();
      const updateMany = jest.fn();
      Object.assign(scoped.invoices, { updateMany });
      Object.assign(scoped, { fiscal_transmissions: { updateMany } });
      await expect(
        service.onSupportDocumentAccepted({
          invoice_id: 8,
          organization_id: 1,
          subtotal: 1000,
          tax_amount: 0,
          total: 1000,
          purchase_order_id: 3,
        }),
      ).resolves.toBeNull();
      expect(create).not.toHaveBeenCalled();
      expect(updateMany).toHaveBeenCalledWith({
        where: { id: 8, organization_id: 1 },
        data: { accounting_status: 'not_applicable' },
      });
    });

    it('la nota sobre una deuda castigada revierte el ingreso, no Proveedores otra vez', async () => {
      const net = await post({
        withholding_amount: 40,
        is_adjustment_note: true,
        written_off_amount: 960,
      });
      expect(net('support_document.accepted.accounts_payable')).toBe(0);
      expect(net('ap.write_off.other_income')).toBe(960);
    });

    it('si se había abonado antes del castigo, solo lo castigado va contra el ingreso', async () => {
      const net = await post({ is_adjustment_note: true, written_off_amount: 600 });
      expect(net('support_document.accepted.accounts_payable')).toBe(400);
      expect(net('ap.write_off.other_income')).toBe(600);
    });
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
