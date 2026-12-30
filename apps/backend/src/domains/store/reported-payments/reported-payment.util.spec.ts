import {
  evidenceFromReport,
  isReportableMethod,
  isReportedAtTable,
  isReportedPayment,
  matchReportsToLegs,
  needsReceipt,
  settleReportsWithPayments,
} from './reported-payment.util';
import { resolveReportedPayments, rolesCanReport } from './reported-payments.settings';

const mark = { source: 'staff', by_user_id: 4, by_name: 'M', at: 'x' };

describe('QUI-1519: aviso de pago', () => {
  it('es un aviso solo mientras sigue pendiente', () => {
    expect(isReportedPayment({ state: 'pending', gateway_response: { reported_payment: mark } })).toBe(true);
    expect(isReportedPayment({ state: 'succeeded', gateway_response: { reported_payment: mark } })).toBe(false);
    expect(isReportedPayment({ state: 'pending', gateway_response: {} })).toBe(false);
    expect(isReportedAtTable({ state: 'pending', gateway_response: { reported_payment: mark } })).toBe(false);
    expect(isReportedAtTable({ state: 'pending', gateway_response: { reported_payment: mark, table_session_id: 7 } })).toBe(true);
  });

  it('no se avisa lo que confirma su plataforma, el saldo del cliente o el repartidor', () => {
    for (const type of ['wompi', 'wallet', 'addi', 'cash_on_delivery']) expect(isReportableMethod({ type })).toBe(false);
    expect(isReportableMethod({ type: 'cash', processing_mode: 'ON_DELIVERY' })).toBe(false);
    for (const type of ['cash', 'card', 'bank_transfer', 'voucher', 'paypal']) expect(isReportableMethod({ type })).toBe(true);
  });

  it('el mesero siempre sube comprobante; el comensal no lo necesita para pedir que le cobren en efectivo', () => {
    expect(needsReceipt('staff', 'cash')).toBe(true);
    expect(needsReceipt('diner', 'bank_transfer')).toBe(true);
    expect(needsReceipt('diner', 'cash')).toBe(false);
  });

  it('cada tramo toma el aviso de su método, primero el del mismo valor; otro método no toma ninguno', () => {
    const reports = [
      { id: 1, store_payment_method_id: 10, amount: 50 },
      { id: 2, store_payment_method_id: 10, amount: 30 },
      { id: 3, store_payment_method_id: 20, amount: 20 },
    ];
    const legs = [
      { store_payment_method_id: 10, amount: 30 },
      { store_payment_method_id: 10, amount: 45 },
      { store_payment_method_id: 99, amount: 20 },
    ];
    expect(matchReportsToLegs(reports, legs).map((report) => report?.id ?? null)).toEqual([2, 1, null]);
  });

  it('el pago hereda comprobante y referencia sin pisar lo que caja escribió', () => {
    const report = { id: 1, receipt_s3_key: 'k', receipt_uploaded_at: null, gateway_reference: 'A' };
    expect(evidenceFromReport(report, {})).toEqual({ receipt_s3_key: 'k', receipt_uploaded_at: null, gateway_reference: 'A' });
    expect(evidenceFromReport(report, { receipt_s3_key: 'z', gateway_reference: 'B' })).toEqual({});
  });

  it('cierra el aviso que se registró y le pasa el comprobante al pago; el otro queda abierto', async () => {
    const tx = { payments: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), update: jest.fn() } };
    await settleReportsWithPayments(
      tx as never,
      [
        { id: 1, store_payment_method_id: 10, amount: 50, receipt_s3_key: 'k', gateway_response: { reported_payment: mark } },
        { id: 2, store_payment_method_id: 20, amount: 20 },
      ],
      [{ id: 90, store_payment_method_id: 10, amount: 50 }],
    );
    expect(tx.payments.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.payments.updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: 1, state: 'pending' },
      data: { state: 'cancelled', gateway_response: { reported_payment: mark, registered_as_payment_id: 90 } },
    });
    expect(tx.payments.update).toHaveBeenCalledWith({ where: { id: 90 }, data: expect.objectContaining({ receipt_s3_key: 'k' }) });
  });

  it('si el cobro queda esperando al banco cierra todos, y no hereda del que otro ya cerró', async () => {
    const updateMany = jest.fn().mockResolvedValueOnce({ count: 0 }).mockResolvedValue({ count: 1 });
    const tx = { payments: { updateMany, update: jest.fn() } };
    const closed = await settleReportsWithPayments(
      tx as never,
      [
        { id: 1, store_payment_method_id: 10, amount: 50, receipt_s3_key: 'k' },
        { id: 2, store_payment_method_id: 20, amount: 20 },
      ],
      [{ id: 90, store_payment_method_id: 10, amount: 70 }],
      true,
    );
    expect(updateMany.mock.calls.map(([args]) => args.where.id)).toEqual([1, 2]);
    expect(closed).toEqual([{ report: expect.objectContaining({ id: 2 }), registeredAs: null }]);
    expect(tx.payments.update).not.toHaveBeenCalled();
  });

  it('dice qué pago registró cada aviso, y el que Pagos rechazó no respalda ninguno', async () => {
    const tx = { payments: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), update: jest.fn() } };
    const rejected = {
      id: 1, store_payment_method_id: 10, amount: 50, receipt_s3_key: 'malo',
      gateway_response: { reported_payment: mark, metadata: { bank_rejected_at: '2026-12-29T10:00:00.000Z' } },
    };
    const good = { id: 2, store_payment_method_id: 20, amount: 20, receipt_s3_key: 'bueno', gateway_response: { reported_payment: mark } };
    const closed = await settleReportsWithPayments(
      tx as never,
      [rejected, good],
      [{ id: 90, store_payment_method_id: 10, amount: 50 }, { id: 91, store_payment_method_id: 20, amount: 20 }],
      true,
    );
    expect(closed).toEqual([{ report: good, registeredAs: 91 }, { report: rejected, registeredAs: null }]);
    expect(tx.payments.update).toHaveBeenCalledTimes(1);
    expect(tx.payments.update.mock.calls[0][0]).toMatchObject({ where: { id: 91 }, data: { receipt_s3_key: 'bueno' } });
  });

  it('viene apagado y para el rol Mesero; solo avisa quien tiene un rol elegido', () => {
    expect(resolveReportedPayments(undefined)).toEqual({ enabled: false, roles: ['waiter'] });
    expect(rolesCanReport(undefined, ['waiter'])).toBe(false);
    expect(rolesCanReport({ enabled: true }, ['Waiter'])).toBe(true);
    expect(rolesCanReport({ enabled: true }, ['cashier'])).toBe(false);
    expect(rolesCanReport({ enabled: true, roles: ['cashier'] }, ['waiter'])).toBe(false);
    expect(rolesCanReport({ enabled: true, roles: [] }, ['waiter'])).toBe(false);
  });
});
