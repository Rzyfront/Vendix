import { RequestContextService } from '@common/context/request-context.service';
import { AiTopupInvoicingService } from './ai-topup-invoicing.service';

/**
 * QUI-1502 — one top-up, one invoice; a DIAN failure waits and is retried; a
 * returned payment ends in a credit note. The DIAN is never called: the rail is
 * a fake that keeps its documents by key, like the unique index does.
 */

type Doc = {
  id: number;
  organization_id: number;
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

function setup(
  opts: { answers?: Answer[]; live?: boolean; vat?: string | null; state?: string; enabled?: boolean } = {},
) {
  const answers = [...(opts.answers ?? [])];
  const docs: Doc[] = [];
  const topup = {
    id: 7,
    amount: 25_000,
    reference: 'vendix_aitopup_1_x',
    state: 'paid',
    purchased_at: new Date('2026-12-29T15:00:00Z'),
    metadata: { reversal: { reversed_at: '2027-01-05T02:00:00Z' } },
    store: { id: 1, name: 'Tienda de prueba', organization_id: 10 },
  };
  const row: any = {
    id: 1,
    topup_id: 7,
    state: opts.state ?? 'pending',
    vat: opts.vat ?? 'excluded',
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
      organization_id: 99,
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
      findMany: jest.fn(async ({ where }: any) => {
        const states = where.state.in ?? [where.state];
        const isHeld = where.id?.notIn?.includes(row.id);
        return states.includes(row.state) && !isHeld ? [{ ...row }] : [];
      }),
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
    store_ai_topups: {
      findUniqueOrThrow: jest.fn(async () => topup),
      findMany: jest.fn(async (..._args: any[]) => []),
      count: jest.fn(async () => 0),
    },
    organizations: { findUnique: jest.fn(async () => ({ email: 'compras@example.com' })) },
    fiscal_transmissions: {
      findFirst: jest.fn(
        async ({ where }: any) =>
          docs.find((d) => d.idempotency_key === where.idempotency_key) ?? null,
      ),
      findUniqueOrThrow: jest.fn(async ({ where }: any) => docs.find((d) => d.id === where.id)),
      findMany: jest.fn(async ({ where }: any) =>
        where.idempotency_key
          ? docs.filter((d) => where.idempotency_key.in.includes(d.idempotency_key))
          : notesDocs().slice().reverse(),
      ),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const doc = docs.find((d) => d.id === where.id);
        if (!doc || doc.transmission_status !== where.transmission_status) return { count: 0 };
        Object.assign(doc, data);
        return { count: 1 };
      }),
    },
  };
  const settings = { enabled: opts.enabled ?? true, vat: opts.vat ?? 'excluded' };
  const queue = {
    getSettings: jest.fn(async () => ({ ...settings })),
    announce: jest.fn(),
    viewsFor: jest.fn(async () => new Map()),
  };
  const customer = { legal_name: 'Comercial Ejemplo S.A.S.', tax_id: '900123456', tax_id_dv: '8' };
  const fiscal = {
    platformIsVatResponsible: jest.fn(async () => true),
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
    listPayments: jest.fn(async (): Promise<any[]> => []),
    registerPayment: jest.fn(async (..._args: any[]): Promise<void> => undefined),
    bookUnbooked: jest.fn(async (..._args: any[]): Promise<void> => undefined),
    registerRefund: jest.fn(async (..._args: any[]): Promise<void> => undefined),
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
  return { prisma, add, settle, service, row, docs, invoices, notesDocs, fiscal, notes, payments, delivery, alerts, queue, settings, run, giveBack };
}

