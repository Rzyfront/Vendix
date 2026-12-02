import { paymentScheduleLabel, PoPaymentWithAllocations } from './po-schedule-allocation';

/**
 * QUI-714 — etiqueta de cada pago en el detalle de la OC: «Cuota #N» cuando ese
 * pago dejó la cuota saldada (aunque antes hubiera abonos), «Abono a cuota #N»
 * cuando aún le queda saldo.
 */
describe('paymentScheduleLabel', () => {
  const PLAN = [
    { id: 1, amount: '250000.00' },
    { id: 2, amount: '250000.00' },
  ];
  const payment = (
    id: number,
    created_at: string,
    allocations: [number, number][],
  ): PoPaymentWithAllocations => ({
    id,
    created_at,
    schedule_allocations: allocations.map(([payment_schedule_id, amount]) => ({
      payment_schedule_id,
      amount: amount.toFixed(2),
    })),
  });

  it('un pago que salda la cuota completa dice «Cuota #N»', () => {
    const p = payment(1, '2026-09-20T10:00:00Z', [[1, 250000]]);
    expect(paymentScheduleLabel(p, [p], PLAN)).toBe('Cuota #1');
  });

  it('un abono que deja saldo dice «Abono a cuota #N»', () => {
    const p = payment(1, '2026-09-20T10:00:00Z', [[1, 100000]]);
    expect(paymentScheduleLabel(p, [p], PLAN)).toBe('Abono a cuota #1');
  });

  it('el segundo abono que completa la cuota (100.000 + 150.000) dice «Cuota #N»; el primero sigue siendo abono', () => {
    const first = payment(1, '2026-09-20T10:00:00Z', [[1, 100000]]);
    const second = payment(2, '2026-09-25T10:00:00Z', [[1, 150000]]);
    // La lista del detalle llega del más nuevo al más viejo.
    const all = [second, first];

    expect(paymentScheduleLabel(second, all, PLAN)).toBe('Cuota #1');
    expect(paymentScheduleLabel(first, all, PLAN)).toBe('Abono a cuota #1');
  });

  it('un pago que cubre varias cuotas etiqueta cada una por separado', () => {
    const first = payment(1, '2026-09-20T10:00:00Z', [[1, 100000]]);
    const second = payment(2, '2026-09-25T10:00:00Z', [
      [1, 150000],
      [2, 50000],
    ]);

    expect(paymentScheduleLabel(second, [second, first], PLAN)).toBe(
      'Cuota #1 · Abono a cuota #2',
    );
  });

  it('un pago sin vínculo a cuotas no lleva etiqueta', () => {
    const p: PoPaymentWithAllocations = { id: 1, created_at: '2026-09-20T10:00:00Z' };
    expect(paymentScheduleLabel(p, [p], PLAN)).toBe('');
  });
});
