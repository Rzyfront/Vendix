import {
  BankNotice,
  PaymentCenterItem,
  isNoticeLinkable,
  noticeDisplayStatus,
  noticeNeedsReview,
  originLabel,
  originRoute,
} from './payment-center.interface';

const item = (overrides: Partial<PaymentCenterItem> = {}): PaymentCenterItem => ({
  ref: 'order_payment:10',
  source_type: 'order_payment',
  source_id: 10,
  origin: { type: 'order', id: 7, number: 'ORD-0007', order_id: 7, payment_request_id: null, layaway_plan_id: null, reservation_id: null },
  customer: { id: 1, name: 'Ana' },
  method: { type: 'bank_transfer', name: 'Transferencia' },
  bank_account: null,
  amount: 50000,
  currency: 'COP',
  state: 'pending',
  validation_state: 'pending',
  has_receipt: true,
  channel: 'ecommerce',
  created_at: '2026-12-08T15:00:00.000Z',
  paid_at: null,
  ...overrides,
});

const notice = (overrides: Partial<BankNotice> = {}): BankNotice => ({
  id: 1,
  status: 'unassigned',
  received_at: '2026-12-08T15:00:00.000Z',
  bank: 'bancolombia',
  amount: 50000,
  occurred_at: '2026-12-08T14:58:00.000Z',
  parse_status: 'template',
  suggestion_only: false,
  used_by: null,
  ...overrides,
});

describe('payment-center interface helpers (QUI-1197)', () => {
  it('origin label shows the source kind and its number', () => {
    expect(originLabel(item())).toBe('Orden #ORD-0007');
    expect(originLabel(item({ source_type: 'payment_request', origin: { ...item().origin, number: null } }))).toBe('Anticipo');
  });

  it('origin route opens the order, the layaway plan or the payment requests screen', () => {
    expect(originRoute(item())).toEqual(['/admin/orders', '7']);
    expect(
      originRoute(item({ source_type: 'layaway_payment', origin: { ...item().origin, layaway_plan_id: 3 } })),
    ).toEqual(['/admin/orders/layaway', '3']);
    expect(originRoute(item({ source_type: 'payment_request' }))).toEqual(['/admin/reservations/payment-requests']);
    expect(originRoute(item({ source_type: 'ar_payment' }))).toEqual(['/admin/cartera/receivables']);
    expect(originRoute(item({ source_type: 'route_stop', origin: { ...item().origin, id: 6 } }))).toEqual(['/admin/orders/rutas', '6']);
    expect(originRoute(item({ source_type: 'wallet_topup', origin: { ...item().origin, id: 9 } }))).toEqual(['/admin/customers', '9']);
    expect(originRoute(item({ origin: { ...item().origin, order_id: null } }))).toBeNull();
  });

  it('only an unused, readable, non-discarded notice can be linked (ticket 13-14)', () => {
    expect(isNoticeLinkable(notice())).toBeTrue();
    expect(isNoticeLinkable(notice({ status: 'untrusted' }))).toBeTrue();
    expect(isNoticeLinkable(notice({ status: 'assigned' }))).toBeFalse();
    expect(isNoticeLinkable(notice({ status: 'discarded' }))).toBeFalse();
    expect(isNoticeLinkable(notice({ used_by: { payment_ref: 'order_payment:9', used_at: null } }))).toBeFalse();
    expect(isNoticeLinkable(notice({ amount: null }))).toBeFalse();
    expect(isNoticeLinkable(notice({ occurred_at: null }))).toBeFalse();
  });

  it('an unrecognized format reads «Sin leer / revisar»; untrusted stays visible as such', () => {
    expect(noticeDisplayStatus(notice({ suggestion_only: true }))).toEqual({ label: 'Sin leer / revisar', variant: 'warning' });
    expect(noticeDisplayStatus(notice({ status: 'untrusted' }))).toEqual({ label: 'No confiable', variant: 'warning' });
    expect(noticeDisplayStatus(notice({ status: 'assigned', suggestion_only: true }))).toEqual({ label: 'Asignado', variant: 'success' });
    expect(noticeDisplayStatus(notice({ status: 'discarded' })).label).toBe('Descartado');
  });

  it('a partial reading (amount without a sure account) also reads «Sin leer / revisar» and stays linkable', () => {
    const partial = notice({ suggestion_only: false, review: { needed: true, label: 'Sin leer / revisar', reason: 'No se pudo leer la cuenta de destino con seguridad' } });
    expect(noticeNeedsReview(partial)).toBeTrue();
    expect(noticeDisplayStatus(partial)).toEqual({ label: 'Sin leer / revisar', variant: 'warning' });
    expect(isNoticeLinkable(partial)).toBeTrue();
    expect(noticeNeedsReview(notice({ suggestion_only: true, review: { needed: false, label: null, reason: null } }))).toBeFalse();
    expect(noticeDisplayStatus(notice({ status: 'discarded', review: { needed: true, label: 'Sin leer / revisar', reason: 'x' } })).label).toBe('Descartado');
  });
});
