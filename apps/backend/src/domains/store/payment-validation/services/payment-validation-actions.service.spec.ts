import { mockRequestContext } from 'src/testing/prisma-mock';
import { PaymentValidationActionsService } from './payment-validation-actions.service';

jest.mock('../../orders/order-flow/order-flow.service', () => ({
  OrderFlowService: class {},
  isManualConfirmationPending: () => true,
}));
jest.mock('../../payment-requests/payment-requests.service', () => ({
  PaymentRequestsService: class {},
}));

const REGISTERED = new Date('2026-12-01T10:00:00.000Z');
const USED_AT = new Date('2026-12-01T10:30:00.000Z');

const loaded = (overrides: Record<string, unknown> = {}) => ({
  ref: 'order_payment:10',
  source_type: 'order_payment',
  source_id: 10,
  amount: 100000,
  registered_at: REGISTERED,
  channel: 'ecommerce',
  customer_name: 'Juan Pérez',
  bank_account_id: null,
  receipt_reference: null,
  order_id: 910,
  pending_basis: true,
  resubmitted_at: null,
  ...overrides,
});

const noticeRow = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  status: 'unassigned',
  parse_status: 'template',
  amount: '100000',
  occurred_at: new Date(REGISTERED.getTime() + 3 * 60_000),
  payer_name: 'JUAN PEREZ',
  reference: null,
  ...overrides,
});

function build(opts: { notices?: Record<number, any>; record?: any; payment?: any } = {}) {
  const state = {
    notices: { 1: noticeRow(), ...(opts.notices ?? {}) } as Record<number, any>,
    uses: [] as any[],
    useSeq: 1,
    records: [] as any[],
    events: [] as any[],
  };
  if (opts.record) state.records.push({ id: 50, ...opts.record });

  const prisma: any = {
    // Estado real del pago al releer tras un error del confirmador (D16).
    payments: { findFirst: jest.fn(async () => ({ state: 'pending' })) },
    payment_requests: { findFirst: jest.fn(async () => ({ status: 'awaiting_confirmation' })) },
    $queryRaw: jest.fn(async (_strings: unknown, id: number) =>
      state.notices[id] ? [{ ...state.notices[id] }] : [],
    ),
    bank_payment_notice_uses: {
      findFirst: jest.fn(async ({ where }: any) =>
        state.uses.find(
          (u) =>
            (where.notice_id === undefined || u.notice_id === where.notice_id) &&
            (where.source_type === undefined || u.source_type === where.source_type) &&
            (where.source_id === undefined || u.source_id === where.source_id),
        ) ?? null,
      ),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: state.useSeq++, used_at: USED_AT, ...data };
        state.uses.push(row);
        return row;
      }),
      deleteMany: jest.fn(async ({ where }: any) => {
        state.uses = state.uses.filter((u) => u.id !== where.id);
        return { count: 1 };
      }),
    },
    bank_payment_notices: {
      update: jest.fn(async ({ where, data }: any) => {
        Object.assign(state.notices[where.id], data);
        return state.notices[where.id];
      }),
    },
    payment_validation_records: {
      findFirst: jest.fn(async () => state.records[0] ?? null),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: 50 + state.records.length, ...data };
        state.records.push(row);
        return { id: row.id };
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const row = state.records.find((r) => r.id === where.id);
        Object.assign(row, data);
        return { id: row.id };
      }),
    },
    payment_validation_events: {
      create: jest.fn(async ({ data }: any) => {
        state.events.push(data);
        return data;
      }),
    },
  };
  prisma.$transaction = jest.fn(async (cb: any) => cb(prisma));

  const orderFlow = {
    confirmPayment: jest.fn().mockResolvedValue({ payment_confirmation_applied: true }),
    rejectManualPayment: jest.fn().mockResolvedValue({ order_id: 910, payment_id: 10, order_state: 'pending_payment' }),
  };
  const requests = {
    confirm: jest.fn().mockResolvedValue({}),
    reject: jest.fn().mockResolvedValue({}),
  };
  const matching = {
    loadMatchablePayment: jest.fn().mockResolvedValue(opts.payment ?? loaded()),
    candidatesForPayment: jest.fn().mockResolvedValue({
      assistant_enabled: true,
      candidates: [
        { notice_id: 1, payment_ref: 'order_payment:10', score: 90, band: 'verified', explanation: 'Valor exacto', ambiguous: false, trusted: true },
      ],
    }),
    getSettings: jest.fn().mockResolvedValue({
      exists: true, enabled: true, window_before_minutes: 10, window_after_minutes: 4320, pos_window_minutes: 15,
      amount_tolerance_abs: 0, amount_tolerance_pct: 0, destination_bank_account_ids: [],
    }),
  };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const service = new PaymentValidationActionsService(
    prisma,
    orderFlow as any,
    requests as any,
    matching as any,
    audit as any,
  );
  return { service, prisma, state, orderFlow, requests, matching, audit };
}

