import { mockRequestContext } from 'src/testing/prisma-mock';
import { ErrorCodes } from 'src/common/errors/error-codes';
import { VendixHttpException } from 'src/common/errors/vendix-http.exception';
import { PaymentValidationRevertService } from './payment-validation-revert.service';

const REF = 'order_payment:10';

const validatedRecord = (overrides: Record<string, unknown> = {}) => ({
  id: 50,
  status: 'validated',
  notice_id: 1,
  ...overrides,
});

function build(
  opts: {
    record?: any;
    payment?: any;
    use?: any;
    notice?: any;
  } = {},
) {
  const state = {
    uses: opts.use === null ? [] : [opts.use ?? { id: 5, notice_id: 1, source_type: 'order_payment', source_id: 10 }],
    notice: { id: 1, status: 'assigned', status_reason: null, ...(opts.notice ?? {}) } as any,
    events: [] as any[],
  };
  const prisma: any = {
    payment_validation_records: {
      findFirst: jest.fn(async () => (opts.record === null ? null : (opts.record ?? validatedRecord()))),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    payments: {
      findFirst: jest.fn(async () =>
        opts.payment === null
          ? null
          : (opts.payment ?? {
              id: 10,
              state: 'succeeded',
              order_id: 910,
              orders: {
                id: 910,
                payments: [{ id: 10, state: 'succeeded' }, { id: 11, state: 'cancelled' }],
              },
            }),
      ),
    },
    $queryRaw: jest.fn(async () => [{ ...state.notice }]),
    bank_payment_notice_uses: {
      findFirst: jest.fn(async () => state.uses[0] ?? null),
      deleteMany: jest.fn(async () => {
        state.uses = [];
        return { count: 1 };
      }),
    },
    bank_payment_notices: {
      update: jest.fn(async ({ data }: any) => Object.assign(state.notice, data)),
    },
    payment_validation_events: {
      create: jest.fn(async ({ data }: any) => {
        state.events.push(data);
        return data;
      }),
    },
  };
  prisma.$transaction = jest.fn(async (cb: any) => cb(prisma));
  const orderFlow = { cancelPayment: jest.fn().mockResolvedValue({ id: 910 }) };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const service = new PaymentValidationRevertService(prisma, orderFlow as any, audit as any);
  return { service, prisma, state, orderFlow, audit };
}

const codeOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return (error as VendixHttpException).errorCode;
  }
  return null;
};

beforeEach(() => {
  mockRequestContext({ store_id: 100, organization_id: 1, user_id: 7 });
});
afterEach(() => jest.restoreAllMocks());

