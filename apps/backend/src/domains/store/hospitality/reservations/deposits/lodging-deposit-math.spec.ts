import { Prisma } from '@prisma/client';
import {
  depositSummary,
  depositTimelineEvents,
  depositTotals,
  settleDeposit,
  splitDepositsForOrderDetail,
} from './lodging-deposit-math';

const d = (value: number) => new Prisma.Decimal(value);
const plain = (settlement: ReturnType<typeof settleDeposit>) =>
  Object.fromEntries(Object.entries(settlement).map(([key, value]) => [key, value.toNumber()]));

describe('lodging deposit math (H3.5)', () => {
  it('counts completed rows only: a pending Wompi link is not money yet', () => {
    const totals = depositTotals([
      { kind: 'received', status: 'completed', amount: 225000 },
      { kind: 'received', status: 'pending', amount: 50000 },
      { kind: 'applied', status: 'completed', amount: '100000.00' },
      { kind: 'retained', status: 'completed', amount: d(25000) },
    ]);

    expect(totals.received.toNumber()).toBe(225000);
    expect(totals.applied.toNumber()).toBe(100000);
    expect(totals.retained.toNumber()).toBe(25000);
    expect(totals.balance.toNumber()).toBe(100000);
  });

  it('"Penalidad $250.000 · retenido $225.000 · por cobrar $25.000"', () => {
    expect(plain(settleDeposit(d(250000), d(225000)))).toEqual({
      penalty: 250000,
      retained: 225000,
      to_collect: 25000,
      to_refund: 0,
    });
  });

  it('a deposit above the penalty leaves the rest "por devolver"', () => {
    expect(plain(settleDeposit(d(100000), d(225000)))).toEqual({
      penalty: 100000,
      retained: 100000,
      to_collect: 0,
      to_refund: 125000,
    });
  });

  it('a free cancellation retains nothing and returns the whole deposit', () => {
    expect(plain(settleDeposit(null, d(225000)))).toEqual({
      penalty: 0,
      retained: 0,
      to_collect: 0,
      to_refund: 225000,
    });
  });

  it('never retains more than the wallet really holds', () => {
    expect(plain(settleDeposit(d(250000), d(225000), d(200000)))).toEqual({
      penalty: 250000,
      retained: 200000,
      to_collect: 50000,
      to_refund: 25000,
    });
  });
});

// QUI-1063 — el detalle de la orden lista solo lo recibido como «Anticipos
// recibidos»; aplicado/retenido salen aparte, rotulados y en español.
describe('splitDepositsForOrderDetail (QUI-1063)', () => {
  const rows = [
    { id: 1, kind: 'received', status: 'completed', method: 'cash', amount: 200000 },
    { id: 2, kind: 'received', status: 'pending', method: 'wompi_link', amount: 50000 },
    { id: 3, kind: 'applied', status: 'completed', method: null, amount: 200000 },
    { id: 4, kind: 'retained', status: 'completed', method: null, amount: 30000 },
    { id: 5, kind: 'received', status: 'cancelled', method: 'bank_transfer', amount: 10000 },
  ];

  it('after check-in the applied debit is not listed as a second deposit received', () => {
    const { received, movements } = splitDepositsForOrderDetail(rows);

    expect(received.map((row) => row.id)).toEqual([1, 2, 5]);
    expect(movements.map((row) => row.id)).toEqual([3, 4]);
  });

  it('translates method and status to Spanish (never `cash`/`pending` raw)', () => {
    const { received, movements } = splitDepositsForOrderDetail(rows);

    expect(received.map((row) => [row.method_label, row.status_label])).toEqual([
      ['Efectivo', null],
      ['Link Wompi', 'Pendiente de pago'],
      ['Transferencia', 'Cancelado'],
    ]);
    expect(movements.map((row) => row.method_label)).toEqual([
      'Aplicado a la cuenta',
      'Retenido por penalidad',
    ]);
  });

  it('the store payment page of a web hold reads «Página de pago» (r2, never `payment_request` raw)', () => {
    const { received } = splitDepositsForOrderDetail([
      { id: 6, kind: 'received', status: 'pending', method: 'payment_request', amount: 225000 },
    ]);

    expect(received.map((row) => row.method_label)).toEqual(['Página de pago']);
  });
});

