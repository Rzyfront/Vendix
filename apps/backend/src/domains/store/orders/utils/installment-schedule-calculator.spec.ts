import { calculateSchedule } from './installment-schedule-calculator';

/**
 * Contrato con la vista previa del cobro (`payment-credit-fields.component.spec.ts`
 * del frontend): los mismos casos dan las mismas fechas y los mismos valores.
 */
describe('calculateSchedule — mismos casos que la vista previa del cobro', () => {
  const run = (
    total_amount: number,
    frequency: string,
    first: string,
    interest_rate = 0,
    interest_type: 'simple' | 'compound' = 'simple',
  ) =>
    calculateSchedule({
      total_amount,
      num_installments: 3,
      frequency,
      first_installment_date: new Date(first),
      interest_rate,
      interest_type,
    });
  const dates = (rows: { due_date: Date }[]) =>
    rows.map((row) => row.due_date.toISOString().slice(0, 10));
  const amounts = (rows: { installment_value: number }[]) =>
    rows.map((row) => row.installment_value);

  it('mensual sin interés: la última cuota absorbe los centavos', () => {
    const rows = run(11900, 'monthly', '2027-01-24');
    expect(amounts(rows)).toEqual([3966.66, 3966.66, 3966.68]);
    expect(dates(rows)).toEqual(['2027-01-24', '2027-02-24', '2027-03-24']);
  });

  it.each([
    ['monthly', '2027-01-31', ['2027-01-31', '2027-03-03', '2027-03-31']],
    ['monthly', '2028-01-31', ['2028-01-31', '2028-03-02', '2028-03-31']],
    ['monthly', '2026-11-30', ['2026-11-30', '2026-12-30', '2027-01-30']],
    ['biweekly', '2027-01-24', ['2027-01-24', '2027-02-08', '2027-02-23']],
    ['weekly', '2027-01-24', ['2027-01-24', '2027-01-31', '2027-02-07']],
  ])('%s desde %s', (frequency, first, expected) => {
    expect(dates(run(9000, frequency, first))).toEqual(expected);
  });

  it('con interés simple y compuesto', () => {
    expect(amounts(run(10000, 'monthly', '2027-01-24', 0.24, 'simple'))).toEqual([
      3533.33, 3533.33, 3533.34,
    ]);
    expect(amounts(run(10000, 'monthly', '2027-01-24', 0.24, 'compound'))).toEqual([
      3537.36, 3537.36, 3537.36,
    ]);
  });
});