beforeEach(() => {
  mockRequestContext({ store_id: 100, organization_id: 1, user_id: 7 });
});
afterEach(() => jest.restoreAllMocks());

describe('PaymentValidationActionsService.validate', () => {
  it('sin aviso: usa el confirmador existente, guarda el registro, el evento y la auditoría', async () => {
    const { service, orderFlow, state, audit } = build();

    const result = await service.validate('order_payment:10');

    expect(orderFlow.confirmPayment).toHaveBeenCalledWith(910, {
      source: 'http',
      paymentId: 10,
      manualValidation: true,
    });
    expect(result).toMatchObject({ payment_ref: 'order_payment:10', status: 'validated', notice_id: null });
    expect(state.uses).toHaveLength(0);
    expect(state.records[0]).toMatchObject({
      store_id: 100,
      source_type: 'order_payment',
      source_id: 10,
      status: 'validated',
      validation_source: 'manual',
      notice_id: null,
      validated_by_user_id: 7,
    });
    expect(state.events.map((e) => e.action)).toEqual(['validated']);
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 7,
        storeId: 100,
        organizationId: 1,
        action: 'payment.validated',
        resource: 'payments',
        resourceId: 10,
      }),
    );
  });

  it('anticipo: confirma con PaymentRequestsService.confirm', async () => {
    const { service, orderFlow, requests } = build({
      payment: loaded({ ref: 'payment_request:7', source_type: 'payment_request', source_id: 7, order_id: null }),
    });
    await service.validate('payment_request:7');
    expect(requests.confirm).toHaveBeenCalledWith(7);
    expect(orderFlow.confirmPayment).not.toHaveBeenCalled();
  });

  it('con aviso: reserva el uso ANTES de confirmar, guarda puntaje y eventos', async () => {
    const { service, orderFlow, state, audit } = build();
    let usesAtConfirm = -1;
    let noticeStatusAtConfirm = '';
    orderFlow.confirmPayment.mockImplementation(async () => {
      usesAtConfirm = state.uses.length;
      noticeStatusAtConfirm = state.notices[1].status;
      return { payment_confirmation_applied: true };
    });

    const result = await service.validate('order_payment:10', { notice_id: 1 });

    expect(usesAtConfirm).toBe(1);
    expect(noticeStatusAtConfirm).toBe('assigned');
    expect(state.uses[0]).toMatchObject({
      store_id: 100,
      notice_id: 1,
      source_type: 'order_payment',
      source_id: 10,
      used_by_user_id: 7,
      method: 'manual',
    });
    expect(result).toMatchObject({ notice_id: 1, score: 90, explanation: 'Valor exacto' });
    expect(state.records[0]).toMatchObject({ notice_id: 1, score: 90, explanation: 'Valor exacto' });
    expect(state.events.map((e) => e.action)).toEqual(['validated', 'notice_linked']);
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ notice_id: 1 }) }),
    );
  });

  it('el mismo aviso dos veces: 409 con el pago donde se usó y no confirma el segundo (S4)', async () => {
    const first = build();
    await first.service.validate('order_payment:10', { notice_id: 1 });

    // Mismo estado de avisos/usos, otro pago.
    const second = build();
    second.state.uses = first.state.uses;
    second.state.notices = first.state.notices;
    second.matching.loadMatchablePayment.mockResolvedValue(
      loaded({ ref: 'order_payment:11', source_id: 11, order_id: 911 }),
    );

    await expect(second.service.validate('order_payment:11', { notice_id: 1 })).rejects.toMatchObject({
      errorCode: 'PAYVAL_NOTICE_ALREADY_USED',
      response: { details: { payment_ref: 'order_payment:10', used_at: USED_AT } },
    });
    expect(second.orderFlow.confirmPayment).not.toHaveBeenCalled();
    expect(second.state.uses).toHaveLength(1);
  });

  it('si el confirmador falla: deshace el uso, restaura el estado del aviso y relanza', async () => {
    const { service, orderFlow, state, audit } = build({ notices: { 1: noticeRow({ status: 'untrusted' }) } });
    orderFlow.confirmPayment.mockRejectedValue(new Error('boom'));

    await expect(
      service.validate('order_payment:10', { notice_id: 1, acknowledge_untrusted: true }),
    ).rejects.toThrow('boom');

    expect(state.uses).toHaveLength(0);
    expect(state.notices[1].status).toBe('untrusted');
    expect(state.records).toHaveLength(0);
    expect(state.events).toHaveLength(0);
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('si el confirmador falla DESPUÉS de su commit: conserva el aviso, registra la validación y relanza', async () => {
    const { VendixHttpException } = jest.requireActual('../../../../common/errors/vendix-http.exception');
    const { ErrorCodes } = jest.requireActual('../../../../common/errors/error-codes');
    const { service, orderFlow, prisma, state, audit } = build();
    // El confirmador cobró el pago y falló después de su commit.
    prisma.payments.findFirst.mockResolvedValue({ state: 'succeeded' });
    orderFlow.confirmPayment.mockRejectedValue(
      new VendixHttpException(ErrorCodes.POS_TABLE_SESSION_PROJECTION_FAILED_001),
    );

    await expect(service.validate('order_payment:10', { notice_id: 1 })).rejects.toMatchObject({
      errorCode: 'POS_TABLE_SESSION_PROJECTION_FAILED_001',
    });

    expect(state.uses).toHaveLength(1);
    expect(state.notices[1].status).toBe('assigned');
    expect(state.records).toHaveLength(1);
    expect(state.records[0]).toMatchObject({ status: 'validated', notice_id: 1 });
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'payment.validated' }));
  });

  it('si tras el error no se puede releer el pago: el aviso queda retenido y el pago no se marca validado', async () => {
    const { service, orderFlow, prisma, state, audit } = build();
    prisma.payments.findFirst.mockRejectedValue(new Error('db down'));
    orderFlow.confirmPayment.mockRejectedValue(new Error('boom'));

    await expect(service.validate('order_payment:10', { notice_id: 1 })).rejects.toThrow('boom');

    expect(state.uses).toHaveLength(1);
    expect(state.notices[1].status).toBe('assigned');
    expect(state.records).toHaveLength(0);
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('carrera: la orden se canceló antes de confirmar; el pago no se cobró, se libera el aviso y no se valida', async () => {
    const { service, orderFlow, prisma, state, audit } = build();
    orderFlow.confirmPayment.mockResolvedValue({ payment_confirmation_applied: false });
    prisma.payments.findFirst.mockResolvedValue({ state: 'cancelled' });

    await expect(service.validate('order_payment:10', { notice_id: 1 })).rejects.toMatchObject({
      errorCode: 'PAYVAL_PAYMENT_NOT_PENDING',
    });
    expect(state.uses).toHaveLength(0);
    expect(state.notices[1].status).toBe('unassigned');
    expect(state.records).toHaveLength(0);
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('carrera: el anticipo se rechazó en paralelo; se libera el aviso y no se valida', async () => {
    const { service, requests, prisma, state, audit } = build({
      payment: loaded({ ref: 'payment_request:7', source_type: 'payment_request', source_id: 7, order_id: null }),
    });
    requests.confirm.mockRejectedValue(new Error('PAYMENT_REQUEST_INVALID_STATE'));
    prisma.payment_requests.findFirst.mockResolvedValue({ status: 'pending' });

    await expect(service.validate('payment_request:7', { notice_id: 1 })).rejects.toThrow('PAYMENT_REQUEST_INVALID_STATE');
    expect(state.uses).toHaveLength(0);
    expect(state.records).toHaveLength(0);
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('confirmPayment que no aplica: PAYVAL_PAYMENT_NOT_PENDING y libera el aviso', async () => {
    const { service, orderFlow, state } = build();
    orderFlow.confirmPayment.mockResolvedValue({ payment_confirmation_applied: false });

    await expect(service.validate('order_payment:10', { notice_id: 1 })).rejects.toMatchObject({
      errorCode: 'PAYVAL_PAYMENT_NOT_PENDING',
    });
    expect(state.uses).toHaveLength(0);
    expect(state.notices[1].status).toBe('unassigned');
  });

  it('aviso no confiable exige confirmación explícita; con ella valida', async () => {
    const { service, orderFlow, state } = build({ notices: { 1: noticeRow({ status: 'untrusted' }) } });

    await expect(service.validate('order_payment:10', { notice_id: 1 })).rejects.toMatchObject({
      errorCode: 'PAYVAL_NOTICE_UNTRUSTED_ACK_REQUIRED',
    });
    expect(orderFlow.confirmPayment).not.toHaveBeenCalled();
    expect(state.uses).toHaveLength(0);

    await service.validate('order_payment:10', { notice_id: 1, acknowledge_untrusted: true });
    expect(orderFlow.confirmPayment).toHaveBeenCalledTimes(1);
    expect(state.events.find((e) => e.action === 'notice_linked').payload.acknowledged_untrusted).toBe(true);
  });

  it('aviso con formato no reconocido también exige confirmación', async () => {
    const { service } = build({ notices: { 1: noticeRow({ parse_status: 'unrecognized' }) } });
    await expect(service.validate('order_payment:10', { notice_id: 1 })).rejects.toMatchObject({
      errorCode: 'PAYVAL_NOTICE_UNTRUSTED_ACK_REQUIRED',
    });
  });

  it('aviso descartado o ya asignado: PAYVAL_NOTICE_NOT_USABLE', async () => {
    for (const status of ['discarded', 'assigned']) {
      const { service, orderFlow } = build({ notices: { 1: noticeRow({ status }) } });
      await expect(
        service.validate('order_payment:10', { notice_id: 1, acknowledge_untrusted: true }),
      ).rejects.toMatchObject({ errorCode: 'PAYVAL_NOTICE_NOT_USABLE' });
      expect(orderFlow.confirmPayment).not.toHaveBeenCalled();
    }
  });

  it('aviso sin valor: PAYVAL_NOTICE_NOT_USABLE', async () => {
    const { service } = build({ notices: { 1: noticeRow({ amount: null }) } });
    await expect(service.validate('order_payment:10', { notice_id: 1 })).rejects.toMatchObject({
      errorCode: 'PAYVAL_NOTICE_NOT_USABLE',
    });
  });

  it('aviso inexistente (o de otra tienda): 404 PAYVAL_NOTICE_NOT_FOUND', async () => {
    const { service, orderFlow } = build();
    await expect(service.validate('order_payment:10', { notice_id: 999 })).rejects.toMatchObject({
      errorCode: 'PAYVAL_NOTICE_NOT_FOUND',
    });
    expect(orderFlow.confirmPayment).not.toHaveBeenCalled();
  });

  it('el pago ya consumió un aviso: PAYVAL_PAYMENT_ALREADY_HAS_NOTICE', async () => {
    const { service, state } = build({ notices: { 2: noticeRow({ id: 2 }) } });
    state.uses.push({ id: 90, notice_id: 2, source_type: 'order_payment', source_id: 10, used_at: USED_AT });
    await expect(service.validate('order_payment:10', { notice_id: 1 })).rejects.toMatchObject({
      errorCode: 'PAYVAL_PAYMENT_ALREADY_HAS_NOTICE',
    });
  });

  it('carrera: P2002 en el insert se traduce a 409 con el pago donde se usó', async () => {
    const { service, prisma, state } = build();
    prisma.bank_payment_notice_uses.create.mockImplementation(async () => {
      state.uses.push({ id: 5, notice_id: 1, source_type: 'order_payment', source_id: 55, used_at: USED_AT });
      throw Object.assign(new Error('unique'), { code: 'P2002' });
    });
    await expect(service.validate('order_payment:10', { notice_id: 1 })).rejects.toMatchObject({
      errorCode: 'PAYVAL_NOTICE_ALREADY_USED',
      response: { details: { payment_ref: 'order_payment:55' } },
    });
  });

  it('pago que ya no está pendiente: 409 PAYVAL_PAYMENT_NOT_PENDING, sin confirmar', async () => {
    const cases = [
      build({ payment: loaded({ pending_basis: false }) }),
      build({ record: { status: 'validated', rejected_at: null } }),
      build({ record: { status: 'rejected', rejected_at: new Date('2026-12-01T12:00:00Z') } }),
    ];
    for (const { service, orderFlow } of cases) {
      await expect(service.validate('order_payment:10')).rejects.toMatchObject({
        errorCode: 'PAYVAL_PAYMENT_NOT_PENDING',
      });
      expect(orderFlow.confirmPayment).not.toHaveBeenCalled();
    }
  });

  it('rechazado y re-subido después del rechazo: vuelve a poder validarse', async () => {
    const { service, orderFlow, state } = build({
      record: { status: 'rejected', rejected_at: new Date('2026-12-01T12:00:00Z') },
      payment: loaded({ resubmitted_at: new Date('2026-12-01T13:00:00Z') }),
    });
    await service.validate('order_payment:10');
    expect(orderFlow.confirmPayment).toHaveBeenCalledTimes(1);
    expect(state.records[0].status).toBe('validated');
  });

  it('pago inexistente: el 404 del cargador se propaga', async () => {
    const { service, matching } = build();
    const { VendixHttpException } = jest.requireActual('../../../../common/errors/vendix-http.exception');
    const { ErrorCodes } = jest.requireActual('../../../../common/errors/error-codes');
    matching.loadMatchablePayment.mockRejectedValue(new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_FOUND));
    await expect(service.validate('order_payment:10')).rejects.toMatchObject({ errorCode: 'PAYVAL_PAYMENT_NOT_FOUND' });
  });
});

describe('PaymentValidationActionsService.reject', () => {
  it.each([[''], ['  '], ['ab'], ['x'.repeat(501)]])('motivo inválido (%j): 400 PAYVAL_REJECT_REASON_REQUIRED', async (reason) => {
    const { service, orderFlow } = build();
    await expect(service.reject('order_payment:10', { reason })).rejects.toMatchObject({
      errorCode: 'PAYVAL_REJECT_REASON_REQUIRED',
    });
    expect(orderFlow.rejectManualPayment).not.toHaveBeenCalled();
  });

  it('orden: rechaza con el servicio de la orden, guarda registro, evento y auditoría', async () => {
    const { service, orderFlow, state, audit } = build();
    const result = await service.reject('order_payment:10', { reason: '  Comprobante ilegible  ' });

    expect(orderFlow.rejectManualPayment).toHaveBeenCalledWith(910, 10, 'Comprobante ilegible');
    expect(result).toMatchObject({ status: 'rejected', reason: 'Comprobante ilegible' });
    expect(state.records[0]).toMatchObject({
      status: 'rejected',
      rejected_by_user_id: 7,
      rejection_reason: 'Comprobante ilegible',
    });
    expect(state.records[0].rejected_at).toBeInstanceOf(Date);
    expect(state.events[0]).toMatchObject({ action: 'rejected', reason: 'Comprobante ilegible', actor_user_id: 7 });
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'payment.rejected', resource: 'payments', resourceId: 10 }),
    );
  });

  it('anticipo: rechaza con PaymentRequestsService.reject', async () => {
    const { service, requests } = build({
      payment: loaded({ ref: 'payment_request:7', source_type: 'payment_request', source_id: 7, order_id: null }),
    });
    await service.reject('payment_request:7', { reason: 'Monto incorrecto' });
    expect(requests.reject).toHaveBeenCalledWith(7, 'Monto incorrecto');
  });

  it('si el servicio de la orden falla no deja registro ni auditoría', async () => {
    const { service, orderFlow, state, audit } = build();
    orderFlow.rejectManualPayment.mockRejectedValue(new Error('no'));
    await expect(service.reject('order_payment:10', { reason: 'Motivo válido' })).rejects.toThrow('no');
    expect(state.records).toHaveLength(0);
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('pago ya rechazado sin comprobante nuevo: 409', async () => {
    const { service } = build({ record: { status: 'rejected', rejected_at: new Date('2026-12-01T12:00:00Z') } });
    await expect(service.reject('order_payment:10', { reason: 'Motivo válido' })).rejects.toMatchObject({
      errorCode: 'PAYVAL_PAYMENT_NOT_PENDING',
    });
  });
});

describe('PaymentValidationActionsService.linkNotice / discardNotice', () => {
  it('linkNotice valida el pago pendiente con ese aviso (ticket 13)', async () => {
    const { service, orderFlow, state } = build();
    const result = await service.linkNotice(1, { payment_ref: 'order_payment:10' });
    expect(orderFlow.confirmPayment).toHaveBeenCalledTimes(1);
    expect(state.uses[0]).toMatchObject({ notice_id: 1, source_id: 10 });
    expect(result.notice_id).toBe(1);
  });

  it('discardNotice: marca descartado, motivo manual, actor, fecha y auditoría', async () => {
    const { service, state, audit } = build();
    const result = await service.discardNotice(1, { reason: 'No es de esta tienda' });
    expect(result).toEqual({ notice_id: 1, status: 'discarded' });
    expect(state.notices[1]).toMatchObject({
      status: 'discarded',
      status_reason: 'manual',
      discarded_by_user_id: 7,
    });
    expect(state.notices[1].discarded_at).toBeInstanceOf(Date);
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'payment_notice.discarded',
        resource: 'bank_payment_notices',
        resourceId: 1,
        metadata: expect.objectContaining({ reason: 'No es de esta tienda' }),
      }),
    );
  });

  it('discardNotice con uso: 409 PAYVAL_NOTICE_ALREADY_USED; asignado/descartado: NOT_USABLE', async () => {
    const used = build();
    used.state.uses.push({ id: 1, notice_id: 1, source_type: 'order_payment', source_id: 10, used_at: USED_AT });
    await expect(used.service.discardNotice(1, { reason: 'Motivo válido' })).rejects.toMatchObject({
      errorCode: 'PAYVAL_NOTICE_ALREADY_USED',
    });

    for (const status of ['assigned', 'discarded']) {
      const { service, audit } = build({ notices: { 1: noticeRow({ status }) } });
      await expect(service.discardNotice(1, { reason: 'Motivo válido' })).rejects.toMatchObject({
        errorCode: 'PAYVAL_NOTICE_NOT_USABLE',
      });
      expect(audit.log).not.toHaveBeenCalled();
    }
  });

  it('discardNotice: motivo inválido 400, aviso inexistente 404; un aviso no confiable sí se descarta', async () => {
    const { service } = build({ notices: { 1: noticeRow({ status: 'untrusted' }) } });
    await expect(service.discardNotice(1, { reason: 'x' })).rejects.toMatchObject({
      errorCode: 'PAYVAL_REJECT_REASON_REQUIRED',
    });
    await expect(service.discardNotice(99, { reason: 'Motivo válido' })).rejects.toMatchObject({
      errorCode: 'PAYVAL_NOTICE_NOT_FOUND',
    });
    await expect(service.discardNotice(1, { reason: 'Motivo válido' })).resolves.toMatchObject({ status: 'discarded' });
  });
});
