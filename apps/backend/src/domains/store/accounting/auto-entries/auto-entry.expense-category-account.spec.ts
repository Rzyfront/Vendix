import { AutoEntryService } from './auto-entry.service';
import { DEFAULT_ACCOUNT_MAPPINGS } from '../account-mappings/account-mapping.service';

/**
 * C4 — an expense category can carry its own PUC account. The automatic
 * entries of its expenses (approved, refunded, cancelled) post the expense
 * line to that account; without it (or if it stopped being a usable
 * auxiliary) they fall back to the editable mapping. Entries always balance.
 */
describe('AutoEntryService · cuenta propia de la categoría de gasto (C4)', () => {
  type Account = {
    code: string;
    name: string;
    is_active: boolean;
    accepts_entries: boolean;
    accounting_entity_id: number | null;
  };
  /** Entity 10 = the store of the expense; entity 20 = a sibling store. */
  const PUC: Account[] = [
    { code: '513530', name: 'Energía Eléctrica', is_active: true, accepts_entries: true, accounting_entity_id: 10 },
    { code: '5135', name: 'Servicios', is_active: true, accepts_entries: false, accounting_entity_id: 10 },
    { code: '413505', name: 'Venta de Mercancías', is_active: true, accepts_entries: true, accounting_entity_id: 10 },
    { code: '519530', name: 'Útiles y papelería', is_active: true, accepts_entries: true, accounting_entity_id: 20 },
  ];

  const build = (
    category_account_code: string | null,
    /** Debit lines already posted by `expense.approved` (account → amount). */
    approval_ledger: Record<string, number> = {},
    /** r9 H2: accounts other charts of the organization add later. */
    extra_accounts: Account[] = [],
  ) => {
    const chart = [...PUC, ...extra_accounts];
    const db = {
      expenses: {
        findFirst: jest.fn().mockResolvedValue({
          expense_categories:
            category_account_code === undefined
              ? null
              : { account_code: category_account_code },
        }),
      },
      chart_of_accounts: {
        findMany: jest.fn(async ({ where }: any) =>
          chart
            .filter((a) => a.code === where.code)
            .map((a) => ({ name: a.name, accounting_entity: { name: `Entidad ${a.accounting_entity_id}` } })),
        ),
        findFirst: jest.fn(async ({ where }: any) =>
          chart.find(
            (a) =>
              a.code === where.code &&
              (!('accounting_entity_id' in where) ||
                a.accounting_entity_id === where.accounting_entity_id),
          ) ?? null,
        ),
      },
      vendor_support_documents: { findFirst: jest.fn().mockResolvedValue(null) },
      accounting_entry_failures: { findMany: jest.fn().mockResolvedValue([]) },
      fiscal_transmissions: { findMany: jest.fn().mockResolvedValue([]) },
      accounting_entry_lines: {
        findMany: jest.fn(async () =>
          Object.entries(approval_ledger).map(([code, amount]) => ({
            debit_amount: amount,
            credit_amount: 0,
            account: { code },
          })),
        ),
      },
    };
    const tx_db = Object.assign(db, {
      $executeRaw: jest.fn(),
      fiscal_periods: { findFirst: jest.fn().mockResolvedValue(null) },
      fiscal_close_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn((work: any) => work(db)),
      accounting_entries: {
        findMany: jest.fn().mockResolvedValue([{ id: 1 }]),
        findFirst: jest.fn().mockResolvedValue(null),
      },
    });
    Object.assign(db.accounting_entry_lines, { updateMany: jest.fn() });
    const prisma = { withoutScope: () => tx_db };
    const mapping = {
      resolveForPosting: jest.fn(async (_o: number, key: string) => {
        const code = DEFAULT_ACCOUNT_MAPPINGS[key]?.code;
        return code ? { account_code: code, source: 'default' } : null;
      }),
    };
    const failures = { recordFailure: jest.fn(), recordSkip: jest.fn() };
    const service = new AutoEntryService(
      prisma as any,
      mapping as any,
      { resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 10 }) } as any,
      {
        isAreaEnabled: jest.fn().mockResolvedValue(true),
        isSubflowEnabled: jest.fn().mockResolvedValue(true),
      } as any,
      failures as any,
    );
    const create = jest
      .spyOn(service, 'createAutoEntry')
      .mockResolvedValue({ id: 1 } as any);
    return { service, create, db, failures };
  };

  const base = { expense_id: 7, organization_id: 1, store_id: 3, amount: 120000 };
  const balanced = (lines: any[]) =>
    lines.reduce((s, l) => s + l.debit_amount, 0) ===
    lines.reduce((s, l) => s + l.credit_amount, 0);

  it('gasto aprobado: débito a la cuenta de la categoría, crédito a proveedores', async () => {
    const { service, create, db } = build('513530');
    await service.onExpenseApproved(base);
    const { lines } = create.mock.calls[0][0] as any;
    expect(db.expenses.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 7, organization_id: 1, store_id: 3 } }),
    );
    expect(lines[0]).toMatchObject({ account_code: '513530', debit_amount: 120000 });
    expect(lines[1]).toMatchObject({ account_code: '220505', credit_amount: 120000 });
    expect(balanced(lines)).toBe(true);
  });

  it('sin cuenta en la categoría usa el mapeo por defecto (auxiliar 519595)', async () => {
    const { service, create } = build(null);
    await service.onExpenseApproved(base);
    const { lines } = create.mock.calls[0][0] as any;
    expect(lines[0]).toMatchObject({ account_code: '519595', debit_amount: 120000 });
  });

  it.each([
    ['de agrupación', '5135'],
    ['de otra clase (ingreso)', '413505'],
    ['que ya no existe en el PUC', '519999'],
  ])('cuenta de categoría %s: el asiento cae al mapeo y no se pierde', async (_c, code) => {
    const { service, create } = build(code);
    await service.onExpenseApproved(base);
    const { lines } = create.mock.calls[0][0] as any;
    expect(lines[0].account_code).toBe('519595');
    expect(balanced(lines)).toBe(true);
  });

  it('cancelación y reembolso reversan contra la misma cuenta de la categoría', async () => {
    const cancelled = build('513530');
    await cancelled.service.onExpenseCancelled(base);
    const c = (cancelled.create.mock.calls[0][0] as any).lines;
    expect(c[1]).toMatchObject({ account_code: '513530', credit_amount: 120000 });
    expect(balanced(c)).toBe(true);

    const refunded = build('513530');
    await refunded.service.onExpenseRefunded(base);
    const refundLines = (refunded.create.mock.calls[0][0] as any).lines;
    expect(refundLines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ account_code: '513530', credit_amount: 120000 }),
      ]),
    );
    expect(balanced(refundLines)).toBe(true);
  });

  it('r2 H2: aprobación + pago + reintegro dejan en cero el gasto, proveedores y caja', async () => {
    const { service, create } = build('513530');
    await service.onExpenseApproved(base);
    await service.onExpensePaid(base);
    await service.onExpenseRefunded(base);
    // One entry per source: createAutoEntry dedups by (source_type, source_id).
    const sources = create.mock.calls.map((c) => (c[0] as any).source_type);
    expect(sources).toEqual(['expense.approved', 'expense.paid', 'expense.refunded']);
    const net: Record<string, number> = {};
    for (const call of create.mock.calls) {
      for (const l of (call[0] as any).lines.filter(Boolean)) {
        net[l.account_code] = (net[l.account_code] ?? 0) + l.debit_amount - l.credit_amount;
      }
    }
    for (const [code, balance] of Object.entries(net)) {
      expect({ code, balance }).toEqual({ code, balance: 0 });
    }
    expect(Object.keys(net)).toEqual(expect.arrayContaining(['513530', '220505']));
  });

  it('H2: la cancelación acredita la cuenta donde se causó el gasto aunque la categoría cambió después', async () => {
    // Aprobado sin cuenta en la categoría (DR 519595); luego la categoría pasa a 513530.
    const { service, create, db } = build('513530', { '519595': 120000 });
    await service.onExpenseCancelled(base);
    const lines = (create.mock.calls[0][0] as any).lines;
    expect(lines[1]).toMatchObject({ account_code: '519595', credit_amount: 120000 });
    expect(lines).toHaveLength(2);
    expect(balanced(lines)).toBe(true);
    expect(db.accounting_entry_lines.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          debit_amount: { gt: 0 },
          entry: expect.objectContaining({
            source_type: 'expense.approved',
            source_id: 7,
            status: { not: 'voided' },
          }),
        }),
      }),
    );
  });

  it('H2: el reembolso reversa el débito en la cuenta original, no en la nueva de la categoría', async () => {
    const { service, create } = build('513530', { '519595': 120000 });
    await service.onExpenseRefunded(base);
    expect(create).toHaveBeenCalledTimes(1);
    const refundLines = (create.mock.calls[0][0] as any).lines;
    const expenseLines = refundLines.filter((l: any) => l.account_code.startsWith('5'));
    expect(expenseLines).toEqual([
      expect.objectContaining({ account_code: '519595', credit_amount: 120000, debit_amount: 0 }),
    ]);
    expect(balanced(refundLines)).toBe(true);
  });

  it('H3: una cuenta que solo existe en la entidad de otra tienda cae al mapeo y el gasto no queda sin asiento', async () => {
    // 519530 existe en la entidad 20 (tienda A); el gasto es de la tienda B (entidad 10).
    const { service, create } = build('519530');
    await service.onExpenseApproved(base);
    const { lines } = create.mock.calls[0][0] as any;
    expect(lines[0]).toMatchObject({ account_code: '519595', debit_amount: 120000 });
    expect(balanced(lines)).toBe(true);
  });

  it('r3 H6: si la cuenta de la categoría no existe en la entidad de esta tienda, deja un aviso en la bandeja', async () => {
    // 519530 only exists in sibling entity 20 (category shared by the org).
    const { service, create, failures } = build('519530');
    await service.onExpenseApproved(base);
    const { lines } = create.mock.calls[0][0] as any;
    expect(lines[0]).toMatchObject({ account_code: '519595', debit_amount: 120000 });
    expect(failures.recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({
        organization_id: 1,
        store_id: 3,
        source_type: 'expense.approved.expense.fallback',
        source_id: 7,
        cause: 'DETECTED_ENTITY_ACCOUNT_FALLBACK',
        detail: expect.stringContaining('519530'),
      }),
    );
  });

  it('r3 H6: con la cuenta de la categoría válida no hay aviso', async () => {
    const { service, failures } = build('513530');
    await service.onExpenseApproved(base);
    expect(failures.recordSkip).not.toHaveBeenCalled();
  });
  /**
   * r8 H3 — Como contador de la plataforma, quiero que el documento soporte
   * que apruebo no tome la cuenta de la categoría de gasto de otra
   * organización cuyo gasto tenga el mismo id.
   */
  describe('lectura del gasto dentro de la organización (r8 H3)', () => {
    const rows = [
      // Expense #7 of ANOTHER organization (2), category on 513530.
      { id: 7, organization_id: 2, store_id: 9, expense_categories: { account_code: '513530' } },
    ];
    const scoped = (db: any) =>
      db.expenses.findFirst.mockImplementation(async ({ where }: any) =>
        rows.find(
          (r) =>
            r.id === where.id &&
            (!('organization_id' in where) || r.organization_id === where.organization_id) &&
            (!('store_id' in where) || r.store_id === where.store_id),
        ) ?? null,
      );

    it('choque de ids: el gasto #7 de otra organización no presta su categoría', async () => {
      const { service, create, db } = build(null);
      scoped(db);
      await service.onExpenseApproved({ ...base, organization_id: 1 });
      expect(db.expenses.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 7, organization_id: 1, store_id: 3 },
        }),
      );
      const lines = create.mock.calls[0][0].lines as any[];
      expect(lines.map((l) => l.account_code)).not.toContain('513530');
      expect(lines.find((l) => l.debit_amount > 0).account_code).toBe(
        DEFAULT_ACCOUNT_MAPPINGS['expense.approved.expense'].code,
      );
    });

    it('documento soporte de la plataforma: no busca una categoría por su id', async () => {
      const { service, create, db } = build(null);
      scoped(db);
      await service.onExpenseApproved({
        expense_id: 7,
        organization_id: 2,
        amount: 50000,
        expense_kind: 'vendor_support_document',
      });
      expect(db.expenses.findFirst).not.toHaveBeenCalled();
      const lines = create.mock.calls[0][0].lines as any[];
      expect(lines.map((l) => l.account_code)).not.toContain('513530');
    });

    /**
     * r9 H3 — Como superadmin, quiero que el asiento del documento soporte de
     * la plataforma use la cuenta que elegí y que el documento muestra; si
     * ya no sirve (agrupación, otra clase), va al mapeo con aviso.
     */
    it('r9 H3: el documento soporte contabiliza el gasto en su propia cuenta', async () => {
      const { service, create, db } = build(null);
      scoped(db);
      db.vendor_support_documents.findFirst.mockResolvedValue({ account_code: '513530', id: 7, total: 109000 });
      await service.onExpenseApproved({
        expense_id: 7,
        organization_id: 2,
        amount: 50000,
        expense_kind: 'vendor_support_document',
      });
      expect(db.vendor_support_documents.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 7, organization_id: 2 } }),
      );
      const lines = create.mock.calls[0][0].lines as any[];
      expect(lines.find((l) => l.debit_amount > 0).account_code).toBe('513530');
      expect(balanced(lines)).toBe(true);
    });

    it('QUI-1377: separa el IVA descontable y las retenciones, y cuadra', async () => {
      const { service, create, db } = build(null);
      scoped(db);
      db.vendor_support_documents.findFirst.mockResolvedValue({ account_code: '513530', id: 7, total: 109000 });
      await service.onExpenseApproved({
        expense_id: 7,
        organization_id: 2,
        amount: 119000,
        expense_kind: 'vendor_support_document',
        support_document: {
          tax_amount: 19000,
          withholding_breakdown: [
            {
              withholding_type: 'retefuente',
              concept_code: 'HON',
              rate: 0.1,
              base: 100000,
              amount: 10000,
              role: 'practiced',
              account_role: 'withholding.practiced.retefuente_payable',
              account_code: null,
            },
          ],
        },
      });
      const lines = create.mock.calls[0][0].lines as any[];
      expect(lines[0]).toMatchObject({ account_code: '513530', debit_amount: 100000 });
      expect(lines[1]).toMatchObject({ credit_amount: 109000 });
      expect(lines[2]).toMatchObject({
        account_code: DEFAULT_ACCOUNT_MAPPINGS['support_document.accepted.vat_deductible'].code,
        debit_amount: 19000,
      });
      expect(lines[3]).toMatchObject({ credit_amount: 10000 });
      expect(balanced(lines)).toBe(true);
    });

    it('QUI-1377: anular invierte el asiento de la aprobación', async () => {
      const { service, create, db } = build(null);
      db.accounting_entry_lines.findMany.mockResolvedValue([
        { debit_amount: 100000, credit_amount: 0, account: { code: '513530' } },
        { debit_amount: 19000, credit_amount: 0, account: { code: '240810' } },
        { debit_amount: 0, credit_amount: 109000, account: { code: '220505' } },
        { debit_amount: 0, credit_amount: 10000, account: { code: '236515' } },
      ] as any);
      db.vendor_support_documents.findFirst.mockResolvedValue({ id: 7, status: 'void', total: 119000 } as any);
      await service.onExpenseCancelled({
        expense_id: 7,
        organization_id: 2,
        amount: 119000,
        expense_kind: 'vendor_support_document',
      });
      const lines = create.mock.calls[0][0].lines as any[];
      expect(lines.map((l) => [l.account_code, l.debit_amount, l.credit_amount])).toEqual([
        ['220505', 109000, 0],
        ['236515', 10000, 0],
        ['513530', 0, 100000],
        ['240810', 0, 19000],
      ]);
      expect(balanced(lines)).toBe(true);
    });

    describe('QUI-1377: anulado mientras se contabilizaba o ya pagado', () => {
      const doc_event = {
        expense_id: 7,
        organization_id: 2,
        amount: 109000,
        expense_kind: 'vendor_support_document' as const,
      };
      /** Cada asiento original con sus dos lados, por `source_type`. */
      const LEDGER: Record<string, { debit: [string, number]; credit: [string, number] }> = {
        'vendor_support_document.approved': { debit: ['513530', 109000], credit: ['220505', 109000] },
        'vendor_support_document.paid': { debit: ['220505', 109000], credit: ['110505', 109000] },
      };
      const withStatus = (status: string, ledger = LEDGER) => {
        const context = build(null);
        scoped(context.db);
        context.db.vendor_support_documents.findFirst.mockResolvedValue({
          id: 7,
          total: 109000,
          account_code: '513530',
          status,
          vendor_name: 'Proveedor SAS',
          vendor_nit: '900123456',
          vendor_nit_dv: '8',
          vendor_document_type: '31',
        } as any);
        context.db.accounting_entry_lines.findMany.mockImplementation((async ({ where }: any) => {
          const found = ledger[where.entry.source_type];
          if (!found) return [];
          return (['debit', 'credit'] as const).map((side) => {
            const [code, amount] = found[side];
            return {
              debit_amount: side === 'debit' ? amount : 0,
              credit_amount: side === 'credit' ? amount : 0,
              third_party_id: null,
              third_party_type: 'supplier',
              third_party_name: 'Proveedor SAS',
              third_party_tax_id: '900123456',
              third_party_dv: '8',
              third_party_document_type: 'NIT',
              account: { code },
            };
          });
        }) as any);
        const posted = () =>
          context.create.mock.calls.map(([event]: any) => event.source_type);
        return { ...context, posted };
      };

      it('la aprobación que entra después de anular se reversa sola', async () => {
        const { service, posted, create } = withStatus('void');
        await service.onExpenseApproved(doc_event);
        expect(posted()).toEqual(['vendor_support_document.approved', 'vendor_support_document.voided']);
        // El reintento necesita saber de qué documento es el asiento.
        expect(create.mock.calls[0][0]).toMatchObject({ expense_kind: 'vendor_support_document' });
      });

      it('sin anular no reversa nada', async () => {
        const { service, posted } = withStatus('approved');
        await service.onExpenseApproved(doc_event);
        expect(posted()).toEqual(['vendor_support_document.approved']);
      });

      it('el pago que entra después de anular reversa solo el pago', async () => {
        const { service, posted } = withStatus('void');
        await service.onExpensePaid(doc_event);
        expect(posted()).toEqual(['vendor_support_document.paid', 'vendor_support_document.payment_voided']);
      });

      it('anular uno pagado devuelve la compra y el pago a sus cuentas', async () => {
        const { service, create, posted } = withStatus('void');
        await service.onExpenseCancelled({ ...doc_event, support_document_paid: true });
        expect(posted()).toEqual(['vendor_support_document.voided', 'vendor_support_document.payment_voided']);
        const payment = (create.mock.calls[1][0] as any).lines;
        expect(payment.map((l: any) => [l.account_code, l.debit_amount, l.credit_amount])).toEqual([
          ['110505', 109000, 0],
          ['220505', 0, 109000],
        ]);
      });

      it('QUI-1381: si lo anuló una nota de ajuste, el pago que entra tarde no se reversa', async () => {
        const { service, posted, db } = withStatus('void');
        db.fiscal_transmissions.findMany.mockResolvedValue([
          {
            id: 91,
            source_type: 'vendor_support_adjustment',
            source_id: 7,
            transmission_status: 'accepted',
            provider_response: { environment: 'production' },
            evidences: [{ id: 1, metadata: { kind: 'vendor_support_adjustment' } }],
          },
        ]);
        await service.onExpensePaid(doc_event);
        expect(posted()).toEqual(['vendor_support_document.paid']);
      });

      it.each([
        [false, '220505'],
        [true, '133005'],
      ])('QUI-1381: la nota de ajuste baja la compra (pagada: %s) contra %s', async (paid, code) => {
        const { service, create } = withStatus('approved');
        await service.onSupportDocumentAdjusted({
          adjustment_id: 91,
          document_id: 7,
          organization_id: 2,
          note_number: 'NASV1',
          issue_date: '2026-12-31',
          subtotal: 9000,
          tax_amount: 0,
          withholdings: [],
          paid,
        });
        const event = create.mock.calls[0][0] as any;
        expect(event).toMatchObject({
          source_type: 'vendor_support_document.adjusted',
          source_id: 91,
        });
        expect(event.lines).toEqual([
          expect.objectContaining({
            account_code: code,
            debit_amount: 9000,
            third_party: expect.objectContaining({ tax_id: '900123456' }),
          }),
          expect.objectContaining({ account_code: '513530', credit_amount: 9000 }),
        ]);
      });

      it.each([
        ['abierto: la fecha de la nota', null, null, new Date('2026-12-31T00:00:00.000Z')],
        ['cerrado: la fecha de hoy', { id: 3, name: '2026-12' }, null, undefined],
        ['en un año cerrado: la fecha de hoy', null, { id: 4, period_year: 2026 }, undefined],
      ])('QUI-1381: confirmada en otro mes, con el suyo %s', async (_name, period, year, expected) => {
        const { service, create, db } = withStatus('approved');
        Object.assign(db, {
          fiscal_periods: { findFirst: jest.fn().mockResolvedValue(period) },
          fiscal_close_sessions: { findFirst: jest.fn().mockResolvedValue(year) },
        });
        await service.onSupportDocumentAdjusted({
          adjustment_id: 91,
          document_id: 7,
          organization_id: 2,
          note_number: 'NASV1',
          issue_date: '2026-12-31',
          subtotal: 9000,
          tax_amount: 0,
          withholdings: [],
          paid: false,
        });
        expect((create.mock.calls[0][0] as any).entry_date).toEqual(expected);
      });

      it('la compra, el pago y sus reversos llevan al proveedor', async () => {
        const { service, create } = withStatus('void');
        await service.onExpenseApproved(doc_event);
        await service.onExpensePaid(doc_event);
        const lines = create.mock.calls.flatMap(([event]: any) => event.lines);
        expect(create).toHaveBeenCalledTimes(4);
        for (const line of lines) {
          expect(line.third_party).toEqual({
            id: null,
            type: 'supplier',
            name: 'Proveedor SAS',
            tax_id: '900123456',
            dv: '8',
            document_type: 'NIT',
          });
        }
      });

      it('el reverso saca el saldo de quien lo tenía, no del proveedor actual', async () => {
        const { service, create, db } = withStatus('void');
        db.vendor_support_documents.findFirst.mockResolvedValue({
          id: 7,
          total: 109000,
          status: 'void',
          vendor_name: 'Proveedor B',
          vendor_nit: '800197268',
          vendor_nit_dv: '4',
          vendor_document_type: '31',
        } as any);
        await service.onExpenseCancelled(doc_event);
        const [event] = create.mock.calls[0] as any;
        expect(event.lines).toHaveLength(2);
        for (const line of event.lines) {
          expect(line.third_party.tax_id).toBe('900123456');
        }
      });

      it('si el proveedor se corrigió mientras se contabilizaba, el asiento queda en el nuevo', async () => {
        const { service, db } = withStatus('approved');
        const stored = await db.vendor_support_documents.findFirst();
        db.vendor_support_documents.findFirst.mockImplementation(async () => ({
          ...stored,
          // El candado de la corrección ya pasó cuando se vuelve a leer.
          ...((db as any).$executeRaw.mock.calls.length && {
            vendor_name: 'Proveedor B',
            vendor_nit: '800197268',
            vendor_nit_dv: '4',
          }),
        }));
        await service.onExpenseApproved(doc_event);
        expect((db.accounting_entry_lines as any).updateMany).toHaveBeenCalledWith({
          where: { entry_id: { in: [1] } },
          data: expect.objectContaining({
            third_party_name: 'Proveedor B',
            third_party_tax_id: '800197268',
          }),
        });
      });

      it('un gasto de tienda con el mismo id no se reversa', async () => {
        // Solo hay un asiento `expense.approved` con ese id y es de una tienda.
        const { service, posted, db } = withStatus('void', {});
        await service.onExpenseCancelled(doc_event);
        expect(posted()).toEqual([]);
        const legacy = db.accounting_entry_lines.findMany.mock.calls
          .map(([args]: any) => args.where.entry)
          .filter((entry: any) => entry.source_type === 'expense.approved');
        expect(legacy.length).toBeGreaterThan(0);
        for (const entry of legacy) {
          expect(entry.store_id).toBeNull();
          expect(Number(entry.total_debit)).toBe(109000);
        }
      });

      it('uno contabilizado antes del cambio también se reversa', async () => {
        const { service, posted } = withStatus('void', {
          'expense.approved': LEDGER['vendor_support_document.approved'],
        });
        await service.onExpenseCancelled(doc_event);
        expect(posted()).toEqual(['vendor_support_document.voided']);
      });

      it('un gasto normal no consulta documentos soporte', async () => {
        const { service, db, posted } = withStatus('void');
        await service.onExpensePaid({ ...doc_event, expense_kind: undefined });
        expect(posted()).toEqual(['expense.paid']);
        expect(db.vendor_support_documents.findFirst).not.toHaveBeenCalled();
      });
    });

    it('r9 H3: cuenta del documento de agrupación → mapeo con aviso', async () => {
      const { service, create, db, failures } = build(null);
      scoped(db);
      db.vendor_support_documents.findFirst.mockResolvedValue({ account_code: '5135', id: 7, total: 109000 });
      await service.onExpenseApproved({
        expense_id: 7,
        organization_id: 2,
        amount: 50000,
        expense_kind: 'vendor_support_document',
      });
      const lines = create.mock.calls[0][0].lines as any[];
      expect(lines.find((l) => l.debit_amount > 0).account_code).toBe(
        DEFAULT_ACCOUNT_MAPPINGS['expense.approved.expense'].code,
      );
      expect(failures.recordSkip).toHaveBeenCalledWith(
        expect.objectContaining({ cause: 'DETECTED_ENTITY_ACCOUNT_FALLBACK', source_id: 7 }),
      );
    });
  });

  /**
   * r9 H2 — Como contador de una organización con dos tiendas, quiero que una
   * categoría de gasto con 513530 «Energía Eléctrica» no contabilice en la
   * 513530 que otra tienda creó o importó después con otro significado: el
   * número ya no identifica una sola cuenta en mi organización, así que la
   * línea va al mapeo y me queda un aviso en la bandeja para corregirla.
   */
  it('r9 H2: si otro plan de la organización da otro nombre al código, cae al mapeo con aviso', async () => {
    const later = {
      code: '513530',
      name: 'Gastos de Representación',
      is_active: true,
      accepts_entries: true,
      accounting_entity_id: 20,
    };
    const { service, create, failures } = build('513530', {}, [later]);
    await service.onExpenseApproved(base);
    const { lines } = create.mock.calls[0][0] as any;
    expect(lines[0]).toMatchObject({ account_code: '519595', debit_amount: 120000 });
    expect(balanced(lines)).toBe(true);
    expect(failures.recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: 'DETECTED_ENTITY_ACCOUNT_FALLBACK',
        source_id: 7,
        detail: expect.stringContaining('significa cosas distintas en los planes de tu organización'),
      }),
    );
    const detail: string = failures.recordSkip.mock.calls[0][0].detail;
    expect(detail).toContain('«Energía Eléctrica»');
    expect(detail).toContain('«Gastos de Representación»');
  });

  it('r9 H2: el mismo nombre en todos los planes (sin tildes ni mayúsculas) sigue en la cuenta de la categoría', async () => {
    const same = {
      code: '513530',
      name: 'ENERGIA  electrica',
      is_active: true,
      accepts_entries: true,
      accounting_entity_id: 20,
    };
    const { service, create, failures } = build('513530', {}, [same]);
    await service.onExpenseApproved(base);
    const { lines } = create.mock.calls[0][0] as any;
    expect(lines[0]).toMatchObject({ account_code: '513530', debit_amount: 120000 });
    expect(failures.recordSkip).not.toHaveBeenCalled();
  });

  it('r9 H2: la reversa del remanente sin mayor también valida el significado en la organización', async () => {
    const later = {
      code: '513530',
      name: 'Gastos de Representación',
      is_active: true,
      accepts_entries: true,
      accounting_entity_id: 20,
    };
    const { service, create } = build('513530', {}, [later]);
    await service.onExpenseCancelled(base);
    const c = (create.mock.calls[0][0] as any).lines;
    expect(c[1]).toMatchObject({ account_code: '519595', credit_amount: 120000 });
    expect(balanced(c)).toBe(true);
  });

  // QUI-1423 — el pago sale de la cuenta de donde salió el dinero.
  it.each([
    ['sin medio (como siempre)', {}, '110505'],
    ['caja', { payment_source: 'cash' }, '110505'],
    ['banco sin cuentas registradas', { payment_source: 'bank' }, '111005'],
    ['otro medio', { payment_source: 'other' }, '138095'],
  ])('gasto pagado con %s: acredita %s', async (_c, origin, code) => {
    const { service, create } = build(null);
    await service.onExpensePaid({ ...base, ...origin });
    const { lines } = create.mock.calls[0][0] as any;
    expect(lines[1]).toMatchObject({ account_code: code, credit_amount: 120000 });
    expect(balanced(lines)).toBe(true);
  });

  it('gasto pagado desde una cuenta bancaria: acredita la cuenta de ese banco', async () => {
    const { service, create } = build(null);
    jest.spyOn(service as any, 'resolveBankAccountChartCode').mockResolvedValue('111010');
    await service.onExpensePaid({ ...base, payment_source: 'bank', bank_account_id: 5 });
    const { lines } = create.mock.calls[0][0] as any;
    expect(lines[1]).toMatchObject({ account_code: '111010', credit_amount: 120000 });
  });

  it('reembolso: el dinero vuelve a la cuenta que acreditó el pago', async () => {
    const { service, create } = build(null);
    jest
      .spyOn(service as any, 'postedLedger')
      .mockImplementation(async (_o: any, where: any) =>
        where.source_type === 'expense.paid' ? new Map([['111010', 120000]]) : new Map(),
      );
    await service.onExpenseRefunded({ ...base, payment_source: 'bank', bank_account_id: 5 });
    const { lines } = create.mock.calls[0][0] as any;
    expect(lines[0]).toMatchObject({ account_code: '111010', debit_amount: 120000 });
    expect(balanced(lines)).toBe(true);
  });
});
