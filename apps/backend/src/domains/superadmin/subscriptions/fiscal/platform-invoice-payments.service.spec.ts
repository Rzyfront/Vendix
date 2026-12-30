import { VendixHttpException } from '../../../../common/errors';
import {
  PlatformInvoicePaymentsService,
  computeCollectionStatus,
  derivePlatformInvoiceState,
  platformToday,
} from './platform-invoice-payments.service';

function build(opts: {
  total: number;
  dianStatus?: string;
  transmissionStatus?: string;
  due_date?: string;
  found?: boolean;
}) {
  const evidences: any[] = [];
  let nextId = 100;
  const transmission =
    opts.found === false
      ? null
      : {
          id: 7,
          organization_id: 1,
          accounting_entity_id: 5,
          document_number: 'VNDS3',
          dian_status: opts.dianStatus ?? 'accepted',
          transmission_status: opts.transmissionStatus ?? 'accepted',
        };
  const snapshot = {
    metadata: {
      kind: 'platform_invoice_snapshot',
      totals: { total: opts.total },
      due_date: opts.due_date ?? '2099-01-01',
    },
  };
  const client: any = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    fiscal_transmissions: {
      findFirst: jest.fn().mockResolvedValue(transmission),
      findUniqueOrThrow: jest.fn().mockResolvedValue(transmission),
    },
    fiscal_periods: { findFirst: jest.fn().mockResolvedValue(null) },
    fiscal_close_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
    fiscal_evidences: {
      findFirst: jest.fn().mockResolvedValue(snapshot),
      findMany: jest.fn(async () => [...evidences].reverse()),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: nextId++, created_at: new Date(), ...data };
        evidences.push(row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: any) =>
        Object.assign(evidences.find((e) => e.id === where.id), data),
      ),
    },
    accounting_entries: { findFirst: jest.fn().mockResolvedValue({ id: 900 }) },
  };
  const prisma: any = {
    ...client,
    withoutScope: () => client,
    $transaction: (fn: any) => fn(client),
  };
  const emitter: any = { emitAsync: jest.fn().mockResolvedValue([]) };
  const service = new PlatformInvoicePaymentsService(prisma, emitter);
  return { service, emitter, client, evidences };
}

const dto = (amount: number) => ({
  amount,
  paid_at: '2026-10-01',
  payment_method: 'bank_transfer' as const,
});

