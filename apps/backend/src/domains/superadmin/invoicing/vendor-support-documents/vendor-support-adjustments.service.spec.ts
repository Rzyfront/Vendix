import { Prisma } from '@prisma/client';

import {
  SUPPORT_DOCUMENT_ENTRIES,
  supportAdjustmentLines,
} from '../../../store/accounting/auto-entries/support-document-entry';
import { VendorSupportAdjustmentsService } from './vendor-support-adjustments.service';
import { VendorSupportDocumentsService } from './vendor-support-documents.service';
import { VendorSupportFiscalService } from './vendor-support-fiscal.service';

const D = (value: Prisma.Decimal.Value) => new Prisma.Decimal(value);

/**
 * QUI-1381 — Como súper administrador, quiero anular o corregir con una nota de
 * ajuste un documento soporte que la DIAN ya aceptó. La DIAN es siempre un doble.
 */
describe('VendorSupportAdjustmentsService (QUI-1381)', () => {
  const OLD = new Date(Date.now() - 10 * 60 * 1000);
  const PLATFORM = { organization_id: 1, accounting_entity_id: 5 };
  const withholding = (type: string, base: number, rate: number) => ({
    withholding_type: type,
    concept_code: type.toUpperCase(),
    name: type,
    concept_id: 3,
    rate,
    base,
    amount: D(base).times(rate).toDecimalPlaces(2).toNumber(),
    role: 'practiced',
    account_role: `withholding.practiced.${type}_payable`,
  });
  const document = {
    id: 7,
    organization_id: 1,
    status: 'approved',
    vendor_name: 'Proveedor SAS',
    vendor_nit: '900123456',
    vendor_nit_dv: '8',
    vendor_document_type: '31',
    vendor_person_type: '1',
    vendor_country_code: 'CO',
    vendor_department_code: '05',
    vendor_city_code: '05001',
    vendor_city_name: 'MEDELLÍN',
    vendor_address: 'Calle 10 # 20-30',
    invoice_number: 'CC-1',
    issue_date: new Date('2026-06-01T00:00:00Z'),
    created_at: new Date('2026-06-01T15:00:00Z'),
    updated_at: OLD,
    currency: 'COP',
    description: null,
    items: [
      { description: 'Asesoría', quantity: 2, unit_price: 30000.55 },
      { description: 'Visita', quantity: 1, unit_price: 40000 },
    ],
    tax_rate: D(19),
    subtotal: D('100001.10'),
    tax_amount: D('19000.21'),
    total: D('119001.31'),
    withholdings: [
      withholding('retefuente', 100001.1, 0.1),
      withholding('reteiva', 19000.21, 0.15),
    ],
    withholding_amount: D('12850.14'),
    payment_form: '1',
    payment_means_code: '47',
    due_date: null,
    account_code: '513530',
    approved_journal_entry_id: 500,
    paid_journal_entry_id: null,
  };
  const accepted = (env = 'production', cuds = 'CUDS-NOTA') => ({
    success: true,
    cuds,
    tracking_id: cuds,
    xml_document: '<xml/>',
    qr_code: 'qr',
    message: 'ok',
    provider_data: { environment: env, dian_status_code: '00' },
  });
  const rejected = {
    success: false,
    cuds: 'CUDS-NOTA',
    message: 'Regla NSBG04: el CUDS no existe',
    provider_data: {
      environment: 'production',
      dian_status_code: '99',
      dian_errors: [{ message: 'NSBG04' }],
    },
  };
  const no_answer = {
    success: false,
    cuds: 'CUDS-NOTA',
    message: 'sin respuesta',
    provider_data: { environment: 'production', timed_out: true },
  };

  const build = (
    over: {
      doc?: object;
      series?: object | null;
      config_environment?: string;
      original_environment?: string;
      enabled?: boolean;
      /** Fecha del asiento cuando el mes de la nota ya se cerró. */
      entry_date?: string;
    } = {},
  ) => {
    const env = over.original_environment ?? 'production';
    let doc: any = { ...document, ...over.doc };
    let next_id = 100;
    const transmissions: any[] = [
      {
        id: 90,
        organization_id: 1,
        source_type: 'vendor_support_document',
        source_id: 7,
        document_number: 'DS100',
        cuds: 'CUDS-ORIGINAL',
        transmission_status: 'accepted',
        dian_status: 'accepted',
        provider_response: { environment: env },
        retry_count: 0,
        evidences: [],
      },
    ];
    const entries: any[] = [
      { id: 500, source_type: 'vendor_support_document.approved', source_id: 7 },
      ...(doc.status === 'paid'
        ? [{ id: 501, source_type: 'vendor_support_document.paid', source_id: 7 }]
        : []),
    ];
    const net = D(doc.total).minus(doc.withholding_amount);
    const line = (code: string, description: string, debit: any, credit: any) => ({
      description,
      debit_amount: D(debit),
      credit_amount: D(credit),
      account: { code, name: description },
    });
    const approval_lines = [
      line('513530', 'Expense', doc.subtotal, 0),
      line('220505', 'Accounts Payable', 0, net),
      line('240810', 'Deductible VAT', doc.tax_amount, 0),
      ...doc.withholdings.map((w: any, i: number) =>
        line(`2365${i}`, `Retención ${w.concept_code}`, 0, w.amount),
      ),
    ];
    const series: any =
      over.series === null
        ? null
        : { id: 60, prefix: 'NASV', current_number: 0, range_from: 1, range_to: 9999, ...over.series };
    const patch = (row: any, { retry_count, ...data }: any) =>
      Object.assign(row, data, retry_count && { retry_count: row.retry_count + 1 });
    const db: any = {
      $executeRaw: jest.fn(),
      platform_settings: {
        findUnique: jest.fn(async () => ({
          value: { is_enabled: over.enabled ?? true, dian_configuration_id: 9 },
        })),
      },
      dian_configurations: {
        findUnique: jest.fn(async () => ({
          id: 9,
          environment: over.config_environment ?? 'production',
        })),
      },
      vendor_support_documents: {
        findFirst: jest.fn(async () => ({ ...doc })),
        update: jest.fn(async ({ data }: any) => (doc = { ...doc, ...data })),
        updateMany: jest.fn(async ({ where, data }: any) => {
          if (where.status !== doc.status) return { count: 0 };
          doc = { ...doc, ...data };
          return { count: 1 };
        }),
      },
      fiscal_transmissions: {
        findFirst: jest.fn(async ({ where }: any) =>
          transmissions.find((t) => t.source_type === where.source_type) ?? null,
        ),
        findMany: jest.fn(async ({ where }: any) =>
          transmissions
            .filter((t) => t.source_type === where.source_type)
            .map((t) => ({ ...t })),
        ),
        create: jest.fn(async ({ data }: any) => {
          const row = { id: next_id++, retry_count: 0, updated_at: new Date(), evidences: [], ...data };
          transmissions.push(row);
          return { ...row };
        }),
        update: jest.fn(async ({ where, data }: any) => ({
          ...patch(transmissions.find((t) => t.id === where.id), data),
        })),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const row = transmissions.find((t) => t.id === where.id);
          if (!(row.updated_at < where.updated_at.lt)) return { count: 0 };
          patch(row, data);
          return { count: 1 };
        }),
      },
      fiscal_evidences: {
        createMany: jest.fn(),
        create: jest.fn(async ({ data }: any) => {
          const row = { id: next_id++, ...data };
          transmissions
            .find((t) => t.id === data.fiscal_transmission_id)
            .evidences.push(row);
          return row;
        }),
        update: jest.fn(async ({ where, data }: any) =>
          Object.assign(
            transmissions.flatMap((t) => t.evidences).find((e) => e.id === where.id),
            data,
          ),
        ),
      },
      invoice_resolutions: {
        findFirst: jest.fn(async () => series),
        update: jest.fn(async ({ data }: any) => Object.assign(series, data)),
      },
      accounting_entries: {
        findFirst: jest.fn(async ({ where }: any) =>
          entries.find(
            (e) => e.source_type === where.source_type && e.source_id === where.source_id,
          ) ?? null,
        ),
        findMany: jest.fn(async ({ where }: any) =>
          entries.filter(
            (e) =>
              e.source_type === where.source_type && where.source_id.in.includes(e.source_id),
          ),
        ),
      },
      accounting_entry_lines: { findMany: jest.fn(async () => approval_lines) },
      tax_declaration_drafts: { findMany: jest.fn(async (_args: any): Promise<any[]> => []) },
    };
    db.$transaction = jest.fn((work: any) => work(db));
    /** Los libros: cada asiento de nota, con las líneas que arma el motor. */
    const books: any[] = [];
    const emitAsync = jest.fn(async (name: string, payload: any) => {
      if (name === 'vendor_support_document.adjusted') {
        entries.push({ id: next_id++, source_type: name, source_id: payload.adjustment_id, entry_date: new Date(over.entry_date ?? payload.issue_date) });
        books.push(
          ...supportAdjustmentLines(approval_lines, payload).map((l) => ({
            code: l.role === 'counterpart' && payload.paid ? '133005' : l.line.account.code,
            value: l.debit.minus(l.credit),
          })),
        );
      }
      if (name === 'expense.paid') entries.push({ id: 501, source_type: SUPPORT_DOCUMENT_ENTRIES.paid.source_type, source_id: 7 });
      return [];
    });
    const dian = {
      sendSupportAdjustmentNote: jest.fn(async (_data: any): Promise<any> => accepted(env)),
      checkStatus: jest.fn(async () => ({ status: 'pending' })),
    };
    const prisma: any = { withoutScope: () => db };
    const org: any = {
      requirePlatformContext: async () => PLATFORM,
      getPlatformContext: async () => PLATFORM,
    };
    const service = new VendorSupportAdjustmentsService(
      prisma,
      org,
      new VendorSupportFiscalService(prisma, org, dian as any),
      dian as any,
      { emitAsync } as any,
    );
    const documents = new VendorSupportDocumentsService(prisma, org, {} as any, { emitAsync } as any);
    const send = async (dto: any = VOID) =>
      service.send(7, { version: (await service.overview(7)).version, ...dto }, 4);
    /** Saldo de cada cuenta: la aprobación más lo que movieron las notas. */
    const balance = () => {
      const total: Record<string, number> = {};
      const add = (code: string, value: Prisma.Decimal) =>
        (total[code] = D(total[code] ?? 0).plus(value).toNumber());
      approval_lines.forEach((l) => add(l.account.code, l.debit_amount.minus(l.credit_amount)));
      books.forEach((l) => add(l.code, l.value));
      return total;
    };
    return {
      service, documents, dian, db, emitAsync, transmissions, entries, send, balance, series,
      doc: () => doc,
      sent: () => dian.sendSupportAdjustmentNote.mock.calls.map(([data]) => data),
    };
  };
  const VOID = { type: 'void', reason: 'Compra que no se realizó' };
  const partial = (amount: number, index = 0) => ({
    type: 'partial',
    concept_code: '3',
    reason: 'Descuento acordado',
    lines: [{ index, amount }],
  });

  describe('anular', () => {
    it('al aceptarla la DIAN, el documento queda anulado y los libros en cero', async () => {
      const ctx = build();
      const result = await ctx.send();

      expect(ctx.sent()[0]).toMatchObject({
        invoice_number: 'NASV1',
        invoice_type: 'support_adjustment_note',
        note_concept_code: '2',
        original_invoice_number: 'DS100',
        original_invoice_cufe: 'CUDS-ORIGINAL',
        original_invoice_issue_date: '2026-06-01',
        subtotal_amount: '100001.10',
        tax_amount: '19000.21',
        total_amount: '119001.31',
        currency: 'COP',
        customer_tax_id: '900123456',
        support_seller: { resident: true },
      });
      expect(ctx.sent()[0].items).toHaveLength(2);
      expect(ctx.sent()[0].items[0]).toMatchObject({ quantity: '2', unit_price: '30000.55' });
      expect(ctx.doc().status).toBe('void');
      expect(ctx.transmissions[0].transmission_status).toBe('accepted');
      expect(ctx.transmissions[1]).toMatchObject({
        related_transmission_id: 90,
        document_type: 'support_adjustment_note',
      });
      expect(Object.values(ctx.balance())).toEqual([0, 0, 0, 0, 0]);
      expect(result.notes[0]).toMatchObject({ outcome: 'accepted', refund_due: null });
      expect(result.remaining.total).toBe('0.00');
    });

    it('uno ya pagado se anula y queda lo que el proveedor debe devolver', async () => {
      const ctx = build({ doc: { status: 'paid' } });
      expect((await ctx.service.preview(7, VOID as any)).refund_due).toBe('106151.17');
      const result = await ctx.send();
      expect(result.notes[0].refund_due).toBe('106151.17');
      expect(ctx.balance()['133005']).toBe(106151.17);
      expect(ctx.balance()['513530']).toBe(0);
      // La deuda con el proveedor ya la cerró el pago, no la nota.
      expect(ctx.balance()['220505']).toBe(-106151.17);
      expect(ctx.doc().status).toBe('void');
    });

    it('el asiento entero no se reversa otra vez', async () => {
      const ctx = build();
      await ctx.send();
      ctx.emitAsync.mockClear();
      await ctx.documents.void(7, 4);
      expect(ctx.emitAsync).not.toHaveBeenCalled();
    });
  });

  describe('corregir una parte', () => {
    it('baja solo lo ajustado, con su IVA y sus retenciones', async () => {
      const ctx = build();
      const result = await ctx.send(partial(10000));
      expect(ctx.sent()[0]).toMatchObject({
        note_concept_code: '3',
        subtotal_amount: '10000.00',
        tax_amount: '1900.00',
        taxes: [{ tax_rate: '19.00', taxable_amount: '10000.00', tax_amount: '1900.00' }],
        items: [{ quantity: '1', unit_price: '10000.00', total_amount: '11900.00' }],
      });
      expect(ctx.sent()[0].notes.length).toBeGreaterThanOrEqual(20);
      expect(result.notes[0]).toMatchObject({
        withholding_amount: '1285.00',
        net_amount: '10615.00',
      });
      expect(ctx.doc().status).toBe('approved');
      expect(ctx.balance()).toMatchObject({ '513530': 90001.1, '240810': 17100.21 });
    });

    it('varias correcciones y la anulación del resto dejan todo en cero, al centavo', async () => {
      const ctx = build();
      await ctx.send(partial(3333.33));
      await ctx.send(partial(1111.11, 1));
      await ctx.send(partial(0.07));
      await ctx.send();
      expect(ctx.sent().map((data) => data.invoice_number)).toEqual(['NASV1', 'NASV2', 'NASV3', 'NASV4']);
      expect(ctx.doc().status).toBe('void');
      expect(Object.values(ctx.balance())).toEqual([0, 0, 0, 0, 0]);
      const total = ctx.sent().reduce((sum, data) => sum.plus(data.total_amount), D(0));
      expect(total.toFixed(2)).toBe('119001.31');
    });

    it('nunca pasa de lo que queda del ítem', async () => {
      const ctx = build();
      await ctx.send(partial(39000, 1));
      await expect(ctx.send(partial(1000.01, 1))).rejects.toThrow(/solo quedan 1000.00/);
      expect(ctx.sent()).toHaveLength(1);
    });

    it.each([
      ['sin tipo de corrección', { ...partial(10), concept_code: undefined }, /qué estás corrigiendo/],
      ['sin valores', { ...partial(0) }, /cuánto se corrige/],
      ['ítem ajeno', partial(10, 9), /no es de este documento/],
      ['ítem repetido', { ...partial(1), lines: [{ index: 0, amount: 1 }, { index: 0, amount: 2 }] }, /repetido/],
      ['todo el documento', { ...partial(1), lines: [{ index: 0, amount: 60001.1 }, { index: 1, amount: 40000 }] }, /anularlo completo/],
    ])('no envía: %s', async (_name, dto, message) => {
      const ctx = build();
      await expect(ctx.send(dto)).rejects.toThrow(message);
      expect(ctx.transmissions).toHaveLength(1);
      expect(ctx.series.current_number).toBe(0);
    });

    it('un pago posterior descuenta lo que la nota ya bajó', async () => {
      const ctx = build();
      await ctx.send(partial(10000));
      await ctx.documents.markPaid(7, 4);
      const [, payload] = ctx.emitAsync.mock.calls.find(([name]) => name === 'expense.paid')!;
      expect(payload.amount).toBe(95536.17);
    });
  });

  it('pagar justo cuando la DIAN acepta la nota no la descuenta dos veces', async () => {
    const ctx = build();
    // El pago entra con la aceptación guardada y sin aplicar todavía.
    const docs = ctx.db.vendor_support_documents;
    let release!: () => void;
    const answer = new Promise<void>((resolve) => (release = resolve));
    ctx.dian.sendSupportAdjustmentNote.mockImplementationOnce(async () => {
      await answer;
      return accepted();
    });
    const sending = ctx.send(partial(10000));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const claim = docs.updateMany.getMockImplementation()!;
    docs.updateMany.mockImplementationOnce(async (args: any) => {
      const result = await claim(args);
      Object.assign(ctx.transmissions[1], {
        transmission_status: 'accepted',
        provider_response: { environment: 'production' },
      });
      return result;
    });
    await ctx.documents.markPaid(7, 4);
    release();
    const result = await sending;

    const [, payment] = ctx.emitAsync.mock.calls.find(([name]) => name === 'expense.paid')!;
    expect(payment.amount).toBe(106151.17);
    expect(result.notes[0].refund_due).toBe('10615.00');
    expect(ctx.balance()['133005']).toBe(10615);
    expect(ctx.balance()['220505']).toBe(-payment.amount);
  });

  describe('respuesta de la DIAN', () => {
    it('rechazada: se puede descartar y su número no se repite', async () => {
      const ctx = build();
      ctx.dian.sendSupportAdjustmentNote.mockResolvedValueOnce(rejected);
      const { notes } = await ctx.send();
      const discarded = await ctx.service.discard(7, notes[0].id);
      expect(discarded).toMatchObject({ open_note_id: null, blocked_reason: null });
      expect(discarded.notes[0].outcome).toBe('cancelled');
      // El cierre del mes cuenta «rechazada», «con error» y «pendiente».
      expect(ctx.transmissions[1].dian_status).toBe('not_applicable');
      expect(ctx.doc().status).toBe('approved');
      expect(ctx.emitAsync).not.toHaveBeenCalled();
      await ctx.send(partial(500));
      expect(ctx.sent().map((data) => data.invoice_number)).toEqual(['NASV1', 'NASV2']);
    });

    it.each([
      ['aceptada', () => accepted()],
      ['por confirmar', () => no_answer],
    ])('una %s no se descarta', async (_name, answer) => {
      const ctx = build();
      ctx.dian.sendSupportAdjustmentNote.mockResolvedValueOnce(answer());
      const { notes } = await ctx.send(partial(500));
      const before = ctx.transmissions[1].transmission_status;
      await expect(ctx.service.discard(7, notes[0].id)).rejects.toThrow(/Solo se puede descartar/);
      expect(ctx.transmissions[1].transmission_status).toBe(before);
    });

    it('por confirmar: avisa si el mes de la nota ya se declaró sin ella', async () => {
      const ctx = build();
      ctx.dian.sendSupportAdjustmentNote.mockResolvedValueOnce(no_answer);
      const { notes } = await ctx.send(partial(500));
      expect(notes[0].missed_declarations).toEqual([]);
      expect(notes[0].error_message).toContain('Confirmar con la DIAN');
      ctx.db.tax_declaration_drafts.findMany.mockResolvedValue([{ id: 3 }]);
      const { where } = ctx.db.tax_declaration_drafts.findMany.mock.calls.at(-1)[0];
      const day = new Date(`${notes[0].issue_date}T00:00:00.000Z`);
      expect(where).toMatchObject({
        accounting_entity_id: 5,
        declaration_type: { in: ['withholding', 'reteiva', 'vat'] },
        period_start: { lte: day },
        period_end: { gte: day },
        lines: { none: { source_type: 'vendor_support_adjustment', source_id: notes[0].id } },
      });
      expect((await ctx.service.overview(7)).notes[0].missed_declarations).toEqual([{ id: 3 }]);
      ctx.dian.checkStatus.mockResolvedValue({ status: 'accepted' });
      const confirmed = await ctx.service.confirm(7, notes[0].id, 4);
      expect(confirmed.notes[0]).toMatchObject({
        outcome: 'accepted',
        missed_declarations: [{ id: 3 }],
      });
    });

    it('rechazada: el original sigue vigente y se corrige con el mismo número', async () => {
      const ctx = build();
      ctx.dian.sendSupportAdjustmentNote.mockResolvedValueOnce(rejected);
      const first = await ctx.send();
      expect(first.notes[0]).toMatchObject({
        document_number: 'NASV1',
        outcome: 'rejected',
        error_message: expect.stringContaining('NSBG04'),
      });
      expect(ctx.doc().status).toBe('approved');
      expect(ctx.emitAsync).not.toHaveBeenCalled();
      expect(first.blocked_reason).toBeNull();

      const second = await ctx.send(partial(500));
      expect(ctx.sent().map((data) => data.invoice_number)).toEqual(['NASV1', 'NASV1']);
      expect(second.notes).toHaveLength(1);
      expect(second.notes[0]).toMatchObject({ outcome: 'accepted', type: 'partial' });
    });

    it('sin respuesta: no es aceptada ni rechazada y confirmar no la repite', async () => {
      const ctx = build();
      ctx.dian.sendSupportAdjustmentNote.mockResolvedValueOnce(no_answer);
      const result = await ctx.send();
      expect(result.notes[0].outcome).toBe('uncertain');
      expect(result.blocked_reason).toMatch(/Confírmala/);
      expect(ctx.doc().status).toBe('approved');
      await expect(ctx.send()).rejects.toThrow(/Confírmala/);

      ctx.dian.checkStatus.mockResolvedValue({ status: 'accepted' });
      const confirmed = await ctx.service.confirm(7, result.notes[0].id, 4);
      expect(confirmed.notes[0].outcome).toBe('accepted');
      expect(ctx.sent()).toHaveLength(1);
      expect(ctx.doc().status).toBe('void');
    });

    it('sin respuesta y la DIAN no la tiene: reenvía exactamente lo mismo', async () => {
      const ctx = build();
      ctx.dian.sendSupportAdjustmentNote.mockResolvedValueOnce(no_answer);
      const { notes } = await ctx.send();
      await ctx.service.confirm(7, notes[0].id, 4);
      expect(ctx.sent()[1]).toEqual(ctx.sent()[0]);
    });

    it('dos toques o dos equipos crean y envían una sola nota', async () => {
      const ctx = build();
      const { version } = await ctx.service.overview(7);
      let finish!: (value: any) => void;
      ctx.dian.sendSupportAdjustmentNote.mockReturnValueOnce(
        new Promise((resolve) => (finish = resolve)),
      );
      const first = ctx.service.send(7, { ...partial(500), version } as any, 4);
      await new Promise((resolve) => setTimeout(resolve, 20));
      await expect(
        ctx.service.send(7, { ...partial(500), version } as any, 5),
      ).rejects.toThrow(/enviándose/);
      finish(accepted());
      await first;
      await expect(
        ctx.service.send(7, { ...partial(500), version } as any, 5),
      ).rejects.toThrow(/cambió mientras/);
      expect(ctx.sent()).toHaveLength(1);
      expect(ctx.transmissions).toHaveLength(2);
    });

    it('una prueba en Sandbox no anula ni toca los libros', async () => {
      const ctx = build({ original_environment: 'test', config_environment: 'test' });
      const result = await ctx.send();
      expect(result.notes[0]).toMatchObject({ outcome: 'accepted_test', entry_missing: false });
      expect(ctx.doc().status).toBe('approved');
      expect(ctx.emitAsync).not.toHaveBeenCalled();
    });
  });

  describe('anular un documento de prueba con notas (Sandbox)', () => {
    const sandbox = () =>
      build({ original_environment: 'test', config_environment: 'test' });

    it.each([
      ['rechazada', { ...rejected, provider_data: { ...rejected.provider_data, environment: 'test' } }],
      ['por confirmar', { ...no_answer, provider_data: { environment: 'test', timed_out: true } }],
    ])('la nota %s se cierra con él y no frena el mes', async (_name, answer) => {
      const ctx = sandbox();
      ctx.dian.sendSupportAdjustmentNote.mockResolvedValueOnce(answer);
      await ctx.send();
      await ctx.documents.void(7, 4);
      expect(ctx.doc().status).toBe('void');
      expect(ctx.transmissions[1]).toMatchObject({
        transmission_status: 'cancelled',
        dian_status: 'not_applicable',
      });
    });

    it('la que ya se aceptó de prueba queda igual', async () => {
      const ctx = sandbox();
      await ctx.send(partial(500));
      await ctx.documents.void(7, 4);
      expect(ctx.doc().status).toBe('void');
      expect(ctx.transmissions[1].transmission_status).toBe('accepted');
    });

    it('con una nota enviándose, espera el resultado', async () => {
      const ctx = sandbox();
      let finish!: (value: any) => void;
      ctx.dian.sendSupportAdjustmentNote.mockReturnValueOnce(
        new Promise((resolve) => (finish = resolve)),
      );
      const sending = ctx.send();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await expect(ctx.documents.void(7, 4)).rejects.toThrow(/enviándose/);
      expect(ctx.doc().status).toBe('approved');
      finish(accepted('test'));
      await sending;
    });
  });

  it('avisa si el asiento quedó en otro mes que la nota', async () => {
    const moved = await build({ entry_date: '2099-01-03' }).send();
    expect(moved.notes[0].moved_entry_date).toBe('2099-01-03');
    const same = await build().send();
    expect(same.notes[0].moved_entry_date).toBeNull();
  });

  it.each([
    ['falta la serie', { series: null }, /Crea la serie/],
    ['otro ambiente', { config_environment: 'test' }, /producción/],
    ['envío apagado', { enabled: false }, /Activa el envío/],
    ['ya anulado', { doc: { status: 'void' } }, /ya está anulado/],
  ])('dice qué falta y no gasta número: %s', async (_name, over, message) => {
    const ctx = build(over);
    expect((await ctx.service.overview(7)).blocked_reason).toMatch(message);
    await expect(ctx.send()).rejects.toThrow(message);
    expect(ctx.sent()).toHaveLength(0);
    expect(ctx.transmissions).toHaveLength(1);
  });

  it('sin el asiento de la compra no deja ajustar', async () => {
    const ctx = build();
    ctx.entries.length = 0;
    expect((await ctx.service.overview(7)).blocked_reason).toMatch(/Primero contabiliza/);
  });

  it('la vista previa no guarda nada y avisa la declaración cerrada', async () => {
    const ctx = build();
    ctx.db.tax_declaration_drafts.findMany.mockResolvedValue([{ id: 3 }]);
    const preview = await ctx.service.preview(7, partial(10000) as any);
    expect(preview).toMatchObject({
      total: '11900.00',
      net_amount: '10615.00',
      refund_due: null,
      remaining: { total: '107101.31' },
      closed_declarations: [{ id: 3 }],
    });
    const side = (key: 'debit' | 'credit') =>
      preview.accounting.reduce((sum, l) => sum.plus(l[key]), D(0)).toFixed(2);
    expect(side('debit')).toBe('11900.00');
    expect(side('credit')).toBe('11900.00');
    expect(ctx.transmissions).toHaveLength(1);
    expect(ctx.sent()).toHaveLength(0);
  });

  it('un asiento que no alcanzó a registrarse se registra una sola vez', async () => {
    const ctx = build();
    ctx.emitAsync.mockResolvedValueOnce([]);
    const { notes } = await ctx.send();
    // Se avisa de una vez, aunque todavía no se pueda repetir.
    expect(notes[0]).toMatchObject({ entry_missing: true, can_post_entry: false });
    ctx.transmissions[1].updated_at = OLD;
    expect((await ctx.service.overview(7)).notes[0].can_post_entry).toBe(true);
    await Promise.all([
      ctx.service.postEntry(7, notes[0].id, 4),
      ctx.service.postEntry(7, notes[0].id, 4),
    ]);
    expect(ctx.emitAsync).toHaveBeenCalledTimes(2);
    expect(Object.values(ctx.balance())).toEqual([0, 0, 0, 0, 0]);
    expect((await ctx.service.overview(7)).notes[0].entry_missing).toBe(false);
  });
});
