import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { findUncreditedInvoices } from '../utils/uncredited-invoices.util';
import { findReplacementInvoiceBlock } from '../utils/invoice-lock.util';
import { CreditSaleReplacementService } from './services/credit-sale-replacement.service';
import { Prisma } from '@prisma/client';
import { customerCreditAmount } from '../../payments/utils/credit-payment-legs.util';
import { unbookedPaymentAmount } from '../../payments/utils/payment-sale-share.util';
import { RequestContextService } from '@common/context/request-context.service';
import { OrderFlowService } from './order-flow.service';
import { RefundCalculationService } from './services/refund-calculation.service';
import {
  canCancel,
  canConfirmDelivery,
  canFastTrack,
  canCreditPayment,
  canEditOrder,
  canReactivate,
  canReplaceCreditSale,
  isEmptiedReopen,
  pushEmptiedOrderExits,
} from './order-action-policy.util';
import { getOrderCancellationPolicy } from './order-cancellation-policy.util';
import {
  continuesInNewOrder,
  hasReceivedMoney,
  isEmptiedOrder,
  remaindersByPayment,
  retainedMoney,
  returnedRefunds,
  cashCancellationNotes,
} from '../shared/emptied-order.util';

/**
 * QUI-1311 — una orden cuyos ítems quedaron todos cancelados o reembolsados no
 * se cierra sola: se puede cancelar o modificar para agregarle ítems.
 */
const D = (n: number) => new Prisma.Decimal(n);
const pay = (id: number, state: string, amount: number, type = 'cash') => ({
  id,
  state,
  amount: D(amount),
  withheld_amount: D(0),
  transaction_id: null as string | null,
  store_payment_method: { system_payment_method: { type, processing_mode: 'DIRECT' } },
});
const online = (id: number, state: string, amount: number, over: Record<string, unknown> = {}) => ({
  ...pay(id, state, amount, 'wompi'),
  store_payment_method: { system_payment_method: { type: 'wompi', processing_mode: 'ONLINE' } },
  ...over,
});
/** Pago en línea aprobado después de «Anular pago»: entró, pero nunca se asentó. */
const LATE = {
  paid_at: new Date(),
  gateway_response: {
    reconciliation_required: true, reconciliation_reason: 'approved_after_local_cancellation',
  },
};
/** Abono a crédito en línea: `applied` bajó la deuda; el resto es saldo a favor. */
const creditLeg = (id: number, state: string, amount: number, applied: number) =>
  online(id, state, amount, {
    paid_at: new Date(),
    gateway_response: {
      credit_payment_leg: true, applied_amount: applied,
      ...(applied < amount ? { reconciliation_required: true } : {}),
    },
  });
const refund = (payment_id: number | null, amount: number, over: Record<string, unknown> = {}) => ({
  state: 'completed',
  amount: D(amount),
  payment_id,
  withholding_reversed: D(0),
  shipping_refund: D(0),
  ...over,
});
const CANCELLED = { id: 1, quantity: 1, refunded_qty: null, cancelled_at: new Date() };
const REFUNDED = {
  id: 2,
  quantity: 2,
  refunded_qty: 2,
  cancelled_at: null,
  inventory_committed: true,
  delivered_at: new Date(),
};
const ADMIN = { roles: ['owner'] };

const snapshot = (over: Record<string, unknown> = {}): any => ({
  state: 'delivered',
  grand_total: 100,
  order_items: [CANCELLED, REFUNDED],
  payments: [pay(10, 'refunded', 100)],
  refunds: [refund(10, 100)],
  ...over,
});

const UNPAID = { payments: [], refunds: [] };