describe('PaymentValidationRevertService.revert', () => {
  it('anticipo: 409 no soportado y no anula nada', async () => {
    const { service, orderFlow } = build();
    expect(await codeOf(service.revert('payment_request:3', { reason: 'error de monto' }, 'a@b.co'))).toBe(
      ErrorCodes.PAYVAL_REVERT_UNSUPPORTED.code,
    );
    expect(orderFlow.cancelPayment).not.toHaveBeenCalled();
  });

  it.each([
    ['sin registro', null],
    ['pendiente', validatedRecord({ status: 'pending' })],
    ['rechazado', validatedRecord({ status: 'rejected' })],
  ])('registro %s: 409 no validado', async (_label, record) => {
    const { service, orderFlow } = build({ record });
    expect(await codeOf(service.revert(REF, { reason: 'error de monto' }, 'a@b.co'))).toBe(
      ErrorCodes.PAYVAL_REVERT_NOT_VALIDATED.code,
    );
    expect(orderFlow.cancelPayment).not.toHaveBeenCalled();
  });

  it('pago inexistente en la tienda: 404', async () => {
    const { service, orderFlow } = build({ payment: null });
    expect(await codeOf(service.revert(REF, { reason: 'error de monto' }, 'a@b.co'))).toBe(
      ErrorCodes.PAYVAL_PAYMENT_NOT_FOUND.code,
    );
    expect(orderFlow.cancelPayment).not.toHaveBeenCalled();
  });

  it('orden con otro pago activo: 409 multi pago y no anula', async () => {
    const { service, orderFlow } = build({
      payment: {
        id: 10,
        state: 'succeeded',
        order_id: 910,
        orders: { id: 910, payments: [{ id: 10, state: 'succeeded' }, { id: 11, state: 'pending' }] },
      },
    });
    expect(await codeOf(service.revert(REF, { reason: 'error de monto' }, 'a@b.co'))).toBe(
      ErrorCodes.PAYVAL_REVERT_MULTI_LEG.code,
    );
    expect(orderFlow.cancelPayment).not.toHaveBeenCalled();
  });

  it('motivo corto: error antes de tocar nada', async () => {
    const { service, prisma, orderFlow } = build();
    expect(await codeOf(service.revert(REF, { reason: ' a ' }, 'a@b.co'))).toBe(
      ErrorCodes.PAYVAL_REJECT_REASON_REQUIRED.code,
    );
    expect(prisma.payment_validation_records.findFirst).not.toHaveBeenCalled();
    expect(orderFlow.cancelPayment).not.toHaveBeenCalled();
  });

  it('camino feliz: anula, libera el aviso, rechaza el registro, eventos y auditoría', async () => {
    const { service, prisma, state, orderFlow, audit } = build();

    const result = await service.revert(REF, { reason: '  error de monto ' }, 'a@b.co');

    expect(orderFlow.cancelPayment).toHaveBeenCalledTimes(1);
    expect(orderFlow.cancelPayment).toHaveBeenCalledWith(910, { reason: 'error de monto' }, 'a@b.co');
    expect(prisma.bank_payment_notice_uses.deleteMany).toHaveBeenCalledWith({
      where: { id: 5, store_id: 100 },
    });
    expect(state.notice.status).toBe('unassigned');
    expect(prisma.payment_validation_records.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 50, store_id: 100, status: 'validated' },
        data: expect.objectContaining({
          status: 'rejected',
          rejected_by_user_id: 7,
          rejection_reason: 'error de monto',
          rejected_at: expect.any(Date),
        }),
      }),
    );
    expect(state.events.map((e) => e.action)).toEqual(['validation_reverted', 'notice_released']);
    expect(state.events[0]).toEqual(
      expect.objectContaining({
        store_id: 100,
        record_id: 50,
        reason: 'error de monto',
        payload: { notice_id: 1, order_id: 910, payment_already_voided: false },
      }),
    );
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'payment_validation.reverted',
        resource: 'payment_validation_records',
        storeId: 100,
        oldValues: { status: 'validated', notice_id: 1 },
        newValues: { status: 'rejected', reason: 'error de monto' },
      }),
    );
    expect(result).toEqual({ ref: REF, order_id: 910, released_notice_id: 1 });
  });

  it('aviso con status_reason vuelve a no confiable', async () => {
    const { service, state } = build({ notice: { status_reason: 'spf_fail' } });
    await service.revert(REF, { reason: 'error de monto' }, 'a@b.co');
    expect(state.notice.status).toBe('untrusted');
  });

  it('sin uso de aviso: revierte igual, sin liberar ni evento de aviso', async () => {
    const { service, prisma, state } = build({ use: null, record: validatedRecord({ notice_id: null }) });
    const result = await service.revert(REF, { reason: 'error de monto' }, 'a@b.co');
    expect(prisma.bank_payment_notice_uses.deleteMany).not.toHaveBeenCalled();
    expect(state.events.map((e) => e.action)).toEqual(['validation_reverted']);
    expect(result.released_notice_id).toBeNull();
  });

  it('si cancelPayment falla: propaga y no toca aviso, registro ni auditoría', async () => {
    const { service, prisma, orderFlow, audit } = build();
    orderFlow.cancelPayment.mockRejectedValueOnce(
      new VendixHttpException(ErrorCodes.ORD_PAYMENT_CANCEL_FINISHED_001),
    );
    expect(await codeOf(service.revert(REF, { reason: 'error de monto' }, 'a@b.co'))).toBe(
      ErrorCodes.ORD_PAYMENT_CANCEL_FINISHED_001.code,
    );
    expect(prisma.bank_payment_notice_uses.deleteMany).not.toHaveBeenCalled();
    expect(prisma.payment_validation_records.updateMany).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('falla de contabilidad posterior: no lanza y avisa con warning', async () => {
    const { service, prisma } = build();
    prisma.$transaction.mockRejectedValueOnce(new Error('db caída'));
    const result = await service.revert(REF, { reason: 'error de monto' }, 'a@b.co');
    expect(result).toEqual({
      ref: REF,
      order_id: 910,
      released_notice_id: null,
      warning: 'PAYVAL_REVERT_BOOKKEEPING_FAILED',
    });
  });

  it('alcance de tienda: registro, pago y uso se filtran por store_id', async () => {
    const { service, prisma } = build();
    await service.revert(REF, { reason: 'error de monto' }, 'a@b.co');
    expect(prisma.payment_validation_records.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ store_id: 100, source_type: 'order_payment', source_id: 10 }),
      }),
    );
    expect(prisma.payments.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 10, orders: { store_id: 100 } }) }),
    );
    expect(prisma.bank_payment_notice_uses.findFirst).toHaveBeenCalledWith({
      where: { store_id: 100, source_type: 'order_payment', source_id: 10 },
    });
  });

  it('reintento tras la advertencia: el pago ya anulado no se vuelve a anular y se libera el aviso', async () => {
    const { service, prisma, state, orderFlow } = build();
    prisma.$transaction.mockRejectedValueOnce(new Error('db caída'));
    const first = await service.revert(REF, { reason: 'error de monto' }, 'a@b.co');
    expect(first.warning).toBe('PAYVAL_REVERT_BOOKKEEPING_FAILED');
    expect(orderFlow.cancelPayment).toHaveBeenCalledTimes(1);

    // The payment is now voided (cancelPayment committed), the record still «validated».
    prisma.payments.findFirst.mockResolvedValueOnce({
      id: 10,
      state: 'cancelled',
      order_id: 910,
      orders: { id: 910, payments: [{ id: 10, state: 'cancelled' }] },
    });
    const second = await service.revert(REF, { reason: 'error de monto' }, 'a@b.co');

    expect(orderFlow.cancelPayment).toHaveBeenCalledTimes(1);
    expect(second).toEqual({ ref: REF, order_id: 910, released_notice_id: 1 });
    expect(state.notice.status).toBe('unassigned');
    expect(state.events[0].payload).toEqual({ notice_id: 1, order_id: 910, payment_already_voided: true });
  });

  it('pago anulado desde la orden («Anular pago»): completa la reversión sin anular otra vez', async () => {
    const { service, orderFlow, prisma } = build({
      payment: {
        id: 10,
        state: 'cancelled',
        order_id: 910,
        orders: { id: 910, payments: [{ id: 10, state: 'cancelled' }, { id: 12, state: 'succeeded' }] },
      },
    });
    const result = await service.revert(REF, { reason: 'anulado en la orden' }, 'a@b.co');
    expect(orderFlow.cancelPayment).not.toHaveBeenCalled();
    expect(prisma.payment_validation_records.updateMany).toHaveBeenCalled();
    expect(result.released_notice_id).toBe(1);
  });

  it('pago en otro estado (pendiente, fallido): 409 no validado y no toca nada', async () => {
    const { service, orderFlow, prisma } = build({
      payment: { id: 10, state: 'pending', order_id: 910, orders: { id: 910, payments: [{ id: 10, state: 'pending' }] } },
    });
    expect(await codeOf(service.revert(REF, { reason: 'error de monto' }, 'a@b.co'))).toBe(
      ErrorCodes.PAYVAL_REVERT_NOT_VALIDATED.code,
    );
    expect(orderFlow.cancelPayment).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('doble reversión concurrente: la segunda no deja otro evento ni libera dos veces', async () => {
    const { service, prisma, state, audit } = build({
      payment: { id: 10, state: 'cancelled', order_id: 910, orders: { id: 910, payments: [{ id: 10, state: 'cancelled' }] } },
    });
    prisma.payment_validation_records.updateMany.mockResolvedValueOnce({ count: 0 });

    expect(await codeOf(service.revert(REF, { reason: 'error de monto' }, 'a@b.co'))).toBe(
      ErrorCodes.PAYVAL_REVERT_NOT_VALIDATED.code,
    );
    expect(prisma.bank_payment_notice_uses.deleteMany).not.toHaveBeenCalled();
    expect(state.events).toEqual([]);
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('quien anuló gana la carrera de anular pero otro cerró el registro: responde éxito, sin segundo evento', async () => {
    const { service, prisma, state, audit, orderFlow } = build();
    prisma.payment_validation_records.updateMany.mockResolvedValueOnce({ count: 0 });

    const result = await service.revert(REF, { reason: 'error de monto' }, 'a@b.co');

    expect(orderFlow.cancelPayment).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ ref: REF, order_id: 910, released_notice_id: null });
    expect(prisma.bank_payment_notice_uses.deleteMany).not.toHaveBeenCalled();
    expect(state.events).toEqual([]);
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('un pago captured no se ofrece a revertir (cancelPayment no lo anula)', async () => {
    const { service, orderFlow } = build({
      payment: { id: 10, state: 'captured', order_id: 910, orders: { id: 910, payments: [{ id: 10, state: 'captured' }] } },
    });
    expect(await codeOf(service.revert(REF, { reason: 'error de monto' }, 'a@b.co'))).toBe(
      ErrorCodes.PAYVAL_REVERT_NOT_VALIDATED.code,
    );
    expect(orderFlow.cancelPayment).not.toHaveBeenCalled();
  });
});