describe('QUI-1063 — deposit summary of a lodging order', () => {
  it('received only: the whole deposit is still held and lowers the pending balance', () => {
    const summary = depositSummary(
      [
        { kind: 'received', status: 'completed', amount: 100000 },
        { kind: 'received', status: 'pending', amount: 50000 },
      ],
      { grand_total: '450000.00', total_paid: '0.00' },
    );

    expect(summary).toEqual({
      received: '100000.00',
      applied: '0.00',
      retained: '0.00',
      available: '100000.00',
      pending_balance: '350000.00',
    });
  });

  it('applied is already inside total_paid: it is not subtracted twice', () => {
    const summary = depositSummary(
      [
        { kind: 'received', status: 'completed', amount: 100000 },
        { kind: 'applied', status: 'completed', amount: 60000 },
      ],
      { grand_total: 450000, total_paid: 60000 },
    );

    expect(summary.available).toBe('40000.00');
    expect(summary.pending_balance).toBe('350000.00');
  });

  it('never goes negative when the deposit exceeds what is owed', () => {
    const summary = depositSummary(
      [{ kind: 'received', status: 'completed', amount: 500000 }],
      { grand_total: '450000.00', total_paid: null },
    );

    expect(summary.pending_balance).toBe('0.00');
  });

  it('a retained penalty no longer counts as available for the order', () => {
    const summary = depositSummary(
      [
        { kind: 'received', status: 'completed', amount: 100000 },
        { kind: 'retained', status: 'completed', amount: 40000 },
      ],
      { grand_total: '450000.00', total_paid: '0.00', state: 'draft' },
    );

    expect(summary).toEqual({
      received: '100000.00',
      applied: '0.00',
      retained: '40000.00',
      available: '60000.00',
      pending_balance: '390000.00',
    });
  });

  it('a cancelled or refunded order owes nothing, retained or not', () => {
    const rows = [
      { kind: 'received' as const, status: 'completed' as const, amount: 100000 },
      { kind: 'retained' as const, status: 'completed' as const, amount: 100000 },
    ];

    const cancelled = depositSummary(rows, {
      grand_total: '450000.00',
      total_paid: '0.00',
      state: 'cancelled',
    });
    expect(cancelled.retained).toBe('100000.00');
    expect(cancelled.available).toBe('0.00');
    expect(cancelled.pending_balance).toBe('0.00');

    const refunded = depositSummary(
      [{ kind: 'received', status: 'completed', amount: 100000 }],
      { grand_total: '450000.00', total_paid: '0.00', state: 'refunded' },
    );
    expect(refunded.available).toBe('100000.00');
    expect(refunded.pending_balance).toBe('0.00');
  });
});

describe('QUI-1063 — deposit history steps', () => {
  const at = new Date('2026-11-30T15:00:00Z');
  const rows = [
    { id: 1, kind: 'received', status: 'completed', amount: '100000.00', method: 'cash', created_at: at },
    { id: 2, kind: 'received', status: 'pending', amount: 50000, method: 'wompi_link', created_at: at },
    { id: 3, kind: 'applied', status: 'completed', amount: 60000, method: null, created_at: at },
    { id: 4, kind: 'retained', status: 'completed', amount: 40000, method: null, created_at: at },
    { id: 5, kind: 'received', status: 'cancelled', amount: 10000, method: 'cash', created_at: at },
  ];

  it('one read-only step per completed ledger row, synthetic string ids', () => {
    const events = depositTimelineEvents('H-0026', rows);

    expect(events.map((evt) => [evt.id, evt.event_type, evt.amount])).toEqual([
      ['lodging-deposit-1', 'lodging_deposit_received', '100000.00'],
      ['lodging-deposit-3', 'lodging_deposit_applied', '60000.00'],
      ['lodging-deposit-4', 'lodging_deposit_retained', '40000.00'],
    ]);
  });

  it('labels in Spanish with the reservation number and the method', () => {
    const [received, applied, retained] = depositTimelineEvents('H-0026', rows);

    expect(received.payload).toEqual({
      reservation_number: 'H-0026',
      method: 'cash',
      method_label: 'Efectivo',
      label: 'Anticipo recibido · Reserva H-0026',
    });
    expect(received.created_at).toBe(at);
    expect(applied.payload.label).toBe('Anticipo aplicado a la cuenta · Reserva H-0026');
    expect(retained.payload.label).toBe('Anticipo retenido por penalidad · Reserva H-0026');
  });

  it('keeps a row whose nullable created_at is null', () => {
    const [step] = depositTimelineEvents('H-0026', [
      { id: 9, kind: 'received', status: 'completed', amount: 1000, method: 'cash', created_at: null },
    ]);

    expect(step.created_at).toBeNull();
  });
});