describe('orden sin ítems activos — reglas puras', () => {
  it.each(['draft', 'created', 'pending_payment', 'processing', 'shipped', 'pending_delivery', 'delivered', 'refunded'])(
    '%s: mezcla de canceladas y reembolsadas cuenta como vaciada y se puede cancelar',
    (state) => {
      const order = snapshot({ state });
      expect(isEmptiedOrder(order)).toBe(true);
      expect(getOrderCancellationPolicy(order).can_cancel).toBe(true);
      expect(canCancel(order)).toEqual({ enabled: true });
      expect(canEditOrder(order, ADMIN)).toEqual({ enabled: true });
    },
  );

  it.each(['finished', 'cancelled'])('%s: no se reabre ni se cancela', (state) => {
    const order = snapshot({ state });
    expect(isEmptiedOrder(order)).toBe(false);
    expect(canCancel(order).enabled).toBe(false);
    expect(canEditOrder(order, ADMIN).enabled).toBe(false);
  });

  it('con un ítem vigente todo sigue como antes', () => {
    const order = snapshot({
      order_items: [CANCELLED, { ...REFUNDED, refunded_qty: 1 }],
    });
    expect(isEmptiedOrder(order)).toBe(false);
    expect(getOrderCancellationPolicy(order)).toMatchObject({
      can_cancel: false,
      reason_code: 'ORD_CANCEL_STOCK_COMMITTED_001',
    });
    expect(canEditOrder(order, ADMIN)).toEqual({ enabled: false });
  });

  it('dinero retenido: se puede cancelar (lo devuelve) pero no agregar ítems', () => {
    const order = snapshot({ payments: [pay(10, 'refunded', 110)] });
    expect(retainedMoney(order).toNumber()).toBe(10);
    expect(canCancel(order).enabled).toBe(true);
    expect(canEditOrder(order, ADMIN)).toEqual({
      enabled: false,
      reason: 'ORD_EMPTIED_MONEY_RETAINED_001',
    });
  });

  it('venta a crédito sin abonos: solo se puede cancelar, que es lo que anula la deuda', () => {
    const order = snapshot({
      state: 'pending_payment', payment_form: '2', total_paid: 0, payments: [], refunds: [],
    });
    expect(canCancel(order)).toEqual({ enabled: true });
    expect(canEditOrder(order, ADMIN)).toEqual({ enabled: false, reason: 'ORD_EMPTIED_CREDIT_001' });
  });

  it.each(['created', 'draft', 'processing'])(
    'venta a crédito vaciada en «%s»: tampoco se modifica; con productos activos sí se edita como antes',
    (state) => {
      const credit = { state, payment_form: '2', total_paid: 0, payments: [], refunds: [] };
      expect(canEditOrder(snapshot(credit), ADMIN)).toEqual({ enabled: false, reason: 'ORD_EMPTIED_CREDIT_001' });
      const active = snapshot({ ...credit, order_items: [CANCELLED, { ...REFUNDED, refunded_qty: 0 }] });
      expect(canEditOrder(active, ADMIN)).toEqual({ enabled: state !== 'processing' });
    },
  );

  it('crédito con abonos devueltos: se cancela si ya se devolvió todo, no si falta una parte', () => {
    const credit = (total_paid: number, over: Record<string, unknown> = {}) =>
      snapshot({ payment_form: '2', total_paid, ...over });
    expect(canCancel(credit(100))).toEqual({ enabled: true });
    // $50 más recibidos en Cartera: no tienen fila en `payments`.
    expect(canCancel(credit(150))).toEqual({
      enabled: false,
      reason: 'ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001',
    });
    // El reembolso de un pago ya anulado no cuenta.
    expect(
      canCancel(
        credit(50, { payments: [pay(10, 'cancelled', 100), pay(11, 'succeeded', 50)] }),
      ),
    ).toEqual({ enabled: true });
  });

  it('crédito: el sobrante de un abono en línea es del cliente, ni retiene ni bloquea', () => {
    const credit = (payments: any[], refunds: any[], total_paid: number) =>
      snapshot({ payment_form: '2', total_paid, payments, refunds });
    const cases: Array<[any, number]> = [
      // Entró 100 y la deuda era 60: solo 60 son de la venta.
      [credit([creditLeg(10, 'succeeded', 100, 60)], [], 60), 60],
      // Nada cupo en la deuda.
      [credit([creditLeg(10, 'succeeded', 100, 0)], [], 0), 0],
      // Lo aplicado ya se devolvió: el sobrante no se devuelve también.
      [credit([creditLeg(10, 'partially_refunded', 100, 60)], [refund(10, 60)], 60), 0],
      // Devolución anterior y un pago tardío que sí bajó la deuda.
      [credit([pay(10, 'refunded', 50), creditLeg(11, 'succeeded', 80, 80)], [refund(10, 50)], 130), 80],
    ];
    for (const [order, retained] of cases) {
      expect(retainedMoney(order).toNumber()).toBe(retained);
      expect(canCancel(order)).toEqual({ enabled: true });
    }
  });

  it('una devolución en curso bloquea las dos salidas con su motivo', () => {
    const order = snapshot({ refunds: [refund(10, 100, { state: 'pending_approval' })] });
    const blocked = { enabled: false, reason: 'ORD_EMPTIED_REFUND_PENDING_001' };
    expect(canCancel(order)).toEqual(blocked);
    expect(canEditOrder(order, ADMIN)).toEqual(blocked);
  });

  it('una remisión sin entregar bloquea las dos salidas con su motivo', () => {
    const blocked = { enabled: false, reason: 'ORD_EMPTIED_DISPATCH_PENDING_001' };
    expect(canCancel(snapshot({ undeliveredDispatchNote: true }))).toEqual(blocked);
    expect(canEditOrder(snapshot({ ...UNPAID, undeliveredDispatchNote: true }), ADMIN)).toEqual(blocked);
    const active = snapshot({
      state: 'processing', undeliveredDispatchNote: true, payments: [], refunds: [],
      order_items: [{ id: 3, quantity: 1, cancelled_at: null }],
    });
    expect(canCancel(active)).toEqual({ enabled: true });
  });

  it('conserva rol, cuentas divididas, factura, folio de hotel y mesa abierta', () => {
    expect(canEditOrder(snapshot(), { roles: ['cashier'] }).reason).toBe('FORBIDDEN');
    expect(canCancel(snapshot({ active_financial_split_id: 3 })).enabled).toBe(false);
    expect(canEditOrder(snapshot({ ...UNPAID, reopenInvoiceBlock: 'issued' }), ADMIN).reason).toBe('ORD_INVOICED_LOCKED_001');
    expect(canEditOrder(snapshot({ ...UNPAID, reopenInvoiceBlock: 'draft' }), ADMIN).reason).toBe('ORD_EMPTIED_DRAFT_INVOICE_001');
    expect(canCancel(snapshot({ lodging_folio: { id: 1 } })).reason).toBe('ORD_RESERVATION_LOCKED_001');
    const table = snapshot({ state: 'draft', payments: [], refunds: [], table_sessions: [{ id: 1, closed_at: null }] });
    expect(canCancel(table).reason).toBe('ORD_CANCEL_OPEN_TABLE_001');
  });

  it('agrega cada botón una sola vez según el estado', () => {
    const codes = (state: string) => {
      const actions: any[] = [];
      pushEmptiedOrderExits(actions, snapshot({ state }), ADMIN);
      return actions.map((a) => a.code);
    };
    expect(codes('refunded')).toEqual(['edit_order', 'cancel']);
    expect(codes('processing')).toEqual(['edit_order']);
    expect(codes('created')).toEqual([]);
  });

  it('con dinero, la factura y la remisión son de la orden anterior: no impiden seguir en una nueva', () => {
    const order = snapshot({ reopenInvoiceBlock: 'issued', undeliveredDispatchNote: true });
    expect(canEditOrder(order, ADMIN)).toEqual({ enabled: true });
  });

  it('con una atención de estación abierta no sigue en otra orden; Cancelar sí', () => {
    const order = snapshot({ openServiceSession: true });
    expect(canEditOrder(order, ADMIN)).toEqual({ enabled: false, reason: 'ORD_EMPTIED_SERVICE_SESSION_001' });
    expect(canCancel(order)).toEqual({ enabled: true });
    // Sin dinero sigue en la misma orden, que es la de la atención.
    expect(canEditOrder(snapshot({ ...UNPAID, openServiceSession: true }), ADMIN)).toEqual({ enabled: true });
  });

  it('una orden que ya continúa en otra no crea una segunda', () => {
    expect(canEditOrder(snapshot({ continues_in: { id: 9 } }), ADMIN)).toEqual({
      enabled: false, reason: 'ORD_EMPTIED_CONTINUED_001',
    });
  });

  it('reconoce el dinero recibido aunque se haya devuelto o anulado', () => {
    expect(hasReceivedMoney([])).toBe(false);
    expect(hasReceivedMoney([{ state: 'pending' }, { state: 'failed' }, { state: 'cancelled', paid_at: null }])).toBe(false);
    expect(hasReceivedMoney([{ state: 'refunded' }])).toBe(true);
    expect(hasReceivedMoney([{ state: 'cancelled', paid_at: new Date() }])).toBe(true);
  });

  it.each(['pending', 'cancelled', 'failed'])(
    'un cobro en línea %s puede entrar todavía: sigue en otra orden, no en esta',
    (state) => {
      for (const orderState of ['created', 'pending_payment']) {
        const order = snapshot({ state: orderState, payments: [online(10, state, 50)], refunds: [] });
        expect(isEmptiedReopen(order)).toBe(true);
        expect(continuesInNewOrder(order.payments)).toBe(true);
        expect(canEditOrder(order, ADMIN)).toEqual({ enabled: true });
        expect(canEditOrder({ ...order, continues_in: { id: 9 } }, ADMIN).reason).toBe('ORD_EMPTIED_CONTINUED_001');
      }
    },
  );

  it('un cobro que solo confirma la tienda no abre otra orden; una transferencia por confirmar sí', () => {
    const transfer = (state: string) => ({
      state, store_payment_method: { system_payment_method: { type: 'bank_transfer', processing_mode: 'ONLINE' } },
    });
    expect(continuesInNewOrder([])).toBe(false);
    expect(continuesInNewOrder([pay(10, 'pending', 50), pay(11, 'cancelled', 50, 'card')])).toBe(false);
    expect(continuesInNewOrder([transfer('cancelled')])).toBe(false);
    expect(continuesInNewOrder([transfer('pending')])).toBe(true);
  });

  it.each(['processing', 'delivered'])('crédito vaciado en %s: no se finaliza, solo se cancela', (state) => {
    const credit = snapshot({
      ...UNPAID, state, payment_form: '2', grand_total: 0, remaining_balance: 80,
      delivery_type: 'direct_delivery', hasOrderItems: true,
    });
    const blocked = { enabled: false, reason: 'ORD_EMPTIED_NO_ITEMS_001' };
    expect(canConfirmDelivery(credit)).toEqual(blocked);
    expect(canFastTrack(credit)).toEqual(blocked);
    expect(canCancel(credit)).toEqual({ enabled: true });
    // Con un ítem vigente, o de contado, se finaliza como siempre.
    const live = { ...credit, order_items: [{ id: 3, quantity: 1, cancelled_at: null }] };
    expect(canConfirmDelivery(live)).toEqual({ enabled: true });
    expect(canFastTrack(live)).toEqual({ enabled: true });
    expect(canConfirmDelivery({ ...credit, payment_form: '1' })).toEqual({ enabled: true });
  });

  it('contado con dinero sin asentar: solo se cancela, que es lo que lo devuelve', () => {
    const paid = (over: Record<string, unknown>, state = 'succeeded') => snapshot({
      state: 'processing', grand_total: 0, delivery_type: 'direct_delivery', hasOrderItems: true,
      payments: [online(10, state, 50, over)], refunds: [],
    });
    const blocked = { enabled: false, reason: 'ORD_EMPTIED_NO_ITEMS_001' };
    expect(canConfirmDelivery(paid(LATE))).toEqual(blocked);
    expect(canFastTrack(paid(LATE))).toEqual(blocked);
    expect(canCancel(paid(LATE))).toEqual({ enabled: true });
    // Ya devuelto, o asentado como siempre: no cambia nada.
    expect(canConfirmDelivery(paid(LATE, 'refunded'))).toEqual({ enabled: true });
    expect(canConfirmDelivery(paid({}))).toEqual({ enabled: true });
  });

  it('una venta a crédito sin ítems no recibe abonos', () => {
    const credit = snapshot({ ...UNPAID, state: 'pending_payment', payment_form: '2', remaining_balance: 80 });
    expect(canCreditPayment(credit)).toEqual({ enabled: false, reason: 'ORD_EMPTIED_NO_ITEMS_001' });
    expect(canCreditPayment({ ...credit, order_items: [{ id: 3, quantity: 1, cancelled_at: null }] })).toEqual({ enabled: true });
  });

  it('la devolución de dos pagos en efectivo ya anulados no descuenta un pago nuevo', () => {
    const old = (state: string) => [pay(10, state, 3000), pay(11, state, 2000)];
    const both = refund(null, 5000, { notes: cashCancellationNotes([10, 11]) });
    const order = snapshot({ payments: [...old('cancelled'), online(12, 'succeeded', 8000)], refunds: [both] });
    expect(retainedMoney(order).toNumber()).toBe(8000);
    expect(returnedRefunds(order)).toEqual([]);
    expect(remaindersByPayment(order.payments, order.refunds).get(12)!.cash.toNumber()).toBe(8000);
    // Si esos pagos siguen contando (cierran como devueltos), su devolución también.
    const live = { ...order, payments: [...old('refunded'), online(12, 'succeeded', 8000)] };
    expect(retainedMoney(live).toNumber()).toBe(8000);
    expect(returnedRefunds(live)).toHaveLength(1);
    // Un pago anulado sin devolver no absorbe la devolución de otro: saldría dos veces.
    const other = { payments: [pay(9, 'cancelled', 5000), pay(10, 'partially_refunded', 6000)], refunds: [refund(null, 5000)] };
    expect(retainedMoney(other).toNumber()).toBe(1000);
  });

  it('reparte un reembolso sin pago enlazado primero sobre el efectivo', () => {
    const rest = remaindersByPayment(
      [pay(10, 'refunded', 60, 'card'), pay(11, 'refunded', 50, 'cash')],
      [refund(null, 100)],
    );
    expect(rest.get(11)!.cash.toNumber()).toBe(0);
    expect(rest.get(10)!.cash.toNumber()).toBe(10);
  });

  describe('dinero sin asentar junto a la venta: el reembolso de ítems gasta primero lo asentado', () => {
    const OVERPAID = { paid_at: new Date(), gateway_response: { reconciliation_required: true, reconciliation_reason: 'table_overpaid' } };
    const legRefund = (id: number, amount: number) =>
      refund(id, amount, { notes: `Cancelación ADR-13; pierna pago #${id} (wompi)` });
    const left = (payments: any[], refunds: any[]) =>
      [...remaindersByPayment(payments, refunds)].map(([id, r]) => [id, Number(r.cash), Number(r.unbooked)]);

    it.each([
      ['un reembolso enlazado al pago en línea', [refund(10, 100)], [[10, 100, 100], [11, 0, 0]]],
      ['un reembolso sin enlace', [refund(null, 100)], [[10, 100, 100], [11, 0, 0]]],
      ['dos parciales', [refund(10, 60), refund(10, 40)], [[10, 100, 100], [11, 0, 0]]],
      ['solo una parte devuelta', [refund(10, 90)], [[10, 100, 100], [11, 10, 0]]],
      ['más de lo asentado: sigue con lo que no se asentó', [refund(10, 130)], [[10, 70, 70], [11, 0, 0]]],
      ['nada devuelto', [], [[10, 100, 100], [11, 100, 0]]],
      ['todo devuelto, venta y cancelación, en cualquier orden', [legRefund(10, 100), refund(10, 100)], [[10, 0, 0], [11, 0, 0]]],
    ])('%s', (_name, refunds, expected) => {
      expect(left([online(10, 'refunded', 100, LATE), pay(11, 'refunded', 100)], refunds)).toEqual(expected);
    });

    it('QUI-1397: si la devolución en línea ya gastó lo no asentado, el otro cobro reversa la venta', () => {
      const payments = [online(10, 'refunded', 100), online(11, 'succeeded', 100, OVERPAID)];
      for (const [id, other] of [[10, 11], [11, 10]]) {
        const back = refund(id, 100, { refund_method: 'original_payment', gateway_response: { unbooked_amount: 100 } });
        const rest = new Map(left(payments, [back]).map(([key, ...values]) => [key, values]));
        expect([rest.get(id), rest.get(other)]).toEqual([[0, 0], [100, 0]]);
      }
    });

    it('un pago de más: primero su parte asentada, y el sobrante queda en ese pago', () => {
      const payments = [
        online(10, 'refunded', 50, { gateway_response: { reconciliation_required: true, overpaid_amount: 20 } }),
        pay(11, 'refunded', 70),
      ];
      expect(left(payments, [refund(10, 100)])).toEqual([[10, 20, 20], [11, 0, 0]]);
    });

    it('la cancelación anterior sale de su pago y no consume el dinero asentado de uno nuevo', () => {
      const payments = [online(10, 'refunded', 100, LATE), pay(11, 'succeeded', 80)];
      expect(left(payments, [legRefund(10, 100)])).toEqual([[10, 0, 0], [11, 80, 0]]);
      const cash = [pay(8, 'refunded', 30), online(10, 'refunded', 100, LATE), pay(12, 'refunded', 50)];
      expect(left(cash, [refund(null, 80, { notes: cashCancellationNotes([8, 12]) })])).toEqual([
        [8, 0, 0], [10, 100, 100], [12, 0, 0],
      ]);
    });

    it('todo en línea y reversado por la pasarela: queda el otro cobro, y su salida no se asienta', () => {
      const payments = [online(10, 'refunded', 100, OVERPAID), online(11, 'refunded', 100)];
      expect(left(payments, [refund(10, 100, { refund_method: 'original_payment' })])).toEqual([[10, 0, 0], [11, 100, 100]]);
      expect(left(payments, [refund(10, 100, { refund_method: 'cash' })])).toEqual([[10, 100, 100], [11, 0, 0]]);
    });
  });
});

