import { AiTopupInvoicingService } from './ai-topup-invoicing.service';

/**
 * QUI-1502 — one top-up, one invoice; a DIAN failure waits and is retried; a
 * returned payment ends in a credit note. The DIAN is never called: the rail is
 * a fake that keeps its documents by key, like the unique index does.
 */

type Doc = {
  id: number;
  source_type: string;
  document_type: string;
  document_number: string;
  idempotency_key: string | null;
  related_transmission_id: number | null;
  transmission_status: string;
  dian_status: string;
  provider_response: any;
  error_message: string | null;
};
type Answer = 'accepted' | 'rejected' | 'down';

const REJECTED = {
  dian_status_code: '99',
  dian_errors: [{ code: 'FAK21', message: 'NIT inválido' }],
};
const FUTURE = new Date('2999-01-01T00:00:00Z');

function setup(opts: { answers?: Answer[]; live?: boolean; vat?: string; state?: string } = {}) {
  const answers = [...(opts.answers ?? [])];
  const docs: Doc[] = [];
  const topup = {
    id: 7,
    amount: 25_000,
    reference: 'vendix_aitopup_1_x',
    state: 'paid',
    purchased_at: new Date('2026-12-29T15:00:00Z'),
    store: { id: 1, name: 'Tienda de prueba', organization_id: 10 },
  };
  const row: any = {
    id: 1,
    topup_id: 7,
    state: opts.state ?? 'pending',
    emission: 1,
    transmission_id: null,
    credit_note_id: null,
    attempts: 0,
    next_attempt_at: new Date(0),
    locked_until: null,
    last_error: null,
    payment_registered_at: null,
    delivered_at: null,
  };
  const apply = (data: any) => {
    for (const [k, v] of Object.entries<any>(data)) {
      row[k] = v?.increment !== undefined ? row[k] + v.increment : v;
    }
  };
  const settle = (doc: Doc) => {
    const answer = answers.shift() ?? 'accepted';
    doc.transmission_status = answer === 'down' ? 'error' : answer;
    doc.dian_status = doc.transmission_status;
    doc.provider_response = answer === 'rejected' ? REJECTED : {};
    doc.error_message = answer === 'accepted' ? null : `DIAN: ${answer}`;
    if (answer === 'down') throw new Error('timeout');
  };
  const add = (data: Partial<Doc>) => {
    const doc = {
      id: 500 + docs.length,
      document_number: `D${docs.length + 1}`,
      idempotency_key: null,
      related_transmission_id: null,
      ...data,
    } as Doc;
    docs.push(doc);
    settle(doc);
    return doc;
  };
  const invoices = () => docs.filter((d) => d.document_type === 'sales_invoice');
  const notesDocs = () => docs.filter((d) => d.document_type === 'credit_note');

  const prisma: any = {
    ai_topup_invoices: {
      findUnique: jest.fn(async () => ({ ...row })),
      findUniqueOrThrow: jest.fn(async () => ({ ...row })),
      findMany: jest.fn(async () => [{ id: 1 }]),
      update: jest.fn(async ({ data }: any) => apply(data)),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const states = where.state?.in ?? [where.state];
        const now = new Date();
        const free =
          !where.next_attempt_at ||
          (row.next_attempt_at &&
            row.next_attempt_at <= now &&
            (!row.locked_until || row.locked_until < now));
        if (!states.includes(row.state) || !free) return { count: 0 };
        apply(data);
        return { count: 1 };
      }),
    },
    store_ai_topups: { findUniqueOrThrow: jest.fn(async () => topup) },
    organizations: { findUnique: jest.fn(async () => ({ email: 'compras@example.com' })) },
    fiscal_transmissions: {
      findFirst: jest.fn(
        async ({ where }: any) =>
          docs.find((d) => d.idempotency_key === where.idempotency_key) ?? null,
      ),
      findUniqueOrThrow: jest.fn(async ({ where }: any) => docs.find((d) => d.id === where.id)),
      findMany: jest.fn(async () => notesDocs().slice().reverse()),
    },
  };
  const queue = {
    getSettings: jest.fn(async () => ({ enabled: true, vat: opts.vat ?? 'excluded' })),
    announce: jest.fn(),
  };
  const customer = { legal_name: 'Comercial Ejemplo S.A.S.', tax_id: '900123456', tax_id_dv: '8' };
  const fiscal = {
    organizationAsCustomer: jest.fn(async (): Promise<any> => ({ customer, missing: [] })),
    createPlatformInvoice: jest.fn(async (_dto: any, { idempotencyKey }: any) => {
      if (docs.some((d) => d.idempotency_key === idempotencyKey)) throw new Error('duplicada');
      add({
        source_type: 'platform_invoice',
        document_type: 'sales_invoice',
        idempotency_key: idempotencyKey,
      });
    }),
    resendPlatformTransmission: jest.fn(async (id: number) => settle(docs.find((d) => d.id === id)!)),
    resendPlatformNote: jest.fn(async (id: number) => settle(docs.find((d) => d.id === id)!)),
  };
  const notes = {
    getNotesOverview: jest.fn(async () => ({
      credit_balance: notesDocs().some((n) => n.dian_status !== 'rejected') ? '0.00' : '25000.00',
    })),
    createCreditNote: jest.fn(async (dto: any) => {
      const doc = add({
        source_type: 'platform_credit_note',
        document_type: 'credit_note',
        related_transmission_id: dto.related_invoice_id,
      });
      return { transmission_id: doc.id };
    }),
  };
  const payments = {
    listPayments: jest.fn(async () => []),
    registerPayment: jest.fn(async () => undefined),
  };
  const delivery = { deliverInvoice: jest.fn(async () => undefined) };
  const alerts = { capture: jest.fn() };
  const service = new AiTopupInvoicingService(
    prisma,
    queue as any,
    { platformInvoicingLive: jest.fn(async () => opts.live ?? true) } as any,
    fiscal as any,
    notes as any,
    payments as any,
    delivery as any,
    {} as any,
    { log: jest.fn() } as any,
    alerts as any,
  );
  /** Runs what is due, as if the wait were over. */
  const run = async () => {
    if (row.next_attempt_at) row.next_attempt_at = new Date(0);
    await service.processDue();
  };
  /** What `AiTopupInvoiceQueueService.returned` writes. */
  const giveBack = () => apply({ state: 'credit_pending', attempts: 0, next_attempt_at: new Date(0) });
  return { service, row, docs, invoices, notesDocs, fiscal, notes, payments, delivery, alerts, queue, run, giveBack };
}