describe('PlatformInvoicePaymentsService', () => {
  it('partial payment -> partial, emits event and links the journal entry', async () => {
    const { service, emitter, client } = build({ total: 1000 });
    const p = await service.registerPayment(7, dto(400), 3);
    expect(p.amount).toBe('400.00');
    expect(p.journal_entry_id).toBe(900);
    expect(emitter.emitAsync).toHaveBeenCalledWith(
      'platform_invoice.payment_received',
      expect.objectContaining({
        accounting_entity_id: 5,
        document_number: 'VNDS3',
        amount: 400,
        paid_at: '2026-10-01',
      }),
    );
    expect(client.fiscal_evidences.update).toHaveBeenCalled();
    const s = await service.summarize({
      transmissionId: 7,
      total: 1000,
      dueDate: '2099-01-01',
      state: 'accepted',
    });
    expect(s.collection_status).toBe('partial');
    expect(s.balance_due).toBe('600.00');
  });

  it('second payment that closes the balance -> paid, two events', async () => {
    const { service, emitter } = build({ total: 1000 });
    await service.registerPayment(7, dto(400), 3);
    await service.registerPayment(7, dto(600), 3);
    expect(emitter.emitAsync).toHaveBeenCalledTimes(2);
    const s = await service.summarize({
      transmissionId: 7,
      total: 1000,
      dueDate: '2099-01-01',
      state: 'accepted',
    });
    expect(s.collection_status).toBe('paid');
    expect(s.balance_due).toBe('0.00');
    expect(s.amount_paid).toBe('1000.00');
  });

  it('rejects a payment above the balance with 409', async () => {
    const { service, emitter } = build({ total: 1000 });
    await service.registerPayment(7, dto(999.99), 3);
    await expect(service.registerPayment(7, dto(0.02), 3)).rejects.toMatchObject({
      status: 409,
    });
    expect(emitter.emitAsync).toHaveBeenCalledTimes(1);
  });

  it('rejects a payment on a non accepted invoice with 409', async () => {
    const { service } = build({
      total: 1000,
      dianStatus: 'rejected',
      transmissionStatus: 'rejected',
    });
    const err = await service.registerPayment(7, dto(10), 3).catch((e) => e);
    expect(err).toBeInstanceOf(VendixHttpException);
    expect(err.getStatus()).toBe(409);
  });

  it('404 when the transmission is not a platform invoice', async () => {
    const { service } = build({ total: 1000, found: false });
    await expect(service.registerPayment(7, dto(10), 3)).rejects.toMatchObject({
      status: 404,
    });
  });

  it('a returned payment is announced once, for its amount and method', async () => {
    const { service, emitter, evidences } = build({ total: 25_000 });
    await service.registerPayment(
      7,
      { ...dto(25_000), payment_method: 'wompi', reference: 'REF-1' },
      null,
    );
    await service.registerRefund(7, '2026-10-05', null);
    await service.registerRefund(7, '2026-10-05', null);

    expect(emitter.emitAsync).toHaveBeenCalledTimes(2);
    expect(emitter.emitAsync).toHaveBeenLastCalledWith(
      'platform_invoice.payment_refunded',
      expect.objectContaining({
        evidence_id: evidences[0].id,
        amount: 25_000,
        payment_method: 'wompi',
        paid_at: '2026-10-05',
      }),
    );
    expect(evidences[0].metadata).toMatchObject({
      refunded_at: '2026-10-05',
      refund_journal_entry_id: 900,
    });
    const unpaid = build({ total: 25_000 });
    await expect(unpaid.service.registerRefund(7, '2026-10-05', null)).rejects.toMatchObject({
      status: 404,
    });
  });

  it('a returned payment is neither collected nor owed, in the detail and in the list', async () => {
    const { service, client, evidences } = build({ total: 1000, due_date: '2026-01-01' });
    await service.registerPayment(7, dto(400), 3);
    await service.registerPayment(7, dto(600), 3);
    await service.registerRefund(7, '2026-10-05', null);
    const expected = { amount_paid: '0.00', balance_due: '0.00', collection_status: 'refunded' };

    const s = await service.summarize({
      transmissionId: 7,
      total: 1000,
      dueDate: '2026-01-01',
      state: 'accepted',
    });
    expect(s).toMatchObject(expected);
    expect(s.payments.map((p) => p.refunded_at)).toEqual(['2026-10-05', '2026-10-05']);

    client.fiscal_evidences.findMany.mockResolvedValue([
      {
        fiscal_transmission_id: 7,
        evidence_type: 'manual_support',
        metadata: { kind: 'platform_invoice_snapshot', totals: { total: 1000 } },
      },
      ...evidences,
    ]);
    const list = await service.collectionForTransmissions([
      { id: 7, source_type: 'platform_invoice', dian_status: 'accepted' },
    ]);
    expect(list.get(7)).toMatchObject(expected);
  });

  it('an old payment of a closed month is booked today, keeping its real date', async () => {
    const { service, emitter, client, evidences } = build({ total: 1000 });
    client.fiscal_periods.findFirst.mockResolvedValue({ id: 1, name: '2026-10' });
    await service.registerPayment(7, dto(400), 3);
    expect(emitter.emitAsync.mock.calls[0][1].paid_at).toBe('2026-10-01');
    await service.registerPayment(7, dto(600), null, { bookInOpenMonth: true });
    expect(emitter.emitAsync.mock.calls[1][1].paid_at).toBe(platformToday());
    expect(evidences[1].metadata.paid_at).toBe('2026-10-01');
  });

  it('without knowing if the month is closed, no payment is saved', async () => {
    const { service, emitter, client, evidences } = build({ total: 1000 });
    client.fiscal_periods.findFirst.mockRejectedValue(new Error('sin conexión'));
    await expect(
      service.registerPayment(7, dto(1000), null, { bookInOpenMonth: true }),
    ).rejects.toThrow('sin conexión');
    expect(evidences).toHaveLength(0);
    expect(emitter.emitAsync).not.toHaveBeenCalled();
  });

  it('books once a system payment that was saved but never announced', async () => {
    const { service, emitter, client, evidences } = build({ total: 1000 });
    client.accounting_entries.findFirst.mockResolvedValue(null);
    await service.registerPayment(7, dto(400), 3);
    await service.registerPayment(7, { ...dto(600), payment_method: 'wompi' }, null);
    client.accounting_entries.findFirst.mockResolvedValue({ id: 900 });
    emitter.emitAsync.mockClear();

    await service.bookUnbooked(7);
    await service.bookUnbooked(7);
    expect(emitter.emitAsync).toHaveBeenCalledTimes(1);
    expect(emitter.emitAsync).toHaveBeenCalledWith(
      'platform_invoice.payment_received',
      expect.objectContaining({
        evidence_id: evidences[1].id,
        amount: 600,
        payment_method: 'wompi',
        paid_at: '2026-10-01',
      }),
    );
    expect(evidences.map((e) => e.metadata.journal_entry_id)).toEqual([null, 900]);
  });

  it('computeCollectionStatus: overdue when due_date < today and balance > 0', () => {
    const base = {
      state: 'accepted' as const,
      totalCents: 100000,
      dueDate: '2026-01-01',
      today: '2026-10-13',
    };
    expect(computeCollectionStatus({ ...base, paidCents: 0 })).toBe('overdue');
    expect(computeCollectionStatus({ ...base, paidCents: 100000 })).toBe('paid');
    expect(
      computeCollectionStatus({ ...base, paidCents: 0, dueDate: '2026-10-13' }),
    ).toBe('pending');
    expect(
      computeCollectionStatus({ ...base, paidCents: 0, state: 'rejected' }),
    ).toBeNull();
  });

  it('derivePlatformInvoiceState maps unknown values to pending', () => {
    expect(derivePlatformInvoiceState('accepted', 'queued')).toBe('accepted');
    expect(derivePlatformInvoiceState('weird', 'queued')).toBe('pending');
    expect(derivePlatformInvoiceState('pending', 'error')).toBe('error');
  });
});
