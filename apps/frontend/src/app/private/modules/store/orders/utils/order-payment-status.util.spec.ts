import type { TransferMark } from '../../payment-center/interfaces/payment-center.interface';
import type { Order, Payment } from '../interfaces/order.interface';
import { isAddiUnderReview, orderPaymentStatus, paymentRowStatus } from './order-payment-status.util';

/** QUI-1551 — como dueño quiero ver de un vistazo si debo cobrar, esperar o validar. */
describe('order-payment-status.util', () => {
  const payment = (over: Record<string, unknown> = {}, type = 'cash') =>
    ({ id: 5, amount: 100, state: 'succeeded', store_payment_method: { system_payment_method: { type } }, ...over }) as unknown as Payment;
  const order = (payments: Payment[], over: Partial<Order> = {}) =>
    ({ id: 1, state: 'created', grand_total: 100, payments, ...over }) as unknown as Order;
  const mark = (validation_state: TransferMark['validation_state'], payment_id = 5): TransferMark => ({
    payment_id, ref: `p-${payment_id}`, validation_state, collected: true, bank_connected: false,
  });
  const awaiting = (metadata: Record<string, unknown> = {}, over: Record<string, unknown> = {}) =>
    payment({ state: 'pending', gateway_response: { metadata: { awaiting_bank: true, ...metadata } }, ...over }, 'bank_transfer');

  it('sin pagos, o solo con intentos fallidos o cancelados: sin pagar', () => {
    const unpaid = { kind: 'unpaid', unvalidated: false } as const;
    expect(orderPaymentStatus(order([], { pending_balance: 100 }))).toEqual(unpaid);
    expect(orderPaymentStatus(order([payment({ state: 'failed' }), payment({ state: 'cancelled' })], { pending_balance: 100 }))).toEqual(unpaid);
  });

  it('avisado o en línea sin registrar: pendiente', () => {
    for (const state of ['pending', 'authorized']) {
      expect(orderPaymentStatus(order([payment({ state })], { pending_balance: 100 }))?.kind).withContext(state).toBe('pending');
    }
  });

  it('registrado completo: pagado; una parte: pendiente', () => {
    expect(orderPaymentStatus(order([payment()], { pending_balance: 0 }))).toEqual({ kind: 'paid', unvalidated: false });
    expect(orderPaymentStatus(order([payment({ amount: 40 })], { pending_balance: 60 }))?.kind).toBe('pending');
  });

  it('transferencia: «no validado» hasta que alguien o Vendix la valide; sin marca no se afirma', () => {
    const paid = order([payment({}, 'bank_transfer')], { pending_balance: 0 });
    expect(orderPaymentStatus(paid, [mark('pending')])?.unvalidated).toBeTrue();
    expect(orderPaymentStatus(paid, [mark('rejected')])?.unvalidated).toBeTrue();
    expect(orderPaymentStatus(paid, [mark('validated')])?.unvalidated).toBeFalse();
    expect(orderPaymentStatus(paid, [])?.unvalidated).toBeFalse();
  });

  it('caja confirmó la transferencia y espera al banco: pagado sin validar; si no llegó o se canceló, no', () => {
    const due = { pending_balance: 100 };
    expect(orderPaymentStatus(order([awaiting()], due), [mark('pending')])).toEqual({ kind: 'paid', unvalidated: true });
    const rejected = { bank_rejected_at: '2026-12-30T10:00:00.000Z' };
    expect(orderPaymentStatus(order([awaiting(rejected)], due))?.kind).toBe('pending');
    expect(orderPaymentStatus(order([awaiting(rejected, { receipt_uploaded_at: '2026-12-30T11:00:00.000Z' })], due))?.kind).toBe('paid');
    expect(orderPaymentStatus(order([awaiting({}, { state: 'cancelled' })], due))?.kind).toBe('unpaid');
  });

  it('anulada o en $0 sin pagos: sin estado; un crédito saldado en Cartera: pagado', () => {
    expect(orderPaymentStatus(null)).toBeNull();
    expect(orderPaymentStatus(order([payment()], { state: 'cancelled' }))).toBeNull();
    expect(orderPaymentStatus(order([], { grand_total: 0, pending_balance: 0 }))).toBeNull();
    expect(orderPaymentStatus(order([], { payment_form: '2', pending_balance: 0 }))?.kind).toBe('paid');
  });

  it('cada pago usa las palabras de la barra', () => {
    expect(paymentRowStatus(payment()).label).toBe('Pagado');
    expect(paymentRowStatus(payment({ state: 'pending' })).label).toBe('Pago pendiente');
    expect(paymentRowStatus(payment({}, 'bank_transfer'), [mark('validated')]).label).toBe('Pago validado');
    expect(paymentRowStatus(payment({}, 'bank_transfer'), [mark('pending')])).toEqual(
      jasmine.objectContaining({ label: 'Pagado', unvalidated: true, tint: 'bg-info/10 border-info/25' }),
    );
    expect(paymentRowStatus(payment({ state: 'failed' }))).toEqual(
      jasmine.objectContaining({ label: 'Fallido', tint: 'bg-surface border-border' }),
    );
  });

  it('Addi sin resolver no es dinero recibido', () => {
    const late = (status: string) => payment({ state: 'cancelled', gateway_response: { late_return: { status } } }, 'addi');
    expect(isAddiUnderReview(late('rejected'))).toBeTrue();
    expect(isAddiUnderReview(late('returned'))).toBeFalse();
    expect(isAddiUnderReview(payment({ state: 'cancelled' }))).toBeFalse();
    expect(paymentRowStatus(late('rejected')).label).toBe('Por revisar con Addi');
    expect(paymentRowStatus(late('returned')).label).toBe('Cancelado');
    expect(paymentRowStatus(payment({ state: 'pending' }, 'addi')).label).toBe('Esperando a Addi');
  });
});