describe('AiTopupInvoicingService (QUI-1502)', () => {
  it('issues one invoice for the exact price, books its payment and emails it', async () => {
    const t = setup();
    await t.service.onDue({ topupId: 7 });
    await t.service.onDue({ topupId: 7 });
    await t.run();

    expect(t.invoices()).toHaveLength(1);
    const [dto, options] = t.fiscal.createPlatformInvoice.mock.calls[0];
    expect(options).toEqual({
      idempotencyKey: 'ai_topup:7',
      revenueMappingKey: 'saas_revenue.revenue',
    });
    expect(dto.items).toEqual([expect.objectContaining({ quantity: 1, unit_price: 25_000, taxes: [] })]);
    expect(dto.notes).toContain('excluido');
    expect(t.payments.registerPayment).toHaveBeenCalledTimes(1);
    expect(t.payments.registerPayment).toHaveBeenCalledWith(
      500,
      expect.objectContaining({ amount: 25_000, paid_at: '2026-12-29', payment_method: 'wompi' }),
      null,
      { bookInOpenMonth: true },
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
    expect(t.fiscal.createPlatformInvoice.mock.calls[1][1]).toMatchObject({
      idempotencyKey: 'ai_topup:7:2',
    });
    expect(t.row.state).toBe('issued');
  });

  it('rejected, then accepted from Facturación: «Reintentar» finishes that same invoice', async () => {
    const t = setup({ answers: ['rejected', 'accepted'] });
    await t.run();
    t.settle(t.docs[0]);

    await t.service.retry(7, 1);
    await t.run();
    expect(t.invoices()).toHaveLength(1);
    expect(t.row).toMatchObject({ state: 'issued', emission: 1, transmission_id: 500 });
    expect(t.payments.registerPayment).toHaveBeenCalledTimes(1);
    expect(t.delivery.deliverInvoice).toHaveBeenCalledTimes(1);
  });

  it('while Facturación is resending it, «Reintentar» does not issue another one', async () => {
    const t = setup({ answers: ['rejected', 'accepted'] });
    await t.run();
    t.docs[0].transmission_status = 'submitted';

    await t.service.retry(7, 1);
    await t.run();
    expect(t.invoices()).toHaveLength(1);
    expect(t.row).toMatchObject({ state: 'issued', emission: 1 });
  });

  it('a rejected number that was replaced or returned cannot be resent any more', async () => {
    const replaced = setup({ answers: ['rejected', 'accepted'] });
    await replaced.run();
    await replaced.service.retry(7, 1);
    await replaced.run();
    expect(replaced.docs.map((d) => d.transmission_status)).toEqual(['cancelled', 'accepted']);

    const returned = setup({ answers: ['rejected'] });
    await returned.run();
    returned.giveBack();
    await returned.run();
    expect(returned.docs[0].transmission_status).toBe('cancelled');
    expect(returned.row.state).toBe('cancelled');
  });

  it('a payment registered by hand is used, and only what is missing is added', async () => {
    const full = setup();
    full.payments.listPayments.mockResolvedValue([{ amount: '25000.00', reference: 'a mano' }]);
    await full.run();
    expect(full.payments.registerPayment).not.toHaveBeenCalled();
    expect(full.row).toMatchObject({ state: 'issued', last_error: null });
    full.giveBack();
    await full.run();
    expect(full.payments.registerRefund).toHaveBeenCalledTimes(1);
    expect(full.row.state).toBe('credited');

    const part = setup();
    part.payments.listPayments.mockResolvedValue([{ amount: '10000.00', reference: null }]);
    await part.run();
    expect(part.payments.registerPayment.mock.calls[0][1]).toMatchObject({ amount: 15_000 });

    const sameReference = setup();
    sameReference.payments.listPayments.mockResolvedValue([
      { amount: '10000.00', reference: 'vendix_aitopup_1_x' },
    ]);
    await sameReference.run();
    expect(sameReference.payments.registerPayment.mock.calls[0][1]).toMatchObject({
      amount: 15_000,
    });
  });

  it('a payment saved in a run that was cut short is booked before it counts as registered', async () => {
    const t = setup();
    t.payments.listPayments.mockResolvedValue([
      { amount: '25000.00', reference: 'vendix_aitopup_1_x' },
    ]);
    t.payments.bookUnbooked.mockRejectedValueOnce(new Error('sin conexión'));
    await t.run();
    expect(t.row).toMatchObject({ payment_registered_at: null, last_error: 'sin conexión' });

    await t.run();
    expect(t.payments.bookUnbooked).toHaveBeenLastCalledWith(500);
    expect(t.payments.registerPayment).not.toHaveBeenCalled();
    expect(t.row.payment_registered_at).not.toBeNull();
    expect(t.row.last_error).toBeNull();
  });

  it('the credit note goes out even if the payment cannot be booked, which is retried', async () => {
    const t = setup();
    t.payments.registerPayment.mockRejectedValue(new Error('sin cuenta'));
    await t.run();
    t.giveBack();
    await t.run();
    expect(t.notesDocs()).toHaveLength(1);
    expect(t.row).toMatchObject({ state: 'credit_pending', last_error: 'sin cuenta' });

    t.payments.registerPayment.mockResolvedValue(undefined);
    await t.run();
    expect(t.notesDocs()).toHaveLength(1);
    expect(t.payments.registerRefund).toHaveBeenCalledTimes(1);
    expect(t.row).toMatchObject({ state: 'credited', last_error: null });
  });

  it('a partial note finished here does not count as the whole return', async () => {
    const t = setup({ answers: ['accepted', 'down', 'accepted'] });
    await t.run();
    try {
      t.add({
        source_type: 'platform_credit_note',
        document_type: 'credit_note',
        related_transmission_id: 500,
      });
    } catch {
      // Left without an answer, as by hand.
    }
    t.notes.getNotesOverview.mockResolvedValue({ credit_balance: '15000.00' });
    t.giveBack();
    await t.run();
    expect(t.row.state).toBe('credit_attention');
    expect(t.row.last_error).toContain('nota crédito parcial');

    t.notes.getNotesOverview.mockResolvedValue({ credit_balance: '0.00' });
    await t.service.retry(7, 1);
    await t.run();
    expect(t.row.state).toBe('credited');
    expect(t.notes.createCreditNote).not.toHaveBeenCalled();
  });

  it('«Con problemas» includes what the switch is holding back', async () => {
    const held = async (enabled: boolean) => {
      const t = setup({ enabled });
      await t.service.list('attention', 1, 20);
      const { where } = t.prisma.store_ai_topups.findMany.mock.calls[0][0];
      return where.invoice.is.OR.at(-1);
    };
    expect(await held(false)).toEqual({ id: { in: [1] } });
    expect(await held(true)).toEqual({ id: { in: [] } });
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

  it('a returned payment leaves the bank on the day it was returned, as Vendix', async () => {
    const t = setup();
    await t.run();
    let tenant: number | undefined;
    t.payments.registerRefund.mockImplementation(async () => {
      tenant = RequestContextService.getOrganizationId();
    });
    t.giveBack();
    await t.run();
    // 5 Jan 02:00 UTC is still the 4th in Bogotá.
    expect(t.payments.registerRefund).toHaveBeenCalledWith(500, '2027-01-04', null);
    expect(tenant).toBe(99);
    expect(t.row.state).toBe('credited');
  });

  it('with the switch off no new invoice goes out, but an issued one is still credited', async () => {
    const t = setup();
    await t.run();
    t.settings.enabled = false;
    t.giveBack();
    await t.run();
    expect(t.notesDocs()).toHaveLength(1);
    expect(t.row.state).toBe('credited');

    const off = setup({ enabled: false });
    await off.run();
    await off.service.onDue({ topupId: 7 });
    expect(off.docs).toHaveLength(0);
    expect(off.row.attempts).toBe(0);
    await expect(off.service.retry(7, 1)).rejects.toThrow('apagada');
  });

  it('unanswered, then switched off: the same invoice is still confirmed, booked and emailed', async () => {
    const t = setup({ answers: ['down', 'accepted'] });
    await t.run();
    expect(t.row.state).toBe('pending');
    t.settings.enabled = false;
    await t.run();
    expect(t.fiscal.createPlatformInvoice).toHaveBeenCalledTimes(1);
    expect(t.payments.registerPayment).toHaveBeenCalledTimes(1);
    expect(t.delivery.deliverInvoice).toHaveBeenCalledTimes(1);
    expect(t.row).toMatchObject({ state: 'issued', last_error: null });
  });

  it('off, «Reintentar» finishes a rejected one accepted from Facturación, but takes no new number', async () => {
    const t = setup({ answers: ['rejected', 'accepted'] });
    await t.run();
    t.settings.enabled = false;
    await expect(t.service.retry(7, 1)).rejects.toThrow('apagada');
    expect(t.docs[0].transmission_status).toBe('rejected');

    t.settle(t.docs[0]);
    await t.service.retry(7, 1);
    await t.run();
    expect(t.invoices()).toHaveLength(1);
    expect(t.payments.registerPayment).toHaveBeenCalledTimes(1);
    expect(t.row).toMatchObject({ state: 'issued', emission: 1 });
  });

  it('off after asking for a new number: that one waits, the rejected one does not count', async () => {
    const t = setup({ answers: ['rejected', 'accepted'] });
    await t.run();
    await t.service.retry(7, 1);
    t.settings.enabled = false;
    await t.run();
    expect(t.invoices()).toHaveLength(1);
    expect(t.row).toMatchObject({ state: 'pending', emission: 2 });
  });

  it('a payment that cannot be booked does not hold the email back, and can be retried', async () => {
    const t = setup();
    t.payments.registerPayment.mockRejectedValue(new Error('sin cuenta'));
    for (let i = 0; i < 6; i += 1) await t.run();
    expect(t.delivery.deliverInvoice).toHaveBeenCalledTimes(1);
    expect(t.row).toMatchObject({ state: 'issued', next_attempt_at: null, last_error: 'sin cuenta' });

    t.payments.registerPayment.mockResolvedValue(undefined);
    await t.service.retry(7, 1);
    await t.run();
    expect(t.row).toMatchObject({ state: 'issued', next_attempt_at: null, last_error: null });
    expect(t.delivery.deliverInvoice).toHaveBeenCalledTimes(1);
  });

  it('keeps the VAT of the sale when the setting changes later', async () => {
    const t = setup({ vat: 'included_19' });
    t.settings.vat = 'excluded';
    await t.run();
    expect(t.fiscal.createPlatformInvoice.mock.calls[0][0].items[0].taxes).toHaveLength(1);
  });

  it('does not charge VAT once Vendix is not responsible for it', async () => {
    const t = setup({ vat: 'included_19' });
    t.fiscal.platformIsVatResponsible.mockResolvedValue(false);
    await t.run();
    expect(t.fiscal.createPlatformInvoice).not.toHaveBeenCalled();
    expect(t.row.last_error).toContain('responsable de IVA');

    t.settings.vat = 'excluded';
    await t.service.retry(7, 1);
    await t.run();
    expect(t.fiscal.createPlatformInvoice.mock.calls[0][0].items[0].taxes).toEqual([]);
    expect(t.row.state).toBe('issued');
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

  it('QUI-1531: a reward is never invoiced nor listed as waiting for a decision', async () => {
    const t = setup();
    await t.service.list('undecided', 1, 10);
    expect(t.prisma.store_ai_topups.findMany.mock.calls[0][0].where).toMatchObject({
      payment_method: { not: 'reward' },
    });

    t.prisma.$queryRaw = jest.fn(async () => []);
    t.prisma.$transaction = jest.fn(async (work: any) => work(t.prisma));
    t.prisma.store_ai_topups.findUnique = jest.fn(async () => ({
      state: 'paid',
      payment_method: 'reward',
      invoice: null,
    }));
    t.prisma.ai_topup_invoices.upsert = jest.fn();
    await expect(t.service.decide(7, 'invoice', 3)).rejects.toMatchObject({
      errorCode: 'AI_TOPUP_012',
    });
    expect(t.prisma.ai_topup_invoices.upsert).not.toHaveBeenCalled();
  });
});