describe('QUI-1341 — venta nueva en lugar de una venta a crédito sin productos', () => {
  const credit = (over: Record<string, unknown> = {}) =>
    snapshot({ state: 'pending_payment', payment_form: '2', total_paid: 0, ...UNPAID, ...over });
  const off = (reason: string) => ({ enabled: false, reason });

  it('se ofrece en toda venta a crédito sin productos, tenga o no abonos', () => {
    expect(canReplaceCreditSale(credit())).toEqual({ enabled: true });
    expect(
      canReplaceCreditSale(credit({ total_paid: 40, payments: [pay(10, 'succeeded', 40)] })),
    ).toEqual({ enabled: true });
  });

  it('no aplica de contado ni con productos vigentes', () => {
    expect(canReplaceCreditSale(credit({ payment_form: '1' })).enabled).toBe(false);
    expect(canReplaceCreditSale(credit({ order_items: [{ quantity: 1 }] })).enabled).toBe(false);
    const actions: any[] = [];
    pushEmptiedOrderExits(actions, snapshot(), ADMIN);
    expect(actions.map((a) => a.code)).not.toContain('replace_credit_sale');
  });

  it.each([
    [{ replacementInvoiceBlock: 'issued' }, 'ORD_INVOICED_LOCKED_001'],
    [{ replacementInvoiceBlock: 'not_creditable' }, 'ORD_REPLACE_INVOICE_001'],
    [{ replacementInvoiceBlock: 'draft' }, 'ORD_EMPTIED_DRAFT_INVOICE_001'],
    [{ continues_in: { id: 9 } }, 'ORD_EMPTIED_CONTINUED_001'],
    [{ openServiceSession: true }, 'ORD_EMPTIED_SERVICE_SESSION_001'],
    [{ undeliveredDispatchNote: true }, 'ORD_EMPTIED_DISPATCH_PENDING_001'],
    [{ refunds: [refund(10, 5, { state: 'processing' })] }, 'ORD_EMPTIED_REFUND_PENDING_001'],
    [{ lodging_folio: { id: 1 } }, 'ORD_RESERVATION_LOCKED_001'],
  ])('bloqueada con su motivo: %j', (over, reason) => {
    expect(canReplaceCreditSale(credit(over))).toEqual(off(reason));
    const actions: any[] = [];
    pushEmptiedOrderExits(actions, credit(over), ADMIN);
    expect(actions.find((a) => a.code === 'replace_credit_sale')).toMatchObject(off(reason));
  });

  it('una venta a crédito reemplazada no se reactiva: reviviría la deuda; las demás sí', () => {
    const cancelled = { state: 'cancelled', payment_form: '2' };
    expect(canReactivate({ ...cancelled, continues_in: { id: 9 } })).toEqual(
      off('ORD_REACTIVATE_REPLACED_001'),
    );
    expect(canReactivate({ ...cancelled, continues_in: null })).toEqual({ enabled: true });
    expect(canReactivate({ state: 'cancelled', payment_form: '1', continues_in: { id: 9 } })).toEqual({
      enabled: true,
    });
  });

  it.each([
    ['sin factura', [], null],
    ['borrador', [{ status: 'draft', invoice_type: 'sales_invoice' }], 'draft'],
    ['aceptada', [{ id: 5, status: 'accepted', invoice_type: 'sales_invoice', total_amount: D(100) }], 'issued'],
    ['acreditada en parte', [{ id: 5, status: 'accepted', invoice_type: 'sales_invoice', total_amount: D(100) }], 'issued', 60],
    ['acreditada completa', [{ id: 5, status: 'accepted', invoice_type: 'sales_invoice', total_amount: D(100) }], null, 100],
    ['rechazada', [{ status: 'rejected', invoice_type: 'sales_invoice' }], 'not_creditable'],
    ['documento equivalente POS', [{ status: 'accepted', invoice_type: 'pos_equivalent_document' }], 'not_creditable'],
  ])('factura %s', async (_name, rows: any[], expected, credited = 0) => {
    const notes = credited ? [{ related_invoice_id: 5, total_amount: D(credited) }] : [];
    const findMany = async ({ where }: any) => (where.invoice_type === 'credit_note' ? notes : rows);
    const prisma: any = { invoices: { findMany } };
    expect(await findReplacementInvoiceBlock(prisma, { id: 1, store_id: 1 })).toBe(expected);
  });

  it('si la cancelación falla no tumba la venta nueva: informa que la anterior sigue por cancelar', async () => {
    const orderFlow = { cancelOrder: jest.fn().mockRejectedValue(new Error('caja cerrada')) };
    const service = new CreditSaleReplacementService(orderFlow as any);
    (service as any).logger = { error: jest.fn() };
    await expect(
      service.cancelReplaced({ id: 1, order_number: 'A-1' }, { order_number: 'A-2' }),
    ).resolves.toEqual({ id: 1, order_number: 'A-1', cancelled: false, warnings: [] });
    // Una regla del negocio sí dice cuál fue; un error técnico no se muestra.
    orderFlow.cancelOrder.mockRejectedValue(
      new VendixHttpException(ErrorCodes.ORD_EMPTIED_REFUND_PENDING_001),
    );
    await expect(
      service.cancelReplaced({ id: 1, order_number: 'A-1' }, { order_number: 'A-2' }),
    ).resolves.toMatchObject({ cancelled: false, reason_code: 'ORD_EMPTIED_REFUND_PENDING_001' });
  });
});