describe('AiTopupInvoicingService (QUI-1502)', () => {
  it('issues one invoice for the exact price, books its payment and emails it', async () => {
    const t = setup();
    await t.service.onDue({ topupId: 7 });
    await t.service.onDue({ topupId: 7 });
    await t.run();

    expect(t.invoices()).toHaveLength(1);
    const [dto, options] = t.fiscal.createPlatformInvoice.mock.calls[0];
    expect(options).toEqual({ idempotencyKey: 'ai_topup:7' });
    expect(dto.items).toEqual([expect.objectContaining({ quantity: 1, unit_price: 25_000, taxes: [] })]);
    expect(dto.notes).toContain('excluido');
    expect(t.payments.registerPayment).toHaveBeenCalledTimes(1);
    expect(t.payments.registerPayment).toHaveBeenCalledWith(
      500,
      expect.objectContaining({ amount: 25_000, paid_at: '2026-12-29' }),
      null,
    );
    expect(t.delivery.deliverInvoice).toHaveBeenCalledTimes(1);
    expect(t.row).toMatchObject({ state: 'issued', transmission_id: 500, next_attempt_at: null });
  });

  it('takes the VAT out of the price when it is included', async () => {
    const t = setup({ vat: 'included_19' });
    await t.run();
    const [dto] = t.fiscal.createPlatformInvoice.mock.calls[0];
    expect(dto.items[0].unit_price).toBe(25_000);
    expect(dto.items[0].taxes).toEqual([{ tax_type: 'IVA', rate: 0.19, is_inclusive: true }]);
    expect(dto.notes).not.toContain('excluido');
  });

  it('two runs at once send it once', async () => {
    const t = setup();
    await Promise.all([t.service.process(1), t.service.process(1)]);
    expect(t.fiscal.createPlatformInvoice).toHaveBeenCalledTimes(1);
  });

  it('with the DIAN down it waits and resends the same document', async () => {
    const t = setup({ answers: ['down', 'down', 'accepted'] });
    await t.run();
    expect(t.row.state).toBe('pending');
    expect(t.row.next_attempt_at.getTime()).toBeGreaterThan(Date.now());
    await t.service.processDue();
    expect(t.fiscal.resendPlatformTransmission).not.toHaveBeenCalled();

    await t.run();
    expect(t.row.state).toBe('pending');
    await t.run();
    expect(t.row.state).toBe('issued');
    expect(t.invoices()).toHaveLength(1);
    expect(t.fiscal.createPlatformInvoice).toHaveBeenCalledTimes(1);
  });

  it('a real rejection stops, alerts, and is issued anew only when a person asks', async () => {
    const t = setup({ answers: ['rejected', 'accepted'] });
    await t.run();
    expect(t.row).toMatchObject({ state: 'attention', next_attempt_at: null });
    expect(t.alerts.capture).toHaveBeenCalledTimes(1);
    await t.run();
    expect(t.fiscal.createPlatformInvoice).toHaveBeenCalledTimes(1);

    await t.service.retry(7, 1);
    await t.run();
    expect(t.fiscal.createPlatformInvoice.mock.calls[1][1]).toEqual({ idempotencyKey: 'ai_topup:7:2' });
    expect(t.row.state).toBe('issued');
  });

  it('without fiscal data it waits and spends no number', async () => {
    const t = setup();
    t.fiscal.organizationAsCustomer.mockResolvedValue({ customer: null, missing: ['tax_id'] });
    await t.run();
    expect(t.fiscal.createPlatformInvoice).not.toHaveBeenCalled();
    expect(t.row.state).toBe('pending');
    expect(t.row.last_error).toContain('el NIT o documento');
  });

  it('sends nothing while the platform is not invoicing in production', async () => {
    const t = setup({ live: false });
    await t.run();
    await t.service.onDue({ topupId: 7 });
    expect(t.docs).toHaveLength(0);
    expect(t.row.attempts).toBe(0);
  });

  it('a returned payment gets one credit note, resent if the DIAN fails', async () => {
    const t = setup({ answers: ['accepted', 'down', 'accepted'] });
    await t.run();
    t.giveBack();
    await t.run();
    expect(t.row.state).toBe('credit_pending');
    await t.run();
    await t.run();
    expect(t.notesDocs()).toHaveLength(1);
    expect(t.notes.createCreditNote).toHaveBeenCalledTimes(1);
    expect(t.notes.createCreditNote.mock.calls[0][0]).toMatchObject({ note_concept_code: '2' });
    expect(t.row).toMatchObject({ state: 'credited', next_attempt_at: null });
  });

  it('returned before any invoice: none is issued', async () => {
    const t = setup({ state: 'credit_pending' });
    await t.run();
    expect(t.docs).toHaveLength(0);
    expect(t.row.state).toBe('cancelled');
  });

  it('returned while the invoice is being sent: the note follows it', async () => {
    const t = setup();
    const create = t.fiscal.createPlatformInvoice.getMockImplementation()!;
    t.fiscal.createPlatformInvoice.mockImplementation(async (dto: any, options: any) => {
      await create(dto, options);
      t.giveBack();
    });
    await t.run();
    expect(t.invoices()).toHaveLength(1);
    expect(t.notesDocs()).toHaveLength(1);
    expect(t.row.state).toBe('credited');
  });

  it('keeps trying for good, and tells a person at the fifth failure', async () => {
    const t = setup({ answers: Array(8).fill('down') });
    for (let i = 0; i < 8; i += 1) await t.run();
    expect(t.row.state).toBe('pending');
    expect(t.row.next_attempt_at.getTime()).toBeLessThan(FUTURE.getTime());
    expect(t.alerts.capture).toHaveBeenCalledTimes(1);
  });
});
