import { RequestContextService } from '../../../common/context/request-context.service';
import { isAwaitingBank } from '../payment-validation/awaited-transfer.util';
import { assertNoTransferAwaited } from '../tables/utils/table-charge-guard.util';
import { ReportedPaymentsService } from './reported-payments.service';

const FILE = { buffer: Buffer.from('x') } as Express.Multer.File;
const DTO = { store_payment_method_id: 10, amount: 40, payment_reference: ' A-1 ' };
const mark = (source: string) => ({ source, by_user_id: 4, by_name: 'M', at: '2026-12-29T10:00:00.000Z' });

const report = (id: number, amount: number, source = 'staff', extra: Record<string, unknown> = {}) => ({
  id, state: 'pending', amount, withheld_amount: 0, paid_at: null, created_at: new Date(),
  gateway_response: { reported_payment: mark(source) }, gateway_reference: null,
  receipt_s3_key: 'k', receipt_uploaded_at: new Date(), store_payment_method_id: 10,
  store_payment_method: { display_name: 'Nequi', system_payment_method: { type: 'bank_transfer', display_name: 'T', processing_mode: 'DIRECT' } },
  ...extra,
});

describe('ReportedPaymentsService (QUI-1519)', () => {
  const build = (order: Record<string, unknown> = {}, settings: unknown = { enabled: true }) => {
    const stored = {
      id: 1, store_id: 4, order_number: 'P-1', state: 'draft', currency: 'COP', grand_total: 100, tip_amount: 0,
      subtotal_amount: 100, tax_amount: 0, total_paid: 0, remaining_balance: 0, payment_form: '1',
      active_financial_split_id: null, lodging_folio: null, stores: { organization_id: 2 }, refunds: [],
      table_sessions: [{ id: 77, table: { id: 5, name: '5' } }], payments: [], ...order,
    };
    const prisma: any = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 1, state: stored.state }]),
      orders: { findFirst: jest.fn().mockResolvedValue(stored), findMany: jest.fn().mockResolvedValue([stored]) },
      payments: {
        create: jest.fn().mockResolvedValue({ id: 500 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      users: { findFirst: jest.fn().mockResolvedValue({ first_name: 'Ana', last_name: 'P' }) },
      store_payment_methods: {
        findMany: jest.fn().mockResolvedValue([
          { id: 10, display_name: 'Nequi', system_payment_method: { type: 'bank_transfer', display_name: 'T', processing_mode: 'DIRECT' } },
          { id: 11, display_name: 'Efectivo', system_payment_method: { type: 'cash', display_name: 'E', processing_mode: 'DIRECT' } },
          { id: 12, display_name: 'Wompi', system_payment_method: { type: 'wompi', display_name: 'W', processing_mode: 'ONLINE' } },
        ]),
      },
    };
    prisma.$transaction = jest.fn(async (run: any) => run(prisma));
    const uploads = {
      assertReceiptFile: jest.fn(),
      uploadForDiner: jest.fn().mockResolvedValue({}),
      uploadForOrderPayment: jest.fn().mockResolvedValue({}),
    };
    const history = { record: jest.fn().mockResolvedValue(null) };
    const notifications = { createAndBroadcast: jest.fn().mockResolvedValue(undefined) };
    const events = { emit: jest.fn() };
    const service = new ReportedPaymentsService(
      prisma,
      { getSettings: jest.fn().mockResolvedValue({ reported_payments: settings }) } as any,
      uploads as any, history as any, notifications as any, { push: jest.fn() } as any, events as any,
    );
    return { service, prisma, uploads, notifications, history, events };
  };
  const as = <T>(run: () => Promise<T>, roles = ['waiter']) =>
    RequestContextService.runIsolated({ store_id: 4, organization_id: 2, user_id: 9, roles, permissions: [] } as any, run);
  const code = (errorCode: string) => expect.objectContaining({ errorCode });

  it('el mesero avisa: queda pendiente, con comprobante, y le llega a caja', async () => {
    const h = build();
    await as(() => h.service.reportAsStaff(1, DTO, FILE));
    const { data } = h.prisma.payments.create.mock.calls[0][0];
    expect(data).toMatchObject({
      state: 'pending', amount: 40, store_payment_method_id: 10, gateway_reference: 'A-1',
      gateway_response: { table_session_id: 77, reported_payment: { source: 'staff', by_user_id: 9, by_name: 'Ana P' } },
    });
    expect(data).not.toHaveProperty('paid_at');
    expect(h.uploads.uploadForOrderPayment).toHaveBeenCalledWith(1, 500, FILE);
    expect(h.notifications.createAndBroadcast).toHaveBeenCalledTimes(1);
  });

  it('sin comprobante no hay aviso, tampoco en efectivo', async () => {
    const h = build();
    for (const store_payment_method_id of [10, 11]) {
      await expect(as(() => h.service.reportAsStaff(1, { ...DTO, store_payment_method_id })))
        .rejects.toEqual(code('REPORTED_PAYMENT_RECEIPT_REQUIRED_001'));
    }
    expect(h.prisma.payments.create).not.toHaveBeenCalled();
  });

  it('el comensal pide que le cobren en efectivo sin comprobante; con transferencia lo necesita', async () => {
    const h = build();
    const diner = { source: 'diner' as const, name: null };
    await as(() => h.service.report(1, { ...DTO, store_payment_method_id: 11 }, undefined, diner));
    expect(h.uploads.uploadForDiner).not.toHaveBeenCalled();
    await expect(as(() => h.service.report(1, DTO, undefined, diner)))
      .rejects.toEqual(code('REPORTED_PAYMENT_RECEIPT_REQUIRED_001'));
  });

  it('apagado, o con un rol que no se eligió, no avisa', async () => {
    const off = build({}, null);
    await expect(as(() => off.service.reportAsStaff(1, DTO, FILE))).rejects.toEqual(code('REPORTED_PAYMENT_FORBIDDEN_001'));
    const other = build();
    await expect(as(() => other.service.reportAsStaff(1, DTO, FILE), ['cashier'])).rejects.toEqual(code('REPORTED_PAYMENT_FORBIDDEN_001'));
    expect(off.prisma.payments.create).not.toHaveBeenCalled();
  });

  it('pago mixto: varios avisos sin pasar de lo que se debe', async () => {
    const h = build({ payments: [report(50, 70)] });
    await expect(as(() => h.service.reportAsStaff(1, DTO, FILE))).rejects.toEqual(code('PAY_INVALID_AMOUNT_001'));
    await as(() => h.service.reportAsStaff(1, { ...DTO, amount: 30 }, FILE));
    expect(h.prisma.payments.create).toHaveBeenCalledTimes(1);
  });

  it('no deja avisar cuentas a crédito, pagadas o con un método en línea', async () => {
    await expect(as(() => build({ payment_form: '2' }).service.reportAsStaff(1, DTO, FILE)))
      .rejects.toEqual(code('REPORTED_PAYMENT_NOT_ALLOWED_001'));
    await expect(as(() => build({ state: 'processing' }).service.reportAsStaff(1, DTO, FILE)))
      .rejects.toEqual(code('REPORTED_PAYMENT_NOT_ALLOWED_001'));
    await expect(as(() => build().service.reportAsStaff(1, { ...DTO, store_payment_method_id: 12 }, FILE)))
      .rejects.toEqual(code('PAY_METHOD_DISABLED_001'));
  });

  it('si el comprobante no se pudo guardar, el aviso no queda', async () => {
    const h = build();
    h.uploads.uploadForOrderPayment.mockRejectedValue(new Error('s3'));
    await expect(as(() => h.service.reportAsStaff(1, DTO, FILE))).rejects.toThrow('s3');
    expect(h.prisma.payments.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 500, state: 'pending', receipt_s3_key: null }, data: expect.objectContaining({ state: 'cancelled' }),
    }));
    expect(h.notifications.createAndBroadcast).not.toHaveBeenCalled();
  });

  it('corregir cambia ese aviso, no crea otro; su propio valor no cuenta contra él', async () => {
    const h = build({ payments: [report(50, 100)] });
    await as(() => h.service.correctAsStaff(1, 50, { ...DTO, amount: 100 }));
    expect(h.prisma.payments.create).not.toHaveBeenCalled();
    expect(h.prisma.payments.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 50, order_id: 1, state: 'pending' }, data: expect.objectContaining({ amount: 100 }),
    }));
  });

  it('con comprobante nuevo, la corrección se guarda junto con él: si no se pudo subir, nada cambia', async () => {
    const h = build({ payments: [report(50, 40)] });
    h.uploads.uploadForOrderPayment.mockRejectedValueOnce(new Error('s3'));
    await expect(as(() => h.service.correctAsStaff(1, 50, { ...DTO, amount: 60 }, FILE))).rejects.toThrow('s3');
    expect(h.prisma.payments.updateMany).not.toHaveBeenCalled();
    expect(h.notifications.createAndBroadcast).not.toHaveBeenCalled();

    h.uploads.uploadForOrderPayment.mockImplementationOnce(async (_order: number, _payment: number, _file: unknown, alongside: any) => {
      await alongside(h.prisma);
      return {};
    });
    await as(() => h.service.correctAsStaff(1, 50, { ...DTO, amount: 60 }, FILE));
    expect(h.prisma.payments.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 50, order_id: 1, state: 'pending' }, data: expect.objectContaining({ amount: 60 }),
    }));
    expect(h.notifications.createAndBroadcast).toHaveBeenCalledTimes(1);
  });

  it('cambiar de efectivo a transferencia pide el comprobante que faltaba', async () => {
    const h = build({ payments: [report(50, 40, 'diner', { receipt_s3_key: null })] });
    await expect(as(() => h.service.correct(1, 50, DTO, undefined, 'diner')))
      .rejects.toEqual(code('REPORTED_PAYMENT_RECEIPT_REQUIRED_001'));
  });

  it('lo que caja ya registró no se corrige; el comensal no toca lo del mesero', async () => {
    const closed = build({ payments: [report(50, 40, 'staff', { state: 'succeeded' })] });
    await expect(as(() => closed.service.correctAsStaff(1, 50, DTO))).rejects.toEqual(code('REPORTED_PAYMENT_CLOSED_001'));
    const staff = build({ payments: [report(50, 40)] });
    await expect(as(() => staff.service.withdraw(1, 50, 'diner'))).rejects.toEqual(code('PAYVAL_PAYMENT_NOT_FOUND'));
  });

  it('corregir deja en el historial qué cambió y le vuelve a avisar a caja', async () => {
    const h = build({ payments: [report(50, 40)] });
    await as(() => h.service.correctAsStaff(1, 50, { ...DTO, store_payment_method_id: 11, amount: 60 }));
    expect(h.history.record).toHaveBeenCalledWith(h.prisma, expect.objectContaining({
      type: 'payment_report_corrected', paymentId: 50, amount: 60,
      payload: { from_amount: 40, from_method: 'Nequi', to_method: 'Efectivo' },
    }));
    expect(h.notifications.createAndBroadcast).toHaveBeenCalledTimes(1);
    expect(h.notifications.createAndBroadcast.mock.calls[0][2]).toContain('corregido');
  });

  it('repetir el mismo envío no crea otro aviso; con otro monto sí es otro', async () => {
    const sent = report(50, 40, 'staff', {
      gateway_response: { reported_payment: { ...mark('staff'), request_key: 'k-1' } },
    });
    const h = build({ payments: [sent] });
    await as(() => h.service.reportAsStaff(1, { ...DTO, idempotency_key: 'k-1' }, FILE));
    expect(h.prisma.payments.create).not.toHaveBeenCalled();
    expect(h.uploads.uploadForOrderPayment).not.toHaveBeenCalled();
    expect(h.notifications.createAndBroadcast).not.toHaveBeenCalled();
    await as(() => h.service.reportAsStaff(1, { ...DTO, amount: 30, idempotency_key: 'k-1' }, FILE));
    expect(h.prisma.payments.create).toHaveBeenCalledTimes(1);
  });

  describe('el que Pagos rechazó', () => {
    const rejected = (id: number, amount: number) => report(id, amount, 'staff', {
      receipt_uploaded_at: new Date('2026-12-29T09:00:00Z'),
      gateway_response: { reported_payment: mark('staff'), metadata: { bank_rejected_at: '2026-12-29T10:00:00.000Z' } },
    });

    it('se ve como rechazado y no aparta saldo', async () => {
      const h = build({ payments: [rejected(50, 100)] });
      const view = await as(() => h.service.forOrder(1));
      expect(view).toMatchObject({ available: 100, reports: [{ payment_id: 50, rejected: true }] });
    });

    it('un aviso nuevo por el mismo dinero lo reemplaza', async () => {
      const h = build({ payments: [rejected(50, 100)] });
      await as(() => h.service.reportAsStaff(1, { ...DTO, amount: 100 }, FILE));
      expect(h.prisma.payments.create).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(h.prisma.payments.updateMany.mock.calls)).toContain('"state":"cancelled"');
    });

    it('si el nuevo cabe sin ocupar su lugar, los dos quedan', async () => {
      const h = build({ payments: [rejected(50, 40)] });
      await as(() => h.service.reportAsStaff(1, { ...DTO, amount: 60 }, FILE));
      expect(h.prisma.payments.updateMany).not.toHaveBeenCalled();
    });

    it('corregirlo pide otro comprobante', async () => {
      const h = build({ payments: [rejected(50, 40)] });
      await expect(as(() => h.service.correctAsStaff(1, 50, DTO)))
        .rejects.toEqual(code('REPORTED_PAYMENT_RECEIPT_REQUIRED_001'));
      await as(() => h.service.correctAsStaff(1, 50, DTO, FILE));
      expect(h.uploads.uploadForOrderPayment).toHaveBeenCalledWith(1, 50, FILE, expect.any(Function));
    });
  });

  describe('el que esperaba al banco y Pagos rechazó', () => {
    const awaitedAndRejected = (source: string) => report(50, 40, source, {
      receipt_uploaded_at: new Date('2026-12-29T09:00:00Z'),
      gateway_response: {
        reported_payment: mark(source), table_session_id: 77,
        metadata: {
          is_pos_payment: true, awaiting_bank: true, awaiting_since: '2026-12-29T09:30:00.000Z',
          bank_rejected_at: '2026-12-29T10:00:00.000Z',
        },
      },
    });
    /** El aviso como queda guardado después de corregirlo. */
    const corrected = async (source: 'staff' | 'diner', methodId: number, file?: Express.Multer.File) => {
      const before = awaitedAndRejected(source);
      const h = build({ payments: [before] });
      const save = async (_order: number, _payment: number, _file: unknown, alongside: any) => alongside(h.prisma);
      h.uploads.uploadForDiner.mockImplementation(save);
      h.uploads.uploadForOrderPayment.mockImplementation(save);
      await as(() => h.service.correct(1, 50, { ...DTO, store_payment_method_id: methodId }, file, source));
      const { data } = h.prisma.payments.updateMany.mock.calls[0][0];
      return { ...before, ...data, ...(file ? { receipt_uploaded_at: new Date() } : {}) };
    };

    it.each([
      ['el comensal pasa a efectivo', 'diner' as const, undefined],
      ['el mesero cambia de método con otro comprobante', 'staff' as const, FILE],
    ])('%s: deja de esperar al banco y se puede corregir o retirar', async (_name, source, file) => {
      const row = await corrected(source, 11, file);
      expect(row.gateway_response).toMatchObject({ method_type: 'cash', table_session_id: 77, reported_payment: { source } });
      expect(row.gateway_response.metadata).toEqual({ is_pos_payment: true });
      expect(isAwaitingBank(row)).toBe(false);
      expect(() => assertNoTransferAwaited([row])).not.toThrow();
      const again = build({ payments: [row] });
      await as(() => again.service.withdraw(1, 50, source));
      expect(again.prisma.payments.updateMany.mock.calls[0][0].data.state).toBe('cancelled');
    });

    it('sigue siendo transferencia, con otro comprobante: vuelve a esperar al banco', async () => {
      expect(isAwaitingBank(await corrected('staff', 10, FILE))).toBe(true);
    });
  });

  it('retirarlo lo anula y queda en el historial', async () => {
    const h = build({ payments: [report(50, 40)] });
    await as(() => h.service.withdrawAsStaff(1, 50));
    expect(h.prisma.payments.updateMany.mock.calls[0][0].data.state).toBe('cancelled');
    expect(h.history.record).toHaveBeenCalledWith(h.prisma, expect.objectContaining({ type: 'payment_cancelled', paymentId: 50 }));
  });

  it('caja ve qué falta por registrar, con la mesa y quién avisó', async () => {
    const h = build({ payments: [report(50, 40), report(51, 10, 'diner')] });
    const rows = await as(() => h.service.listOpen(), ['cashier']);
    expect(rows).toEqual([
      expect.objectContaining({ payment_id: 50, order_number: 'P-1', table_name: '5', source: 'staff', reported_by: 'M', has_receipt: true }),
      expect.objectContaining({ payment_id: 51, source: 'diner' }),
    ]);
    const view = await as(() => h.service.forOrder(1));
    expect(view).toMatchObject({ balance_due: 100, available: 50, can_report: true, can_register: false });
    expect(view.methods.map((method) => method.type)).toEqual(['bank_transfer', 'cash']);
  });
});