describe('OrderFlowService — orden sin ítems activos', () => {
  const ORDER_ID = 1311;

  const build = (over: Record<string, any> = {}, refunds: any[] = [refund(10, 100)]) => {
    const order: any = {
      id: ORDER_ID,
      store_id: 4,
      order_number: 'ORD-1311',
      state: 'refunded',
      active_financial_split_id: null,
      service_session_id: null,
      internal_notes: JSON.stringify({ _flow_metadata: { delivered_at: '2026-12-01' } }),
      stores: { id: 4, organization_id: 1 },
      grand_total: D(110),
      tax_amount: D(0),
      shipping_cost: D(10),
      shipping_tax_amount: D(0),
      shipping_tax_type: null,
      tip_amount: null,
      tip_type: null,
      discount_amount: D(0),
      payment_form: '1',
      total_paid: D(110),
      dispatch_fulfillment: 'none',
      lodging_folio: null,
      payments: [pay(10, 'refunded', 100)],
      order_items: [CANCELLED, { ...REFUNDED, inventory_consumed_at_fire: true }],
      ...over,
    };
    const model = () => ({
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    });
    const db: any = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: ORDER_ID, state: order.state }]),
    };
    for (const name of [
      'orders', 'order_items', 'payments', 'refunds', 'invoices', 'accounts_receivable',
      'order_installments', 'kitchen_tickets', 'kitchen_ticket_items', 'order_promotions',
      'promotions', 'cash_register_movements', 'inventory_transactions', 'table_sessions',
      'dispatch_route_stops', 'withholding_calculations', 'dispatch_notes', 'order_events', 'ar_payments',
    ]) db[name] = model();
    db.orders.update.mockResolvedValue({ ...order, state: 'cancelled' });
    db.orders.findUnique.mockResolvedValue({ internal_notes: order.internal_notes });
    db.refunds.findMany.mockResolvedValue(refunds);
    // Cocina: el plato reembolsado se disparó; no se vuelve a reintegrar.
    db.order_items.findMany.mockImplementation(async (args: any) =>
      args.select?.kitchen_ticket_items
        ? [{
            id: 2, inventory_consumed_at_fire: true, cancelled_at: null,
            products: { product_type: 'prepared' }, kitchen_ticket_items: [],
          }]
        : [],
    );
    db.payments.findMany.mockImplementation(async (args: any) => {
      const wantsNonCash = args.where.OR != null;
      return order.payments.filter(
        (p: any) =>
          args.where.id.in.includes(p.id) &&
          (p.store_payment_method.system_payment_method.type === 'cash') !== wantsNonCash,
      );
    });
    db.$transaction = jest.fn(async (fn: any) => fn(db));
    const stock = { releaseReservationsByReference: jest.fn().mockResolvedValue(undefined), updateStock: jest.fn() };
    const emitter = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };
    const sessions = { assertSessionForSales: jest.fn().mockResolvedValue(undefined) };
    const service = new OrderFlowService(
      db, emitter as any, {} as any, sessions as any, {} as any, stock as any,
      {} as any, {} as any, { logCustom: jest.fn() } as any, undefined as any,
    );
    const refundFlow = {
      recordCancellationCashRefund: jest.fn().mockResolvedValue({
        refund: { id: 81 },
        breakdown: { amount: D(0), tax: D(0), shipping: D(0), shippingTax: D(0), tip: D(0) },
      }),
      recordCancellationPendingRefunds: jest.fn().mockResolvedValue([{ refund: { id: 82 } }]),
      completeCancellationCashRefund: jest.fn().mockResolvedValue({}),
      emitCancellationCashRefund: jest.fn().mockResolvedValue(undefined),
      completeCancellationNonCashRefunds: jest.fn().mockResolvedValue(undefined),
    };
    (service as any).refundFlowService = refundFlow;
    const cashOut = jest.spyOn(service as any, 'registerCancelCashOut').mockResolvedValue(true);
    jest.spyOn(service, 'getOrder').mockResolvedValue(order);
    return { service, db, order, stock, refundFlow, emitter, cashOut };
  };

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(undefined as any);
  });
  afterEach(() => jest.restoreAllMocks());

  it('cancela una orden reembolsada por completo sin devolver dinero ni insumos otra vez', async () => {
    const { service, db, refundFlow, stock, cashOut } = build();
    await service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any);

    expect(db.orders.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: ORDER_ID, state: { in: ['refunded'] } } }),
    );
    expect(refundFlow.recordCancellationCashRefund).not.toHaveBeenCalled();
    expect(refundFlow.recordCancellationPendingRefunds).not.toHaveBeenCalled();
    expect(cashOut).not.toHaveBeenCalled();
    expect(db.payments.update).not.toHaveBeenCalled();
    expect(stock.updateStock).not.toHaveBeenCalled();
    // La línea entregada y reembolsada sale del total.
    expect(db.order_items.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: [2] }, order_id: ORDER_ID, cancelled_at: null } }),
    );
  });

  it('devuelve solo el efectivo que faltaba (envío) y deja el pago como reembolsado', async () => {
    const { service, db, refundFlow, cashOut } = build({ payments: [pay(10, 'refunded', 110)] });
    await service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any);

    const [, totals, ids, amount] = refundFlow.recordCancellationCashRefund.mock.calls[0];
    expect(ids).toEqual([10]);
    expect(amount.toNumber()).toBe(10);
    expect(totals.retained_remainder.toNumber()).toBe(10);
    expect(totals.shipping_cost.toNumber()).toBe(10);
    expect(totals.tax_amount.toNumber()).toBe(0);
    expect(cashOut).toHaveBeenCalledTimes(1);
    expect(db.payments.update).toHaveBeenCalledTimes(1);
    expect(db.payments.update.mock.calls[0][0]).toMatchObject({ where: { id: 10 }, data: { state: 'refunded' } });
  });

  it('pago con tarjeta reembolsado en parte: una sola pierna por el resto', async () => {
    const { service, refundFlow } = build({
      state: 'delivered',
      payments: [pay(10, 'partially_refunded', 105, 'card')],
      shipping_cost: D(0),
      tip_amount: D(5),
    });
    await service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any);

    const [, totals, legs] = refundFlow.recordCancellationPendingRefunds.mock.calls[0];
    expect(legs).toHaveLength(1);
    expect(legs[0].payment_id).toBe(10);
    expect(legs[0].amount.toNumber()).toBe(5);
    expect(totals.tip_amount.toNumber()).toBe(5);
    expect(refundFlow.recordCancellationCashRefund).not.toHaveBeenCalled();
  });

  it('contado en línea que la pasarela no devolvió: avisa cuánto devolver a mano', async () => {
    const { service, refundFlow } = build({
      state: 'delivered', payments: [online(10, 'partially_refunded', 110)],
    });
    refundFlow.completeCancellationNonCashRefunds.mockResolvedValue({ manual_payout_total: 10, awaiting_gateway_total: 5 });
    const result: any = await service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any);
    expect(refundFlow.completeCancellationNonCashRefunds.mock.calls[0][2]).toEqual({ keepGatewayFunds: false });
    expect(result.warnings).toEqual([
      expect.stringContaining('la pasarela no devolvió $10'),
      expect.stringContaining('todavía no confirma la devolución de $5'),
    ]);
  });

  describe('pago en línea anulado que el cliente paga después', () => {
    const lateOrder = (over: Record<string, any> = {}) => build(
      {
        state: 'created', internal_notes: null, order_items: [CANCELLED], grand_total: D(0), shipping_cost: D(0),
        payments: [online(10, 'succeeded', 50, LATE)], ...over,
      },
      [],
    );

    it('cancela y devuelve lo que entró, sin asiento de una venta que nunca se asentó', async () => {
      const { service, db, order, refundFlow } = lateOrder({ shipping_cost: D(10), tip_amount: D(3) });
      expect(canCancel(order)).toEqual({ enabled: true });
      await service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any);

      const [, totals, legs] = refundFlow.recordCancellationPendingRefunds.mock.calls[0];
      expect(legs.map((l: any) => [l.payment_id, l.amount.toNumber(), l.unbooked_amount.toNumber()])).toEqual([[10, 50, 50]]);
      expect(totals.retained_remainder.toNumber()).toBe(50);
      expect([totals.grand_total, totals.shipping_cost, totals.tip_amount].map(Number)).toEqual([0, 0, 0]);
      expect(db.payments.update.mock.calls.map(([c]: any) => [c.where.id, c.data.state])).toEqual([[10, 'cancelled']]);
      // Los abonos se buscan siempre dentro de esta orden y esta tienda.
      expect(db.accounts_receivable.findMany.mock.calls[0][0].where).toMatchObject({
        source_id: ORDER_ID, store_id: 4,
      });
    });

    it('tras cancelar con dos pagos en efectivo y reactivar: devuelve el pago nuevo completo', async () => {
      const { service, db, refundFlow } = build(
        {
          state: 'created', internal_notes: null, order_items: [CANCELLED], grand_total: D(0), shipping_cost: D(0),
          payments: [pay(8, 'cancelled', 3000), pay(9, 'cancelled', 2000), online(10, 'succeeded', 8000, LATE)],
        },
        [refund(null, 5000, { notes: cashCancellationNotes([8, 9]) })],
      );
      await service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any);
      const [, , legs] = refundFlow.recordCancellationPendingRefunds.mock.calls[0];
      expect(legs.map((l: any) => [l.payment_id, l.amount.toNumber()])).toEqual([[10, 8000]]);
      expect(db.payments.update.mock.calls.map(([c]: any) => [c.where.id, c.data.state])).toEqual([[10, 'cancelled']]);
      expect(db.refunds.findMany.mock.calls[0][0].select.notes).toBe(true);
    });

    // La orden reembolsada en efectivo: el enlace es el pago de menor id, no el origen del dinero.
    it.each([
      ['pago anulado y aprobado tarde, id menor', 10, 11, LATE.gateway_response],
      ['pago anulado y aprobado tarde, id mayor', 12, 11, LATE.gateway_response],
      ['sobrante de mesa, id menor', 10, 11, { reconciliation_required: true, reconciliation_reason: 'table_overpaid' }],
      ['sobrante de mesa, id mayor', 12, 11, { reconciliation_required: true, reconciliation_reason: 'table_overpaid' }],
    ])('productos ya reembolsados en efectivo (%s): devuelve el pago en línea, sin asiento ni cajón', async (_name, onlineId, cashId, gateway_response) => {
      const payments = [online(onlineId, 'refunded', 10000, { paid_at: new Date(), gateway_response }), pay(cashId, 'refunded', 10000)]
        .sort((a, b) => a.id - b.id);
      const { service, refundFlow, cashOut, db } = build(
        { state: 'refunded', order_items: [REFUNDED], grand_total: D(10000), shipping_cost: D(0), payments },
        [refund(payments[0].id, 10000, { refund_method: 'cash' })],
      );
      await service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any);
      expect(refundFlow.recordCancellationCashRefund).not.toHaveBeenCalled();
      expect(cashOut).not.toHaveBeenCalled();
      const [, totals, legs] = refundFlow.recordCancellationPendingRefunds.mock.calls[0];
      expect(legs.map((l: any) => [l.payment_id, l.amount.toNumber(), l.unbooked_amount.toNumber()])).toEqual([[onlineId, 10000, 10000]]);
      expect([totals.retained_remainder, totals.grand_total].map(Number)).toEqual([10000, 0]);
      expect(db.refunds.findMany.mock.calls[0][0].select.refund_method).toBe(true);
    });

    it('junto a un cobro asentado, envío y propina salen solo del asentado', async () => {
      const { service, refundFlow } = lateOrder({
        shipping_cost: D(10), payments: [online(10, 'succeeded', 50, LATE), pay(11, 'succeeded', 30, 'card')],
      });
      await service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any);
      const [, totals, legs] = refundFlow.recordCancellationPendingRefunds.mock.calls[0];
      expect(totals.retained_remainder.toNumber()).toBe(80);
      expect([totals.grand_total, totals.shipping_cost].map(Number)).toEqual([30, 10]);
      expect(legs.map((l: any) => [l.payment_id, l.unbooked_amount?.toNumber()])).toEqual([[10, 50], [11, undefined]]);
    });

    it('un pago de más en mesa solo deja sin asentar el sobrante', () => {
      expect(unbookedPaymentAmount({ amount: 50, gateway_response: { reconciliation_required: true, overpaid_amount: 20 } })).toBe(20);
      // El sobrante de un abono a crédito sí quedó asentado, a favor del cliente.
      expect(unbookedPaymentAmount(creditLeg(10, 'succeeded', 50, 40))).toBe(0);
      expect(customerCreditAmount(creditLeg(10, 'succeeded', 50, 40))).toBe(10);
      expect(customerCreditAmount({ amount: 50, gateway_response: LATE.gateway_response })).toBe(0);
      expect(unbookedPaymentAmount({ amount: 50, gateway_response: { transaction: {} } })).toBe(0);
    });
  });

  it.each([
    ['contado', '1', {}],
    ['crédito', '2', { gateway_response: { credit_payment_leg: true } }],
  ])('%s con el pago en línea sin pagar: cancela sin devolver nada y anula el cobro', async (_name, payment_form, over) => {
    const { service, db, refundFlow } = build(
      {
        state: 'pending_payment', payment_form, order_items: [CANCELLED], grand_total: D(0), shipping_cost: D(0),
        total_paid: D(0), payments: [online(10, 'pending', 50, over)],
      },
      [],
    );
    const result: any = await service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any);
    expect(refundFlow.recordCancellationPendingRefunds).not.toHaveBeenCalled();
    expect(refundFlow.recordCancellationCashRefund).not.toHaveBeenCalled();
    expect(db.payments.update.mock.calls.map(([c]: any) => [c.where.id, c.data.state])).toEqual([[10, 'cancelled']]);
    expect(result.warnings).toBeUndefined();
  });

  it('mesa con un pago en línea de más: devuelve todo y solo el sobrante sale sin asiento', async () => {
    const { service, refundFlow } = build(
      {
        state: 'processing', order_items: [CANCELLED], grand_total: D(0), shipping_cost: D(0),
        payments: [online(10, 'succeeded', 50, {
          paid_at: new Date(), gateway_response: { reconciliation_required: true, overpaid_amount: 20 },
        })],
      },
      [],
    );
    await service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any);
    const [, totals, legs] = refundFlow.recordCancellationPendingRefunds.mock.calls[0];
    expect(legs.map((l: any) => [l.payment_id, l.amount.toNumber(), l.unbooked_amount.toNumber()])).toEqual([[10, 50, 20]]);
    expect([totals.retained_remainder, totals.grand_total].map(Number)).toEqual([50, 30]);
  });

  it.each([
    ['venta a crédito', { payment_form: '2', payments: [] }],
    ['contado con dinero sin asentar', { payments: [online(10, 'succeeded', 50, LATE)] }],
  ])('%s sin ítems: no se finaliza por ningún camino', async (_name, over) => {
    const { service, db, order } = build(
      { state: 'delivered', order_items: [CANCELLED], grand_total: D(0), delivery_type: 'direct_delivery', ...over },
      [],
    );
    db.orders.findUnique.mockResolvedValue(order);
    jest.spyOn(service as any, 'assertKitchenReadyForWholeOrder').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'findLineAwaitingKitchenDelivery').mockResolvedValue(null);
    const blocked = { errorCode: 'ORD_EMPTIED_NO_ITEMS_001' };
    await expect(service.confirmDelivery(ORDER_ID)).rejects.toMatchObject(blocked);
    await expect(service.finishOrder(ORDER_ID)).rejects.toMatchObject(blocked);
    await expect(service.fastTrackOrder(ORDER_ID, {} as any)).rejects.toMatchObject(blocked);
    expect(db.orders.update).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('pago mixto con propina retenida: ningún pago queda anulado con su reembolso restando', async () => {
    const { service, db, refundFlow } = build({
      payments: [pay(10, 'partially_refunded', 60), pay(11, 'succeeded', 45, 'card'), pay(12, 'succeeded', 0)],
      shipping_cost: D(0),
      tip_amount: D(5),
    });
    await service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any);

    const [, , legs] = refundFlow.recordCancellationPendingRefunds.mock.calls[0];
    expect(legs.map((l: any) => [l.payment_id, l.amount.toNumber()])).toEqual([[11, 5]]);
    expect(db.payments.update.mock.calls.map(([c]: any) => [c.where.id, c.data.state])).toEqual([
      [10, 'refunded'], [11, 'refunded'], [12, 'refunded'],
    ]);
  });

  describe('venta a crédito', () => {
    const credit = (over: Record<string, any>, abonos: any[], refunds: any[] = []) => {
      const ctx = build(
        {
          state: 'pending_payment', payment_form: '2', internal_notes: null,
          order_items: [CANCELLED], payments: [], shipping_cost: D(0), grand_total: D(0), ...over,
        },
        refunds,
      );
      ctx.db.accounts_receivable.findMany.mockResolvedValue([
        { id: 7, status: 'partial', balance: D(79), cancelled_amount: D(0), ar_payments: abonos },
      ]);
      const kitchen = ctx.db.order_items.findMany.getMockImplementation();
      ctx.db.order_items.findMany.mockImplementation(async (args: any) =>
        args.select?.tax_amount_item && args.where.cancelled_at === undefined
          ? [{ total_price: D(100), tax_amount_item: null, quantity: 1, order_item_taxes: [{ tax_amount: D(19) }] }]
          : kitchen(args),
      );
      return ctx;
    };

    it('devuelve el abono recibido en Cartera con su parte de impuesto y anula la deuda', async () => {
      const { service, db, refundFlow } = credit({ total_paid: D(59.5) }, [
        { id: 31, payment_id: null, amount: D(59.5), payment_method: 'cash' },
      ]);
      await service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any);

      const [, totals, legs] = refundFlow.recordCancellationPendingRefunds.mock.calls[0];
      expect(legs).toHaveLength(1);
      expect(legs[0]).toMatchObject({ ar_payment_id: 31, method_type: 'cash' });
      expect(totals.retained_remainder.toNumber()).toBe(59.5);
      expect(totals.tax_amount.toNumber()).toBe(9.5);
      expect(db.accounts_receivable.update.mock.calls[0][0].data).toMatchObject({
        balance: 0, status: 'cancelled',
      });
    });

    it('un abono cobrado en la orden se devuelve una sola vez, por su pago', async () => {
      const { service, refundFlow } = credit(
        { total_paid: D(59.5), payments: [pay(10, 'succeeded', 59.5, 'card')] },
        [{ id: 31, payment_id: 10, amount: D(59.5), payment_method: 'card' }],
      );
      await service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any);

      const [, totals, legs] = refundFlow.recordCancellationPendingRefunds.mock.calls[0];
      expect(legs.map((l: any) => [l.payment_id, l.ar_payment_id])).toEqual([[10, undefined]]);
      expect(totals.retained_remainder.toNumber()).toBe(59.5);
    });

    describe('abono en línea con sobrante', () => {
      const run = async (over: Record<string, any>, refunds: any[] = []) => {
        const ctx = credit(over, [], refunds);
        const result: any = await ctx.service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any);
        const [, totals, legs] = ctx.refundFlow.recordCancellationPendingRefunds.mock.calls[0] ?? [null, null, []];
        return {
          totals,
          legs: legs.map((l: any) => [l.payment_id, l.amount.toNumber(), l.unbooked_amount]),
          states: ctx.db.payments.update.mock.calls.map(([c]: any) => [c.where.id, c.data.state]),
          warnings: result.warnings,
          debt: ctx.db.accounts_receivable.update.mock.calls[0][0].data,
        };
      };
      const keeps = (amount: string) => [
        `El cliente conserva $${amount} a favor: es lo que pagó de más en línea y no se devuelve al cancelar.`,
      ];

      it('devuelve solo lo que bajó la deuda, con su asiento, y avisa el saldo a favor', async () => {
        const r = await run({ total_paid: D(59.5), payments: [creditLeg(10, 'succeeded', 100, 59.5)] });
        expect(r.legs).toEqual([[10, 59.5, undefined]]);
        expect([r.totals.retained_remainder, r.totals.tax_amount].map(Number)).toEqual([59.5, 9.5]);
        expect(r.warnings).toEqual(keeps('40,5'));
        expect(r.debt).toMatchObject({ balance: 0, status: 'cancelled' });
      });

      it('mesa a crédito pagada de más en línea: el sobrante ya está a favor y no se devuelve', async () => {
        const payment = online(10, 'succeeded', 100, {
          paid_at: new Date(),
          gateway_response: {
            reconciliation_required: true, reconciliation_reason: 'table_overpaid',
            overpaid_amount: 40.5, applied_amount: 59.5,
          },
        });
        const r = await run({ total_paid: D(59.5), payments: [payment] });
        expect(r.legs).toEqual([[10, 59.5, undefined]]);
        expect(r.warnings).toEqual(keeps('40,5'));
      });

      it('si nada bajó la deuda: cancela sin devolver y el pago sigue recibido', async () => {
        const r = await run({ total_paid: D(0), payments: [creditLeg(10, 'succeeded', 100, 0)] });
        expect(r.legs).toEqual([]);
        expect(r.states).toEqual([]);
        expect(r.warnings).toEqual(keeps('100'));
        expect(r.debt).toMatchObject({ status: 'cancelled' });
      });

      it('QUI-1360: si Wompi ya devolvió el pago completo, no dice que el cliente conserva el sobrante', async () => {
        const r = await run(
          { total_paid: D(59.5), payments: [creditLeg(10, 'succeeded', 100, 59.5)] },
          [refund(10, 100, { refund_method: 'original_payment' })],
        );
        expect(r.legs).toEqual([]);
        expect(r.warnings ?? []).toEqual([]);
      });

      it('lo aplicado ya se devolvió: no devuelve el sobrante ni cierra el pago como devuelto del todo', async () => {
        const r = await run(
          { total_paid: D(59.5), payments: [creditLeg(10, 'partially_refunded', 100, 59.5)] },
          [refund(10, 59.5)],
        );
        expect(r.legs).toEqual([]);
        expect(r.states).toEqual([[10, 'partially_refunded']]);
        expect(r.warnings).toEqual(keeps('40,5'));
      });

      it('devolución anterior y pago tardío que bajó la deuda: devuelve solo ese pago', async () => {
        const r = await run(
          { total_paid: D(119), payments: [pay(10, 'refunded', 59.5), creditLeg(11, 'succeeded', 59.5, 59.5)] },
          [refund(10, 59.5, { tax_refund: D(9.5) })],
        );
        expect(r.legs).toEqual([[11, 59.5, undefined]]);
        // El impuesto por devolver es el que falta, no el de toda la venta.
        expect(r.totals.tax_amount.toNumber()).toBe(9.5);
        expect(r.states).toEqual([[11, 'refunded']]);
        expect(r.warnings).toBeUndefined();
      });
    });

    describe('productos y propina ya reembolsados: lo que queda es el envío, igual que de contado', () => {
      // Productos $100, envío $20 (IVA incluido $3,19), propina $10; pagada completa.
      const over = {
        state: 'processing', total_paid: D(130), grand_total: D(30), shipping_cost: D(20),
        shipping_tax_amount: D(3.19), shipping_tax_type: 'iva', tip_amount: D(10),
        payments: [pay(10, 'partially_refunded', 130, 'card')],
      };
      const line = {
        id: 1, cancelled_at: new Date(), total_price: D(100), discount_amount: null,
        tax_amount_item: null, quantity: 1, order_item_taxes: [],
      };
      const returned = (items: number, tip: number, shipping = 0) =>
        refund(10, items + tip + shipping, {
          subtotal_refund: D(items), tax_refund: D(0), shipping_refund: D(shipping),
          refund_items: items > 0
            ? [{ order_item_id: 1, quantity: 1, refund_amount: D(items), tax_amount: D(0) }]
            : [],
        });
      const run = async (payment_form: string, refunds: any[]) => {
        const { service, db, refundFlow } = credit({ ...over, payment_form }, [], refunds);
        const others = db.order_items.findMany.getMockImplementation();
        db.order_items.findMany.mockImplementation(async (args: any) =>
          args.select?.tax_amount_item && args.where.cancelled_at === undefined ? [line] : others(args),
        );
        await service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any);
        const [, totals, [leg]] = refundFlow.recordCancellationPendingRefunds.mock.calls[0];
        const result = await new RefundCalculationService({} as any).calculateCancellationRefund(
          ORDER_ID, leg.amount, db, totals,
        );
        const { amount, subtotal, tax, shipping, shippingTax, tip } = result;
        return [amount, subtotal, tax, shipping, shippingTax, tip].map(Number);
      };

      it.each([
        ['en una devolución', [returned(100, 10)], [20, 0, 0, 20, 3.19, 0]],
        ['en dos devoluciones', [returned(0, 10), returned(100, 0)], [20, 0, 0, 20, 3.19, 0]],
        ['con parte del envío', [returned(100, 10, 5)], [15, 0, 0, 15, 2.39, 0]],
      ])('%s', async (_name, refunds, expected) => {
        const onCredit = await run('2', refunds);
        expect(onCredit).toEqual(expected);
        expect(await run('1', refunds)).toEqual(onCredit);
      });
    });

    describe('una línea cancelada que no se devolvió, y queda la propina', () => {
      // Plato de $100.000 + $8.000 de impuesto, propina $10.000; pagada completa.
      // El otro plato ($50.000 + $4.000) se quitó antes o después de vender.
      const SOLD_AT = new Date('2026-12-01T10:00:00Z');
      const run = async (removedAt: string, paid: number) => {
        const { service, db, refundFlow } = credit(
          {
            state: 'processing', total_paid: D(paid), grand_total: D(10_000), tip_amount: D(10_000),
            payments: [pay(10, 'partially_refunded', paid, 'card')],
          },
          [],
          [refund(10, 108_000, {
            subtotal_refund: D(100_000), tax_refund: D(8_000), shipping_refund: D(0),
            refund_items: [{ order_item_id: 1, quantity: 1, refund_amount: D(108_000), tax_amount: D(8_000) }],
          })],
        );
        db.accounts_receivable.findMany.mockResolvedValue([
          { id: 7, status: 'paid', balance: D(0), cancelled_amount: D(0), created_at: SOLD_AT, ar_payments: [] },
        ]);
        const line = (id: number, total: number, tax: number, cancelled_at: string) => ({
          id, cancelled_at: new Date(cancelled_at), total_price: D(total), discount_amount: null,
          tax_amount_item: null, quantity: 1, order_item_taxes: [{ tax_amount: D(tax) }],
        });
        const others = db.order_items.findMany.getMockImplementation();
        db.order_items.findMany.mockImplementation(async (args: any) =>
          args.select?.tax_amount_item && args.where.cancelled_at === undefined
            ? [line(1, 100_000, 8_000, '2026-12-01T11:00:00Z'), line(2, 50_000, 4_000, removedAt)]
            : others(args),
        );
        await service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any);
        const [, totals] = refundFlow.recordCancellationPendingRefunds.mock.calls[0];
        return [totals.grand_total, totals.tax_amount, totals.tip_amount].map(Number);
      };

      it('quitada antes de vender: lo que falta es solo propina', async () => {
        expect(await run('2026-12-01T09:00:00Z', 118_000)).toEqual([10_000, 0, 10_000]);
      });

      it('cancelada después de vender: la deuda la incluye y también se devuelve', async () => {
        expect(await run('2026-12-01T10:30:00Z', 172_000)).toEqual([64_000, 4_000, 10_000]);
      });
    });

    it('con todo ya devuelto se cancela sin devolver otra vez', async () => {
      const { service, db, refundFlow } = credit(
        { total_paid: D(59.5) },
        [{ id: 31, payment_id: null, amount: D(59.5), payment_method: 'cash' }],
        [refund(null, 59.5)],
      );
      await service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any);

      expect(refundFlow.recordCancellationPendingRefunds).not.toHaveBeenCalled();
      expect(db.accounts_receivable.update.mock.calls[0][0].data).toMatchObject({ status: 'cancelled' });
    });

    it('con una parte devuelta no cancela, aunque la orden no tenga al día lo abonado', async () => {
      const { service, db } = credit(
        { total_paid: D(0) },
        [{ id: 31, payment_id: null, amount: D(59.5), payment_method: 'cash' }],
        [refund(null, 20)],
      );
      await expect(service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any)).rejects.toMatchObject({
        errorCode: 'ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001',
      });
      expect(db.orders.updateMany).not.toHaveBeenCalled();
    });
  });

  it('avisa lo que queda facturado sin nota crédito al devolver el resto', async () => {
    const { service, db } = build({ payments: [pay(10, 'refunded', 110)] });
    let credited = 100;
    db.invoices.findFirst.mockResolvedValue({ id: 71 });
    db.invoices.findMany.mockImplementation(async ({ where }: any) =>
      where.invoice_type === 'credit_note'
        ? [{ related_invoice_id: 70, total_amount: D(credited) }]
        : [{ id: 70, invoice_number: 'FE-70', accounting_entity_id: 1, status: 'accepted', total_amount: D(110) }],
    );
    const partial: any = await service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any);
    expect(partial.warnings).toEqual([
      'La factura FE-70 todavía tiene $10 sin nota crédito. Emítela desde Facturación.',
    ]);

    credited = 110;
    const full: any = await service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any);
    expect(full.warnings).toBeUndefined();
  });

  it('la confirmación recibe el valor sin acreditar de facturas de venta y de exportación', async () => {
    const { db } = build();
    db.invoices.findMany.mockImplementation(async ({ where }: any) =>
      where.invoice_type === 'credit_note'
        ? [{ related_invoice_id: 70, total_amount: D(40) }, { related_invoice_id: 71, total_amount: D(50) }]
        : [
            { id: 70, invoice_number: 'FE-70', status: 'accepted', total_amount: D(100) },
            { id: 71, invoice_number: 'EX-71', status: 'accepted', total_amount: D(50) },
            { id: 72, invoice_number: 'FE-72', status: 'sent', total_amount: D(30) },
          ],
    );
    expect(await findUncreditedInvoices(db, { id: ORDER_ID, store_id: 4 })).toEqual([
      { id: 70, invoice_number: 'FE-70', amount: 60, in_progress: false },
      { id: 72, invoice_number: 'FE-72', amount: 30, in_progress: true },
    ]);
    expect(db.invoices.findMany.mock.calls[0][0].where).toEqual({
      order_id: ORDER_ID, store_id: 4, status: { in: ['accepted', 'validated', 'sent'] },
      invoice_type: { in: ['sales_invoice', 'export_invoice'] },
    });
  });

  it('sin ninguna nota crédito también cancela y avisa todo lo facturado', async () => {
    const { service, db } = build();
    db.invoices.findMany.mockImplementation(async ({ where }: any) =>
      where.invoice_type === 'credit_note'
        ? []
        : [{ id: 70, invoice_number: 'FE-70', accounting_entity_id: 1, status: 'accepted', total_amount: D(100) }],
    );
    const result: any = await service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any);
    expect(db.orders.updateMany).toHaveBeenCalled();
    expect(result.warnings).toEqual([
      'La factura FE-70 todavía tiene $100 sin nota crédito. Emítela desde Facturación.',
    ]);
  });

  it.each(['validated', 'sent'])('factura %s sin respuesta de la DIAN: cancela y avisa que falta la nota crédito si la acepta', async (status) => {
    const { service, db } = build();
    db.invoices.findMany.mockImplementation(async ({ where }: any) =>
      where.invoice_type !== 'credit_note' && where.status?.in?.includes(status)
        ? [{ id: 70, invoice_number: 'FE-70', accounting_entity_id: 1, status, total_amount: D(100) }]
        : [],
    );
    const result: any = await service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any);
    expect(db.orders.updateMany).toHaveBeenCalled();
    expect(result.warnings).toEqual([
      'La factura FE-70 por $100 sigue en trámite con la DIAN. Si la acepta, emite su nota crédito desde Facturación.',
    ]);
  });

  it('no cancela mientras tenga una remisión sin entregar, esté o no en una planilla', async () => {
    const { service, db } = build({ state: 'shipped' });
    db.dispatch_notes.findFirst.mockResolvedValue({ id: 5 });
    await expect(service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any)).rejects.toMatchObject({
      errorCode: 'ORD_EMPTIED_DISPATCH_PENDING_001',
    });
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.dispatch_notes.findFirst.mock.calls[0][0].where).toEqual({
      order_id: ORDER_ID,
      direction: 'outbound',
      status: { in: ['draft', 'confirmed'] },
    });
  });

  describe('cierre automático', () => {
    const run = async (candidate: Record<string, unknown>, restaurant = false) => {
      const { service, db } = build();
      db.orders.findMany
        .mockResolvedValueOnce(restaurant ? [] : [{ id: ORDER_ID }])
        .mockResolvedValueOnce(restaurant ? [{ id: ORDER_ID }] : [])
        .mockResolvedValueOnce([{ id: ORDER_ID, remaining_balance: 0, ...candidate }]);
      jest.spyOn(service as any, 'hasPendingKitchenItems').mockResolvedValue(false);
      const update = jest.spyOn(service as any, 'updateOrderState').mockResolvedValue({} as any);
      const finished = await service.autoFinishDeliveredOrders();
      return { finished, update, select: db.orders.findMany.mock.calls[2][0].select };
    };

    it('crédito de restaurante sin abonos con todos los platos cancelados: sigue abierta', async () => {
      const { finished, update, select } = await run(
        { state: 'processing', payment_form: '2', grand_total: D(0), payments: [], order_items: [CANCELLED] },
        true,
      );
      expect(finished).toBe(0);
      expect(update).not.toHaveBeenCalled();
      expect(select).toMatchObject({
        state: true,
        order_items: { select: { cancelled_at: true, quantity: true, refunded_qty: true } },
      });
    });

    it('entregada con envío y solo los productos reembolsados: sigue abierta', async () => {
      const order = {
        state: 'delivered', payment_form: '1', grand_total: D(110),
        payments: [pay(10, 'partially_refunded', 110)],
      };
      const emptied = await run({ ...order, order_items: [REFUNDED] });
      expect(emptied.finished).toBe(0);
      expect(emptied.update).not.toHaveBeenCalled();
      // Con un ítem vigente se finaliza como siempre.
      const active = await run({ ...order, order_items: [REFUNDED, { ...REFUNDED, refunded_qty: 1 }] });
      expect(active.finished).toBe(1);
    });

    it('la remisión entregada la deja en entregada, sin finalizarla', async () => {
      const reconcile = async (order_items: any[]) => {
        const { service, db } = build();
        db.orders.findFirst.mockResolvedValue({
          id: ORDER_ID, state: 'shipped', delivery_type: 'home_delivery', remaining_balance: 0, order_items,
        });
        db.dispatch_notes.findMany.mockResolvedValue([{ id: 1, status: 'delivered' }]);
        jest.spyOn(service as any, 'emitDeliveredOrderInvoiceIfReady').mockResolvedValue(undefined);
        const update = jest.spyOn(service as any, 'updateOrderState').mockResolvedValue({} as any);
        await service.reconcileOrderFromDispatch(ORDER_ID, 4);
        return update.mock.calls.map((c) => c[1]);
      };
      expect(await reconcile([REFUNDED])).toEqual(['delivered']);
      expect(await reconcile([{ ...REFUNDED, refunded_qty: 0 }])).toEqual(['delivered', 'finished']);
    });

  });

  it('no cancela mientras haya una devolución en curso', async () => {
    const { service, db } = build({}, [refund(10, 100, { state: 'processing' })]);
    await expect(service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any)).rejects.toMatchObject({
      errorCode: 'ORD_EMPTIED_REFUND_PENDING_001',
    });
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it('una orden entregada con ítems vigentes sigue sin poder cancelarse', async () => {
    const { service, db } = build({ state: 'delivered', order_items: [{ ...REFUNDED, refunded_qty: 0 }] });
    await expect(service.cancelOrder(ORDER_ID, { reason: 'Ya no va' } as any)).rejects.toMatchObject({
      errorCode: 'ORD_STATUS_001',
    });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('un abono o una condonación no cierra una orden a crédito sin ítems', async () => {
    const { service, db } = build();
    db.orders.findFirst.mockResolvedValue({
      id: ORDER_ID, store_id: 4, state: 'pending_payment', payment_form: '2', remaining_balance: D(80),
      service_session_id: null, active_financial_split_id: null, payments: [],
      order_items: [CANCELLED], order_installments: [{ id: 5, state: 'pending', remaining_balance: D(80) }],
    });
    const blocked = { errorCode: 'ORD_EMPTIED_NO_ITEMS_001' };
    await expect(service.registerCreditPayment(ORDER_ID, { amount: 80 } as any)).rejects.toMatchObject(blocked);
    await expect(service.forgiveInstallment(ORDER_ID, 5)).rejects.toMatchObject(blocked);
    expect(db.order_installments.update).not.toHaveBeenCalled();
    expect(db.orders.update).not.toHaveBeenCalled();
  });

  it('sin dinero: vuelve a abrir la misma orden, sin descuento ni propina', async () => {
    const { service, db, stock, emitter } = build({ state: 'shipped', payments: [] }, []);
    await service.reopenEmptiedOrderInTx(db, ORDER_ID);

    expect(db.orders.update.mock.calls.at(-1)[0]).toMatchObject({
      where: { id: ORDER_ID },
      data: { state: 'created', discount_amount: 0, tip_amount: null },
    });
    expect(db.payments.updateMany).not.toHaveBeenCalled();
    expect(stock.updateStock).not.toHaveBeenCalled();
    expect(emitter.emit).not.toHaveBeenCalled();
  });

  describe('con dinero: orden nueva enlazada', () => {
    const run = async (over: Record<string, any> = {}, openSession: any = null) => {
      const ctx = build({
        channel: 'pos', delivery_type: 'dine_in', currency: 'COP', customer_id: 7, customer_alias: null,
        origin_cash_session_id: 3, coupon_id: 8, coupon_code: 'X', discount_amount: D(5), tip_amount: D(7), ...over,
      });
      const { db, service } = ctx;
      const record = jest.fn();
      (service as any).orderHistoryService = { record };
      db.$executeRaw = jest.fn().mockResolvedValue(1);
      db.$queryRaw = jest.fn().mockResolvedValueOnce([{ seq: 41 }]).mockResolvedValue([]);
      db.table_sessions.findFirst.mockResolvedValue(openSession);
      db.orders.create = jest.fn().mockImplementation(async ({ data }: any) => ({ id: 1400, order_number: data.order_number }));
      const created = await service.createContinuationOrderInTx(db, ORDER_ID);
      return { ...ctx, record, created, data: db.orders.create.mock.calls[0][0].data };
    };

    it('copia cliente y canal, no el dinero, y deja la anterior idéntica', async () => {
      const { db, data, record, created, stock, emitter, refundFlow } = await run({ delivery_type: 'home_delivery' });

      expect(data).toMatchObject({
        store_id: 4, state: 'created', channel: 'pos', customer_id: 7, delivery_type: 'direct_delivery',
        origin_cash_session_id: null,
      });
      for (const field of [
        'discount_amount', 'coupon_id', 'coupon_code', 'tip_amount', 'shipping_cost', 'shipping_method_id',
        'shipping_address_id', 'payment_form', 'total_paid', 'internal_notes',
      ]) expect(data).not.toHaveProperty(field);

      // Ni la orden anterior ni nada suyo se escribe: solo gana el enlace en su historial.
      for (const [name, model] of Object.entries<any>(db)) {
        if (typeof model === 'function') continue;
        expect([name, model.update.mock.calls.length, model.updateMany.mock.calls.length]).toEqual([name, 0, 0]);
      }
      expect(stock.releaseReservationsByReference).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(refundFlow.recordCancellationCashRefund).not.toHaveBeenCalled();
      expect(record.mock.calls.map(([, e]: any) => [e.orderId, e.type, e.payload])).toEqual([
        [ORDER_ID, 'order_continued', { to_order_id: 1400, to_order_number: created.order_number }],
        [1400, 'order_continued', { from_order_id: ORDER_ID, from_order_number: 'ORD-1311' }],
      ]);
    });

    it('mesa abierta: la nueva queda en la misma sesión, sin pagar', async () => {
      const { db, data } = await run({}, { id: 55 });
      expect(data).toMatchObject({ state: 'draft', delivery_type: 'dine_in' });
      expect(db.table_sessions.updateMany).toHaveBeenCalledWith({
        where: { id: 55, order_id: ORDER_ID, closed_at: null },
        data: expect.objectContaining({ order_id: 1400, paid_at: null }),
      });
    });

    it('mesa cerrada: la orden nueva va sin mesa y no la reabre', async () => {
      const { db, data } = await run();
      expect(db.table_sessions.findFirst.mock.calls[0][0].where).toMatchObject({ closed_at: null });
      expect(data).toMatchObject({ state: 'created', delivery_type: 'direct_delivery' });
      expect(db.table_sessions.updateMany).not.toHaveBeenCalled();
    });
  });
});
